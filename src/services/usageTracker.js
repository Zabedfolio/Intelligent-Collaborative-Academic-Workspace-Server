const mongoose = require('mongoose');
const UsageLog = require('../models/UsageLog');
const { getRedisClient } = require('../config/redis');

const BURST_LIMIT_PER_MIN = Number(process.env.BURST_RATE_LIMIT || 10);
const DAILY_QUERY_QUOTA = Number(process.env.DAILY_QUERY_QUOTA || 100);
const BURST_WINDOW_MS = 60 * 1000;
const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;

const inMemoryUsageLogs = [];

/**
 * Estimates USD cost based on token counts (cache hits cost $0).
 */
function calculateCostUsd({ promptTokens = 0, contextTokens = 0, completionTokens = 0, cacheHit = false }) {
  if (cacheHit) return 0;
  const inputCost = ((promptTokens + contextTokens) / 1_000_000) * 0.075;
  const outputCost = (completionTokens / 1_000_000) * 0.3;
  return Number((inputCost + outputCost).toFixed(6));
}

/**
 * Intercepts LLM completion tokens and inserts a usage_logs record asynchronously
 * so it adds zero latency to the student's streaming response (FR-30).
 */
function trackUsageAsync({
  userId,
  courseId,
  queryType = 'tutor',
  promptTokens = 0,
  contextTokens = 0,
  completionTokens = 0,
  cacheHit = false
}) {
  const totalTokens = promptTokens + contextTokens + completionTokens;
  const estimatedCostUsd = calculateCostUsd({ promptTokens, contextTokens, completionTokens, cacheHit });

  const record = {
    userId: userId && mongoose.Types.ObjectId.isValid(userId) ? userId : undefined,
    courseId: courseId && mongoose.Types.ObjectId.isValid(courseId) ? courseId : undefined,
    queryType,
    promptTokens,
    contextTokens,
    completionTokens,
    totalTokens,
    cacheHit: Boolean(cacheHit),
    estimatedCostUsd,
    timestamp: new Date()
  };

  inMemoryUsageLogs.push({
    ...record,
    rawUserId: userId ? String(userId) : 'anonymous',
    rawCourseId: courseId ? String(courseId) : 'global'
  });
  if (inMemoryUsageLogs.length > 500) {
    inMemoryUsageLogs.shift();
  }

  setImmediate(async () => {
    try {
      if (mongoose.connection.readyState === 1) {
        await UsageLog.create(record);
      }
    } catch (err) {
      console.error('Async usageTracker insert error:', err.message);
    }
  });

  return record;
}

/**
 * Computes current burst & daily quota status for a student from Redis sliding windows.
 */
async function getQuotaStatus(studentKey) {
  const now = Date.now();
  const client = getRedisClient();
  const burstKey = `ratelimit:burst:${studentKey}`;
  const dailyKey = `ratelimit:daily:${studentKey}`;

  await client.zremrangebyscore(burstKey, 0, now - BURST_WINDOW_MS);
  await client.zremrangebyscore(dailyKey, 0, now - DAILY_WINDOW_MS);

  const burstUsed = await client.zcard(burstKey);
  const dailyUsed = await client.zcard(dailyKey);

  let burstResetAt = new Date(now + BURST_WINDOW_MS).toISOString();
  const oldestBurst = await client.zrange(burstKey, 0, 0);
  if (oldestBurst && oldestBurst.length > 0) {
    const oldestTs = Number(String(oldestBurst[0]).split(':')[0]);
    if (!Number.isNaN(oldestTs)) {
      burstResetAt = new Date(oldestTs + BURST_WINDOW_MS).toISOString();
    }
  }

  let dailyResetAt = new Date(now + DAILY_WINDOW_MS).toISOString();
  const oldestDaily = await client.zrange(dailyKey, 0, 0);
  if (oldestDaily && oldestDaily.length > 0) {
    const oldestTs = Number(String(oldestDaily[0]).split(':')[0]);
    if (!Number.isNaN(oldestTs)) {
      dailyResetAt = new Date(oldestTs + DAILY_WINDOW_MS).toISOString();
    }
  }

  const dailyRemaining = Math.max(0, DAILY_QUERY_QUOTA - dailyUsed);
  const burstRemaining = Math.max(0, BURST_LIMIT_PER_MIN - burstUsed);

  return {
    used: dailyUsed,
    limit: DAILY_QUERY_QUOTA,
    remaining: dailyRemaining,
    resetAt: dailyResetAt,
    burstUsed,
    burstLimit: BURST_LIMIT_PER_MIN,
    burstRemaining,
    burstResetAt
  };
}

function getRecentUsageLogs(limit = 20) {
  return inMemoryUsageLogs.slice(-limit);
}

module.exports = {
  BURST_LIMIT_PER_MIN,
  DAILY_QUERY_QUOTA,
  BURST_WINDOW_MS,
  DAILY_WINDOW_MS,
  calculateCostUsd,
  trackUsageAsync,
  getQuotaStatus,
  getRecentUsageLogs
};
