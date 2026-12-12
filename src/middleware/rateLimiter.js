const crypto = require('crypto');
const { getRedisClient } = require('../config/redis');
const {
  BURST_LIMIT_PER_MIN,
  DAILY_QUERY_QUOTA,
  BURST_WINDOW_MS,
  DAILY_WINDOW_MS
} = require('../services/usageTracker');

function resolveStudentKey(req) {
  return String(
    req.user?.id ||
      req.user?._id ||
      req.headers['x-student-id'] ||
      req.body?.userId ||
      req.query?.userId ||
      req.ip ||
      'anonymous'
  );
}

/**
 * Redis Sliding-Window Rate Limiter Middleware:
 * - Burst limit: max 10 requests/min per student
 * - Daily quota: configurable (default 100 queries/day per student)
 */
const rateLimiter = ({
  burstLimit = BURST_LIMIT_PER_MIN,
  dailyQuota = Number(process.env.DAILY_QUERY_QUOTA || DAILY_QUERY_QUOTA)
} = {}) => {
  return async (req, res, next) => {
    try {
      const now = Date.now();
      const studentKey = resolveStudentKey(req);
      const client = getRedisClient();

      const burstKey = `ratelimit:burst:${studentKey}`;
      const dailyKey = `ratelimit:daily:${studentKey}`;

      // 1. Prune expired entries outside sliding windows
      await client.zremrangebyscore(burstKey, 0, now - BURST_WINDOW_MS);
      await client.zremrangebyscore(dailyKey, 0, now - DAILY_WINDOW_MS);

      const burstCount = await client.zcard(burstKey);
      const dailyCount = await client.zcard(dailyKey);

      // 2. Check Daily Quota (FR-29)
      if (dailyCount >= dailyQuota) {
        const oldestDaily = await client.zrange(dailyKey, 0, 0);
        const oldestTs = oldestDaily?.[0] ? Number(String(oldestDaily[0]).split(':')[0]) : now;
        const resetAtMs = (Number.isNaN(oldestTs) ? now : oldestTs) + DAILY_WINDOW_MS;
        const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - now) / 1000));

        res.setHeader('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          success: false,
          limitType: 'daily',
          error: `You have reached your daily AI Tutor allowance of ${dailyQuota} questions. Your quota will reset automatically in ${Math.ceil(retryAfterSeconds / 60)} minutes.`,
          retryAfterSeconds,
          resetAt: new Date(resetAtMs).toISOString(),
          quota: {
            used: dailyCount,
            limit: dailyQuota,
            remaining: 0
          }
        });
      }

      // 3. Check Burst Rate Limit (10 req/min)
      if (burstCount >= burstLimit) {
        const oldestBurst = await client.zrange(burstKey, 0, 0);
        const oldestTs = oldestBurst?.[0] ? Number(String(oldestBurst[0]).split(':')[0]) : now;
        const resetAtMs = (Number.isNaN(oldestTs) ? now : oldestTs) + BURST_WINDOW_MS;
        const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - now) / 1000));

        res.setHeader('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          success: false,
          limitType: 'burst',
          error: `You are sending questions too quickly (limit: ${burstLimit} requests per minute). Please wait ${retryAfterSeconds} seconds before trying again.`,
          retryAfterSeconds,
          resetAt: new Date(resetAtMs).toISOString(),
          quota: {
            used: dailyCount,
            limit: dailyQuota,
            remaining: Math.max(0, dailyQuota - dailyCount)
          }
        });
      }

      // 4. Record current request in both sliding windows
      const member = `${now}:${crypto.randomUUID()}`;
      await client.zadd(burstKey, now, member);
      await client.expire(burstKey, Math.ceil(BURST_WINDOW_MS / 1000));

      await client.zadd(dailyKey, now, member);
      await client.expire(dailyKey, Math.ceil(DAILY_WINDOW_MS / 1000));

      req.studentKey = studentKey;
      req.quotaStatus = {
        used: dailyCount + 1,
        limit: dailyQuota,
        remaining: Math.max(0, dailyQuota - (dailyCount + 1)),
        resetAt: new Date(now + DAILY_WINDOW_MS).toISOString()
      };

      return next();
    } catch (error) {
      console.error('Rate limiter error:', error);
      return next();
    }
  };
};

module.exports = {
  rateLimiter,
  resolveStudentKey
};
