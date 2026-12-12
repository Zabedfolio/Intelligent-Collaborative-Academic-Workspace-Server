const Redis = require('ioredis');

class InMemoryRedisFallback {
  constructor() {
    this.store = new Map();
    this.counters = new Map();
    this.zsets = new Map();
  }

  _isExpired(entry) {
    return entry && entry.expiresAt !== null && Date.now() > entry.expiresAt;
  }

  async get(key) {
    const entry = this.store.get(key);
    if (!entry || this._isExpired(entry)) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key, value, mode, ttlSeconds) {
    const expiresAt = mode === 'EX' && ttlSeconds ? Date.now() + Number(ttlSeconds) * 1000 : null;
    this.store.set(key, { value: String(value), expiresAt });
    return 'OK';
  }

  async setex(key, ttlSeconds, value) {
    return this.set(key, value, 'EX', ttlSeconds);
  }

  async incr(key) {
    const next = (this.counters.get(key) || 0) + 1;
    this.counters.set(key, next);
    return next;
  }

  async getCounter(key) {
    return this.counters.get(key) || 0;
  }

  async scan(cursor, _matchFlag, pattern, _countFlag, _count) {
    const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
    const matched = [];
    for (const [k, entry] of this.store.entries()) {
      if (this._isExpired(entry)) {
        this.store.delete(k);
        continue;
      }
      if (regex.test(k)) {
        matched.push(k);
      }
    }
    return ['0', matched];
  }

  async del(...keys) {
    let deleted = 0;
    for (const k of keys.flat()) {
      if (this.store.delete(k)) deleted += 1;
    }
    return deleted;
  }

  async zadd(key, score, member) {
    if (!this.zsets.has(key)) this.zsets.set(key, []);
    const list = this.zsets.get(key);
    list.push({ score: Number(score), member: String(member) });
    list.sort((a, b) => a.score - b.score);
    return 1;
  }

  async zremrangebyscore(key, min, max) {
    const list = this.zsets.get(key);
    if (!list) return 0;
    const minNum = Number(min);
    const maxNum = Number(max);
    const kept = list.filter((item) => item.score < minNum || item.score > maxNum);
    const removed = list.length - kept.length;
    this.zsets.set(key, kept);
    return removed;
  }

  async zcard(key) {
    return (this.zsets.get(key) || []).length;
  }

  async zrange(key, start, stop) {
    const list = this.zsets.get(key) || [];
    const end = stop < 0 ? list.length + stop + 1 : stop + 1;
    return list.slice(start, end).map((item) => item.member);
  }

  async expire(_key, _seconds) {
    return 1;
  }
}

let redisClient = null;
let fallbackClient = new InMemoryRedisFallback();
let useFallback = false;

function getRedisClient() {
  if (useFallback) return fallbackClient;

  if (redisClient) {
    return redisClient.status === 'ready' ? redisClient : fallbackClient;
  }

  const hasRedisConfig = Boolean(process.env.REDIS_URL || process.env.REDIS_HOST);
  if (!hasRedisConfig) {
    useFallback = true;
    return fallbackClient;
  }

  try {
    redisClient = process.env.REDIS_URL
      ? new Redis(process.env.REDIS_URL, {
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false,
          connectTimeout: 1000,
          retryStrategy: () => null
        })
      : new Redis({
          host: process.env.REDIS_HOST || '127.0.0.1',
          port: Number(process.env.REDIS_PORT || 6379),
          password: process.env.REDIS_PASSWORD || undefined,
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false,
          connectTimeout: 1000,
          retryStrategy: () => null
        });

    redisClient.on('ready', () => {
      useFallback = false;
    });

    redisClient.on('error', () => {
      useFallback = true;
    });

    return redisClient.status === 'ready' ? redisClient : fallbackClient;
  } catch {
    useFallback = true;
    return fallbackClient;
  }
}

function isUsingFallback() {
  return useFallback;
}

module.exports = {
  getRedisClient,
  isUsingFallback,
  InMemoryRedisFallback
};
