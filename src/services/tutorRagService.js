const crypto = require('crypto');
const axios = require('axios');
const mongoose = require('mongoose');
const Redis = require('ioredis');
const ResourceChunk = require('../models/ResourceChunk');
const { getRedisConnectionOptions } = require('../config/redis');
const { buildExamScopeFilter } = require('./scopeFilter');

const SIMILARITY_THRESHOLD = 0.65;
const DEFAULT_TOP_K = 5;

function buildScopedCacheKey(courseId, examType, query) {
  const normalized = String(query || '').trim().toLowerCase();
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return `cache:rag:course:${String(courseId)}:${String(examType || 'midterm')}:${hash}`;
}

function buildStrictTutorPrompt(courseTitle, chunks = []) {
  const excerpts = chunks
    .map(
      (chunk, idx) =>
        `[Excerpt ${idx + 1} | doc: ${chunk.resourceTitle || 'Course Material'}, page: ${chunk.pageNo}]\n${chunk.chunkText}`
    )
    .join('\n\n');

  return [
    `You are the AI Academic Tutor for ${courseTitle}. Answer ONLY using the retrieved course excerpts below. For every factual claim, provide an inline citation in format [doc: {resourceTitle}, page: {pageNo}]. If the excerpts do not contain the answer, explicitly state that this topic is not covered in the teacher's approved course materials. Do not hallucinate or extrapolate beyond provided context.`,
    '',
    '--- RETRIEVED COURSE EXCERPTS ---',
    excerpts
  ].join('\n');
}

function buildOutOfScopeReply(courseTitle) {
  return `This concept is not found in the approved course materials for ${courseTitle}.`;
}

function clampChunksToTokenBudget(chunks = [], maxContextTokens = 2500) {
  const selected = [];
  let runningTokens = 0;

  for (const chunk of chunks) {
    const tokens = chunk.tokenCount || Math.ceil((chunk.chunkText || '').length / 4);
    if (selected.length > 0 && runningTokens + tokens > maxContextTokens) {
      break;
    }
    selected.push(chunk);
    runningTokens += tokens;
  }

  return selected;
}

function computeConfidence(chunks = []) {
  if (!chunks.length) {
    return { score: 0, groundingLevel: 'Low Grounding' };
  }
  const sum = chunks.reduce((acc, c) => acc + (Number(c.score) || 0), 0);
  const avg = Number((sum / chunks.length).toFixed(4));

  let groundingLevel = 'Low Grounding';
  if (avg >= 0.8) groundingLevel = 'High Grounding';
  else if (avg >= SIMILARITY_THRESHOLD) groundingLevel = 'Moderate Grounding';

  return { score: avg, groundingLevel };
}

function formatCitations(chunks = []) {
  return chunks.map((chunk) => ({
    resourceId: chunk.resourceId,
    resourceTitle: chunk.resourceTitle || 'Course Material',
    pageNo: chunk.pageNo,
    snippet: (chunk.chunkText || '').slice(0, 260)
  }));
}

async function retrieveVectorChunks({
  courseId,
  examType = 'midterm',
  cumulativeFinalScope = false,
  queryEmbedding,
  topK = DEFAULT_TOP_K,
  maxContextTokens = 2500,
  ResourceChunkModel = ResourceChunk
}) {
  const scopeFilter = buildExamScopeFilter({ courseId, examType, cumulativeFinalScope });
  const allowedExamTypes = scopeFilter.examType.$in;

  const pipeline = [
    {
      $vectorSearch: {
        index: 'vector_index',
        path: 'embedding',
        queryVector: queryEmbedding,
        numCandidates: topK * 10,
        limit: topK,
        filter: {
          courseId: new mongoose.Types.ObjectId(String(courseId)),
          examType: { $in: allowedExamTypes }
        }
      }
    },
    {
      $match: {
        approvalStatus: 'approved'
      }
    },
    {
      $lookup: {
        from: 'resources',
        localField: 'resourceId',
        foreignField: '_id',
        as: 'resource'
      }
    },
    {
      $unwind: {
        path: '$resource',
        preserveNullAndEmptyArrays: true
      }
    },
    {
      $match: {
        $or: [
          { resource: { $exists: false } },
          { 'resource.status': 'active', 'resource.approvalStatus': 'approved' }
        ]
      }
    },
    {
      $project: {
        resourceId: 1,
        pageNo: 1,
        chunkText: 1,
        tokenCount: 1,
        examType: 1,
        topic: 1,
        resourceTitle: { $ifNull: ['$resource.title', '$resource.fileName'] },
        score: { $meta: 'vectorSearchScore' }
      }
    }
  ];

  const rawChunks = await ResourceChunkModel.aggregate(pipeline);
  return clampChunksToTokenBudget(rawChunks, maxContextTokens);
}

async function getCachedTutorResponse(cacheKey, redisClient = null) {
  let client = redisClient;
  try {
    if (!client) {
      const opts = getRedisConnectionOptions();
      const fastOpts = { lazyConnect: true, connectTimeout: 1500, maxRetriesPerRequest: 1, retryStrategy: () => null };
      client = opts.url ? new Redis(opts.url, fastOpts) : new Redis({ ...opts, ...fastOpts });
      client.on('error', () => {});
      await client.connect();
    }
    const raw = await client.get(cacheKey);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  } finally {
    if (!redisClient && client && typeof client.quit === 'function') {
      await client.quit().catch(() => {});
    }
  }
}

async function setCachedTutorResponse(cacheKey, payload, ttlSeconds = 1800, redisClient = null) {
  let client = redisClient;
  try {
    if (!client) {
      const opts = getRedisConnectionOptions();
      const fastOpts = { lazyConnect: true, connectTimeout: 1500, maxRetriesPerRequest: 1, retryStrategy: () => null };
      client = opts.url ? new Redis(opts.url, fastOpts) : new Redis({ ...opts, ...fastOpts });
      client.on('error', () => {});
      await client.connect();
    }
    await client.set(cacheKey, JSON.stringify(payload), 'EX', ttlSeconds);
  } catch {
    // Ignore cache write errors
  } finally {
    if (!redisClient && client && typeof client.quit === 'function') {
      await client.quit().catch(() => {});
    }
  }
}

async function streamOpenAIChat({ systemPrompt, userMessage, history = [], onToken }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is required for AI Tutor streaming');
  }

  const model = process.env.TUTOR_LLM_MODEL || 'gpt-4o-mini';
  const messages = [
    { role: 'system', content: systemPrompt },
    ...history.slice(-6).map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: userMessage }
  ];

  const response = await axios.post(
    'https://api.openai.com/v1/chat/completions',
    {
      model,
      messages,
      temperature: 0.2,
      stream: true,
      stream_options: { include_usage: true }
    },
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      responseType: 'stream',
      timeout: 60000
    }
  );

  let fullContent = '';
  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let buffer = '';

  await new Promise((resolve, reject) => {
    response.data.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === '[DONE]') continue;

        try {
          const parsed = JSON.parse(dataStr);
          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta) {
            fullContent += delta;
            onToken?.(delta);
          }
          if (parsed.usage) {
            usage = {
              promptTokens: parsed.usage.prompt_tokens || 0,
              completionTokens: parsed.usage.completion_tokens || 0,
              totalTokens: parsed.usage.total_tokens || 0
            };
          }
        } catch {
          // Ignore partial SSE JSON frames
        }
      }
    });

    response.data.on('end', resolve);
    response.data.on('error', reject);
  });

  return { content: fullContent, usage, model };
}

module.exports = {
  SIMILARITY_THRESHOLD,
  DEFAULT_TOP_K,
  buildScopedCacheKey,
  buildStrictTutorPrompt,
  buildOutOfScopeReply,
  clampChunksToTokenBudget,
  computeConfidence,
  formatCitations,
  retrieveVectorChunks,
  getCachedTutorResponse,
  setCachedTutorResponse,
  streamOpenAIChat
};
