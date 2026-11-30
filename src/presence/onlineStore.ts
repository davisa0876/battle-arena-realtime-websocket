import type { Logger } from "pino";
import type { RedisClientType } from "redis";

export type OnlinePresenceStore = {
  trackConnect: (playerId: number) => Promise<void>;
  trackDisconnect: (playerId: number) => Promise<void>;
};

/**
 * Atomic connect: purge expired members, HINCRBY, SADD on first conn, refresh expiry score + TTLs.
 * KEYS[1]=conns HASH, KEYS[2]=online SET, KEYS[3]=expiry ZSET
 * ARGV[1]=playerId, ARGV[2]=nowMs, ARGV[3]=expiresAtMs, ARGV[4]=ttlSeconds
 */
const CONNECT_SCRIPT = `
local stale = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', ARGV[2])
for _, id in ipairs(stale) do
  redis.call('HDEL', KEYS[1], id)
  redis.call('SREM', KEYS[2], id)
  redis.call('ZREM', KEYS[3], id)
end
local count = redis.call('HINCRBY', KEYS[1], ARGV[1], 1)
if count == 1 then
  redis.call('SADD', KEYS[2], ARGV[1])
end
redis.call('ZADD', KEYS[3], ARGV[3], ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[4])
redis.call('EXPIRE', KEYS[2], ARGV[4])
redis.call('EXPIRE', KEYS[3], ARGV[4])
return count
`;

/**
 * Atomic disconnect: purge expired, HINCRBY -1 (floor at 0), clear membership when last conn leaves.
 * Idempotent when the player is already absent (returns 0 without going negative).
 */
const DISCONNECT_SCRIPT = `
local stale = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', ARGV[2])
for _, id in ipairs(stale) do
  redis.call('HDEL', KEYS[1], id)
  redis.call('SREM', KEYS[2], id)
  redis.call('ZREM', KEYS[3], id)
end
local current = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '0')
if current <= 0 then
  redis.call('HDEL', KEYS[1], ARGV[1])
  redis.call('SREM', KEYS[2], ARGV[1])
  redis.call('ZREM', KEYS[3], ARGV[1])
  return 0
end
local count = redis.call('HINCRBY', KEYS[1], ARGV[1], -1)
if count <= 0 then
  redis.call('HDEL', KEYS[1], ARGV[1])
  redis.call('SREM', KEYS[2], ARGV[1])
  redis.call('ZREM', KEYS[3], ARGV[1])
  return 0
end
redis.call('ZADD', KEYS[3], ARGV[3], ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[4])
redis.call('EXPIRE', KEYS[2], ARGV[4])
redis.call('EXPIRE', KEYS[3], ARGV[4])
return count
`;

/**
 * Redis-backed WS presence: SET of online player IDs + HASH of connection counts + expiry ZSET.
 * Multi-tab safe via refcount; best-effort (failures are logged, never throw to callers).
 * Stale members (missed $disconnect) age out via expiry scores without periodic polling.
 */
export function createOnlinePresenceStore(deps: {
  redis: RedisClientType;
  onlineSetKey: string;
  connHashKey: string;
  expiryZSetKey: string;
  ttlSeconds: number;
  logger: Logger;
  now?: () => number;
}): OnlinePresenceStore {
  const field = (playerId: number): string => String(playerId);
  const now = deps.now ?? (() => Date.now());

  return {
    async trackConnect(playerId) {
      if (!deps.redis.isReady) {
        return;
      }
      try {
        const expiresAt = now() + deps.ttlSeconds * 1000;
        await deps.redis.eval(CONNECT_SCRIPT, {
          keys: [deps.connHashKey, deps.onlineSetKey, deps.expiryZSetKey],
          arguments: [field(playerId), String(now()), String(expiresAt), String(deps.ttlSeconds)],
        });
      } catch (error) {
        deps.logger.warn(
          { err: error instanceof Error ? error.message : String(error), playerId },
          "presence trackConnect failed",
        );
      }
    },

    async trackDisconnect(playerId) {
      if (!deps.redis.isReady) {
        return;
      }
      try {
        const expiresAt = now() + deps.ttlSeconds * 1000;
        await deps.redis.eval(DISCONNECT_SCRIPT, {
          keys: [deps.connHashKey, deps.onlineSetKey, deps.expiryZSetKey],
          arguments: [field(playerId), String(now()), String(expiresAt), String(deps.ttlSeconds)],
        });
      } catch (error) {
        deps.logger.warn(
          { err: error instanceof Error ? error.message : String(error), playerId },
          "presence trackDisconnect failed",
        );
      }
    },
  };
}
