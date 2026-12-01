import { describe, expect, it, vi } from "vitest";

import {
  CONNECT_SCRIPT,
  createOnlinePresenceStore,
  DISCONNECT_SCRIPT,
} from "../../src/presence/onlineStore.js";

function fakeRedis() {
  const set = new Set<string>();
  const hash = new Map<string, number>();
  const expiry = new Map<string, number>();
  let nowMs = 1_000_000;

  const purgeStale = (now: number) => {
    for (const [id, score] of [...expiry.entries()]) {
      if (score <= now) {
        hash.delete(id);
        set.delete(id);
        expiry.delete(id);
      }
    }
  };

  return {
    isReady: true,
    async eval(script: string, opts: { keys: string[]; arguments: string[] }) {
      const playerId = opts.arguments[0]!;
      const now = Number(opts.arguments[1]);
      const expiresAt = Number(opts.arguments[2]);
      purgeStale(now);

      if (script.includes("HINCRBY', KEYS[1], ARGV[1], 1)")) {
        const count = (hash.get(playerId) ?? 0) + 1;
        hash.set(playerId, count);
        if (count === 1) {
          set.add(playerId);
        }
        expiry.set(playerId, expiresAt);
        return count;
      }

      const current = hash.get(playerId) ?? 0;
      if (current <= 0) {
        hash.delete(playerId);
        set.delete(playerId);
        expiry.delete(playerId);
        return 0;
      }
      const count = current - 1;
      if (count <= 0) {
        hash.delete(playerId);
        set.delete(playerId);
        expiry.delete(playerId);
        return 0;
      }
      hash.set(playerId, count);
      expiry.set(playerId, expiresAt);
      return count;
    },
    advance(ms: number) {
      nowMs += ms;
    },
    getNow() {
      return nowMs;
    },
    snapshot() {
      return { set: [...set], hash: Object.fromEntries(hash), expiry: Object.fromEntries(expiry) };
    },
  };
}

describe("online presence store", () => {
  it("does not use HGET inside presence Lua (keeps ACL surface small)", () => {
    expect(CONNECT_SCRIPT).not.toMatch(/\bHGET\b/i);
    expect(DISCONNECT_SCRIPT).not.toMatch(/\bHGET\b/i);
    expect(DISCONNECT_SCRIPT).toMatch(/HINCRBY/);
  });

  it("adds on first connect and removes after last disconnect", async () => {
    const redis = fakeRedis();
    const store = createOnlinePresenceStore({
      redis: redis as never,
      onlineSetKey: "online",
      connHashKey: "conns",
      expiryZSetKey: "expiry",
      ttlSeconds: 60,
      logger: { warn: vi.fn() } as never,
      now: () => redis.getNow(),
    });

    await store.trackConnect(7);
    await store.trackConnect(7);
    expect(redis.snapshot().set).toEqual(["7"]);
    expect(redis.snapshot().hash).toEqual({ "7": 2 });

    await store.trackDisconnect(7);
    expect(redis.snapshot().hash).toEqual({ "7": 1 });

    await store.trackDisconnect(7);
    expect(redis.snapshot()).toEqual({ set: [], hash: {}, expiry: {} });
  });

  it("is idempotent when disconnecting an already-absent player", async () => {
    const redis = fakeRedis();
    const store = createOnlinePresenceStore({
      redis: redis as never,
      onlineSetKey: "online",
      connHashKey: "conns",
      expiryZSetKey: "expiry",
      ttlSeconds: 60,
      logger: { warn: vi.fn() } as never,
      now: () => redis.getNow(),
    });

    await store.trackDisconnect(9);
    await store.trackDisconnect(9);
    expect(redis.snapshot()).toEqual({ set: [], hash: {}, expiry: {} });
  });

  it("purges stale members on the next presence mutation", async () => {
    const redis = fakeRedis();
    const store = createOnlinePresenceStore({
      redis: redis as never,
      onlineSetKey: "online",
      connHashKey: "conns",
      expiryZSetKey: "expiry",
      ttlSeconds: 60,
      logger: { warn: vi.fn() } as never,
      now: () => redis.getNow(),
    });

    await store.trackConnect(3);
    expect(redis.snapshot().set).toEqual(["3"]);

    redis.advance(61_000);
    await store.trackConnect(4);
    expect(redis.snapshot().set).toEqual(["4"]);
    expect(redis.snapshot().hash).toEqual({ "4": 1 });
  });
});
