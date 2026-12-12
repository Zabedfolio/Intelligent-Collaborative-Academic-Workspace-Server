const Redis = require('ioredis');
const { getRedisConnectionOptions } = require('../config/redis');

/**
 * Deletes all Redis cache keys matching `cache:rag:course:{courseId}:*` using SCAN.
 */
async function invalidateCourseRagCache(courseId, deps = {}) {
  if (!courseId) return 0;

  const pattern = `cache:rag:course:${String(courseId)}:*`;
  const providedClient = deps.redisClient;
  let client = providedClient;

  if (!client) {
    const opts = getRedisConnectionOptions();
    const fastOpts = {
      lazyConnect: true,
      connectTimeout: 2000,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null
    };
    client = opts.url ? new Redis(opts.url, fastOpts) : new Redis({ ...opts, ...fastOpts });
    client.on('error', () => {});
  }

  let deletedCount = 0;
  try {
    if (!providedClient && typeof client.connect === 'function' && client.status === 'wait') {
      await client.connect();
    }

    let cursor = '0';
    do {
      const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = String(nextCursor);
      if (Array.isArray(keys) && keys.length > 0) {
        deletedCount += await client.del(...keys);
      }
    } while (cursor !== '0');
  } catch (error) {
    console.warn(`[CacheInvalidation] Redis invalidation skipped for ${pattern}: ${error.message}`);
  } finally {
    if (!providedClient && client && typeof client.quit === 'function') {
      await client.quit().catch(() => {});
    }
  }

  return deletedCount;
}

/**
 * Emits a real-time Socket.IO event so enrolled student interfaces refresh contextLastUpdated.
 */
function emitCourseContextUpdated(io, courseId, contextLastUpdated) {
  if (!io || !courseId) return;
  const payload = {
    courseId: String(courseId),
    contextLastUpdated: contextLastUpdated || new Date().toISOString()
  };
  io.to(`course:${String(courseId)}`).emit('course:contextUpdated', payload);
  io.emit('course:contextUpdated', payload);
}

module.exports = {
  invalidateCourseRagCache,
  emitCourseContextUpdated
};
