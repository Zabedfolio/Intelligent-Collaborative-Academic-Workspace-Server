const crypto = require('crypto');
const mongoose = require('mongoose');
const { getRedisClient, isUsingFallback } = require('../config/redis');
const AnswerCache = require('../models/AnswerCache');
const { courseEventBus, COURSE_EVENTS } = require('../events/courseEventBus');

const TTL_7_DAYS_SECONDS = 7 * 24 * 60 * 60; // 604800 seconds (7 days)
const CACHE_HITS_KEY = 'metrics:rag:cache_hits';

const FILLER_PHRASES = [
  'can you please explain',
  'could you please explain',
  'can you explain',
  'could you explain',
  'please explain',
  'tell me about',
  'what is meant by',
  'what are the',
  'what is the',
  'what are',
  'what is',
  'how does',
  'how do',
  'define',
  'explain',
  'please'
];

const usageRecords = [];
let hooksRegistered = false;

/**
 * Normalizes a student question:
 * - trim whitespace
 * - lowercase
 * - remove punctuation
 * - strip standard filler phrases/words
 */
function normalizeQuestion(question = '') {
  let normalized = String(question)
    .trim()
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  for (const phrase of FILLER_PHRASES) {
    const regex = new RegExp(`\\b${phrase}\\b`, 'gi');
    normalized = normalized.replace(regex, ' ');
  }

  return normalized.replace(/\s+/g, ' ').trim();
}

function hashQuestion(normalizedQuestion) {
  return crypto.createHash('md5').update(normalizedQuestion).digest('hex');
}

function buildCacheKey(courseId, examType = 'midterm', question = '') {
  const normalized = normalizeQuestion(question);
  const hash = hashQuestion(normalized);
  const safeCourse = String(courseId || 'global').trim();
  const safeScope = String(examType || 'midterm').trim().toLowerCase();
  return {
    key: `cache:rag:course:${safeCourse}:scope:${safeScope}:hash:${hash}`,
    normalizedQuestion: normalized,
    hash
  };
}

function recordUsage({ courseId, examType, cacheHit, latencyMs, tokenCount = 0, cacheKey }) {
  usageRecords.push({
    courseId,
    examType,
    cacheHit: Boolean(cacheHit),
    latencyMs,
    tokenCount,
    cacheKey,
    timestamp: new Date().toISOString()
  });
  if (usageRecords.length > 200) {
    usageRecords.shift();
  }
}

/**
 * Checks Redis cache before embedding or vector search.
 */
async function getCachedAnswer(courseId, examType, question) {
  const start = performance.now();
  const { key, normalizedQuestion, hash } = buildCacheKey(courseId, examType, question);
  const client = getRedisClient();

  try {
    const raw = await client.get(key);
    if (!raw) {
      return { hit: false, key, normalizedQuestion, hash };
    }

    const payload = JSON.parse(raw);
    const totalHits = await client.incr(CACHE_HITS_KEY);
    const latencyMs = Math.max(1, Math.round((performance.now() - start) * 100) / 100);

    recordUsage({
      courseId,
      examType,
      cacheHit: true,
      latencyMs,
      tokenCount: payload.tokenCount || 0,
      cacheKey: key
    });

    // Non-blocking audit update in MongoDB if connected
    if (mongoose.connection.readyState === 1) {
      setImmediate(() => {
        AnswerCache.updateOne(
          { cacheKey: key },
          { $inc: { cacheHits: 1 }, $set: { lastHitAt: new Date() } }
        ).catch(() => {});
      });
    }

    return {
      hit: true,
      key,
      normalizedQuestion,
      hash,
      payload,
      cacheHitsTotal: totalHits,
      latencyMs
    };
  } catch (err) {
    console.error('RAG cache lookup error:', err.message);
    return { hit: false, key, normalizedQuestion, hash };
  }
}

/**
 * Writes the RAG response payload to Redis (7-day TTL) and MongoDB audit collection asynchronously.
 */
function setCachedAnswer(courseId, examType, question, data) {
  const { key, normalizedQuestion, hash } = buildCacheKey(courseId, examType, question);
  const cachedAt = new Date().toISOString();
  const payload = {
    answerText: data.answerText || '',
    citations: data.citations || [],
    confidenceScore: data.confidenceScore ?? 0.9,
    cachedAt,
    tokenCount: data.tokenCount || 0
  };

  setImmediate(async () => {
    try {
      const client = getRedisClient();
      await client.set(key, JSON.stringify(payload), 'EX', TTL_7_DAYS_SECONDS);

      if (mongoose.connection.readyState === 1) {
        await AnswerCache.findOneAndUpdate(
          { cacheKey: key },
          {
            cacheKey: key,
            courseId: String(courseId),
            examType: String(examType || 'midterm').toLowerCase(),
            normalizedQuestion,
            questionHash: hash,
            answerText: payload.answerText,
            citations: payload.citations,
            confidenceScore: payload.confidenceScore,
            tokenCount: payload.tokenCount,
            cachedAt: new Date(cachedAt),
            expiresAt: new Date(Date.now() + TTL_7_DAYS_SECONDS * 1000)
          },
          { upsert: true, new: true }
        );
      }
    } catch (err) {
      console.error('RAG cache write error:', err.message);
    }
  });

  return { key, payload };
}

/**
 * Non-blocking SCAN & purge of all cached answers for a course.
 */
async function purgeCourseCache(courseId) {
  const pattern = `cache:rag:course:${String(courseId)}:*`;
  const client = getRedisClient();
  let cursor = '0';
  let purgedCount = 0;

  try {
    do {
      const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = String(nextCursor);
      if (Array.isArray(keys) && keys.length > 0) {
        purgedCount += await client.del(...keys);
      }
    } while (cursor !== '0');

    if (mongoose.connection.readyState === 1) {
      await AnswerCache.deleteMany({ courseId: String(courseId) }).catch(() => {});
    }

    return { purgedCount, pattern };
  } catch (err) {
    console.error('RAG cache purge error:', err.message);
    return { purgedCount, pattern, error: err.message };
  }
}

/**
 * Registers invalidation hooks on course resource lifecycle events.
 */
function registerCacheInvalidationHooks() {
  if (hooksRegistered) return;
  hooksRegistered = true;

  const events = [
    COURSE_EVENTS.RESOURCE_ADDED,
    COURSE_EVENTS.RESOURCE_REPLACED,
    COURSE_EVENTS.RESOURCE_DELETED,
    COURSE_EVENTS.RESOURCE_METADATA_UPDATED
  ];

  for (const eventName of events) {
    courseEventBus.on(eventName, ({ courseId }) => {
      if (!courseId) return;
      setImmediate(() => {
        purgeCourseCache(courseId);
      });
    });
  }
}

async function getCacheMetrics() {
  const client = getRedisClient();
  let totalHits = 0;
  if (typeof client.getCounter === 'function') {
    totalHits = await client.getCounter(CACHE_HITS_KEY);
  } else {
    totalHits = Number((await client.get(CACHE_HITS_KEY)) || 0);
  }

  return {
    cacheHits: totalHits,
    ttlSeconds: TTL_7_DAYS_SECONDS,
    usingFallbackStore: isUsingFallback(),
    recentUsage: usageRecords.slice(-20)
  };
}

module.exports = {
  TTL_7_DAYS_SECONDS,
  normalizeQuestion,
  hashQuestion,
  buildCacheKey,
  getCachedAnswer,
  setCachedAnswer,
  purgeCourseCache,
  registerCacheInvalidationHooks,
  recordUsage,
  getCacheMetrics
};
