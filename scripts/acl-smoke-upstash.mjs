#!/usr/bin/env node
/**
 * CP-05 Redis ACL smoke — Node Redis (application createRedisHandle).
 *
 * Production (default): rediss:// + username battle_arena_realtime; requires dist/.
 * Local disposable: redis:// with REDIS_SMOKE_ALLOW_PLAINTEXT=1.
 *
 * Never runs FLUSHDB/FLUSHALL/KEYS. Never touches shared presence keys
 * (battle-arena:presence:online|conns|expiry). Presence Lua is exercised only
 * against isolated battle-arena:presence:cp05:{runId}:* when
 * REDIS_SMOKE_PRESENCE_ISOLATED=1 (local harness ACL).
 */

import { readFileSync, existsSync } from "node:fs";
import { randomBytes, randomInt } from "node:crypto";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const EXPECTED_USER = "battle_arena_realtime";
const CONNECT_TIMEOUT_MS = 5_000;
const COMMAND_TIMEOUT_MS = 5_000;
const TICKET_KEY_RE = /^battle-arena:ws-ticket:cp05-[0-9a-f]{16}$/;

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

const DISCONNECT_SCRIPT = `
local stale = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', ARGV[2])
for _, id in ipairs(stale) do
  redis.call('HDEL', KEYS[1], id)
  redis.call('SREM', KEYS[2], id)
  redis.call('ZREM', KEYS[3], id)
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

const TRY_REGISTER = `
local now = ARGV[10]
local allCount = redis.call("ZCOUNT", KEYS[2], now, "+inf")
if allCount >= tonumber(ARGV[7]) then return 0 end
local userCount = redis.call("ZCOUNT", KEYS[3], now, "+inf")
if userCount >= tonumber(ARGV[8]) then return 0 end
local ipCount = redis.call("ZCOUNT", KEYS[4], now, "+inf")
if ipCount >= tonumber(ARGV[9]) then return 0 end
redis.call("HSET", KEYS[1], "player_id", ARGV[2], "source_ip", ARGV[3], "connected_at", ARGV[4])
redis.call("EXPIRE", KEYS[1], ARGV[6])
redis.call("ZADD", KEYS[2], ARGV[5], ARGV[1])
redis.call("EXPIRE", KEYS[2], ARGV[6])
redis.call("ZADD", KEYS[3], ARGV[5], ARGV[1])
redis.call("EXPIRE", KEYS[3], ARGV[6])
redis.call("ZADD", KEYS[4], ARGV[5], ARGV[1])
redis.call("EXPIRE", KEYS[4], ARGV[6])
redis.call("ZREMRANGEBYSCORE", KEYS[2], "-inf", now)
return 1
`;

function sanitize(message) {
  let s = String(message ?? "");
  s = s.replace(/rediss?:\/\/[^\s'"]+/gi, "[redacted-url]");
  s = s.replace(/(password|passwd|token|auth)\s*[:=]\s*\S+/gi, "$1=[redacted]");
  s = s.replace(/[A-Za-z0-9_-]{20,}@/g, "[redacted]@");
  return s;
}

function targetSummary(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.username || "(none)"}@${u.hostname}${u.port ? `:${u.port}` : ""}`;
  } catch {
    return "(unparseable)";
  }
}

function ok(label) {
  console.log(`OK  ${label}`);
}

function fail(label, detail) {
  throw new Error(`FAIL: ${label}${detail ? ` — ${sanitize(detail)}` : ""}`);
}

async function withTimeout(promise, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timeout after ${COMMAND_TIMEOUT_MS}ms: ${label}`)),
          COMMAND_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function expectNoperm(fn, label) {
  try {
    await withTimeout(Promise.resolve().then(() => fn()), label);
    fail(label, "expected NOPERM");
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("FAIL:")) throw e;
    const msg = sanitize(e?.message ?? e).toLowerCase();
    if (msg.includes("noperm") || msg.includes("noper") || msg.includes("permission")) {
      ok(`${label} (denied)`);
      return;
    }
    fail(label, `unexpected error: ${sanitize(e?.message ?? e)}`);
  }
}

function assertTicketKey(key) {
  if (typeof key !== "string" || !TICKET_KEY_RE.test(key)) {
    fail(
      "ticket key shape",
      "expected battle-arena:ws-ticket:cp05- + 16 lowercase hex chars",
    );
  }
}

let handle = null;
const created = [];

try {
  const url = process.env.REDIS_REALTIME_URL ?? "";
  if (!url) {
    throw new Error("REDIS_REALTIME_URL is required. Do not commit it.");
  }

  const allowPlain = process.env.REDIS_SMOKE_ALLOW_PLAINTEXT === "1";
  const schemeOk =
    url.startsWith("rediss://") || (allowPlain && url.startsWith("redis://"));
  if (!schemeOk) {
    throw new Error(
      allowPlain
        ? "REDIS_REALTIME_URL must use redis:// or rediss://."
        : "REDIS_REALTIME_URL must use rediss:// (TLS). Set REDIS_SMOKE_ALLOW_PLAINTEXT=1 only for disposable local Redis.",
    );
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("REDIS_REALTIME_URL is not a valid URL.");
  }

  const expectedUser = process.env.REDIS_SMOKE_EXPECT_USER || EXPECTED_USER;
  if (parsed.username !== expectedUser) {
    throw new Error(`ACL username mismatch: expected ${expectedUser}.`);
  }

  if (!allowPlain && parsed.protocol !== "rediss:") {
    throw new Error("TLS required (rediss://) for non-local smoke.");
  }

  const requireTls = !allowPlain;
  const root = dirname(fileURLToPath(import.meta.url));
  const distClient = join(root, "../dist/redis/client.js");
  if (!existsSync(distClient)) {
    throw new Error(
      "dist/redis/client.js missing — run npm run build before creating the API ticket.",
    );
  }

  let ticketKey = process.env.REDIS_TICKET_KEY ?? "";
  const handoff = process.env.REDIS_TICKET_PAYLOAD_FILE ?? "";
  if (!ticketKey && handoff && existsSync(handoff)) {
    const parsedHandoff = JSON.parse(readFileSync(handoff, "utf8"));
    ticketKey = parsedHandoff.key;
  }
  if (!ticketKey) {
    fail(
      "ticket handoff",
      "set REDIS_TICKET_KEY or REDIS_TICKET_PAYLOAD_FILE from API smoke (after npm run build)",
    );
  }
  assertTicketKey(ticketKey);

  const runId = randomBytes(8).toString("hex");
  const smokePlayerId = randomInt(2_100_000_000, 2_147_000_000);
  const prefix = `battle-arena:ws-registry:cp05-${runId}:`;
  const connId = `c-${runId}`;
  const presencePrefix = `battle-arena:presence:cp05:${runId}:`;
  const presenceOnline = `${presencePrefix}online`;
  const presenceConns = `${presencePrefix}conns`;
  const presenceExpiry = `${presencePrefix}expiry`;
  const foreignLaravelKey = `battle-arena:laravel:cp05:${runId}:foreign`;

  console.log(
    `CP-05 Node Redis smoke run_id=${runId} player_id=${smokePlayerId} target=${targetSummary(url)}`,
  );

  const mod = await import(pathToFileURL(distClient).href);
  handle = mod.createRedisHandle({
    url,
    requireTls,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    maxReconnectAttempts: 0,
    disableOfflineQueue: true,
  });

  await withTimeout(handle.connect(), "connect");
  ok(
    `using createRedisHandle (${requireTls ? "TLS" : "plaintext-local"} + user ${expectedUser} + connect≤${CONNECT_TIMEOUT_MS}ms)`,
  );

  const client = handle.client;

  const pong = await withTimeout(client.ping(), "ping");
  if (pong !== "PONG") fail("PING", String(pong));
  ok("PING");

  const first = await withTimeout(client.getDel(ticketKey), "getdel-1");
  if (first == null) fail("GETDEL ticket first redeem", "nil");
  ok("GETDEL ticket (Predis → realtime)");
  const second = await withTimeout(client.getDel(ticketKey), "getdel-2");
  if (second != null) fail("GETDEL ticket second redeem", "expected nil");
  ok("GETDEL ticket second redeem → nil");

  const now = Date.now();
  const exp = now + 60_000;
  const kConn = `${prefix}conn:${connId}`;
  const kAll = `${prefix}idx:all`;
  const kUser = `${prefix}idx:user:${smokePlayerId}`;
  const kIp = `${prefix}idx:ip:127.0.0.1`;
  created.push(kConn, kAll, kUser, kIp);

  const reg = await withTimeout(
    client.eval(TRY_REGISTER, {
      keys: [kConn, kAll, kUser, kIp],
      arguments: [
        connId,
        String(smokePlayerId),
        "127.0.0.1",
        String(now),
        String(exp),
        "60",
        "10",
        "5",
        "5",
        String(now),
      ],
    }),
    "tryRegister",
  );
  if (Number(reg) !== 1) fail("EVAL tryRegister", String(reg));
  ok("EVAL tryRegister (isolated cp05 registry keys)");

  const kConn2 = `${prefix}conn:${connId}-m`;
  created.push(kConn2);
  await withTimeout(
    client
      .multi()
      .hSet(kConn2, {
        player_id: String(smokePlayerId),
        source_ip: "127.0.0.1",
        connected_at: String(now),
      })
      .expire(kConn2, 60)
      .zAdd(kAll, { score: exp, value: `${connId}-m` })
      .expire(kAll, 60)
      .exec(),
    "multi",
  );
  const zc = await withTimeout(client.zCount(kAll, String(now), "+inf"), "zcount");
  if (zc < 1) fail("MULTI/EXEC + ZCOUNT", String(zc));
  const zr = await withTimeout(client.zRangeByScore(kAll, String(now), "+inf"), "zrangebyscore");
  if (!Array.isArray(zr) || zr.length < 1) fail("ZRANGEBYSCORE", String(zr));
  ok("MULTI/EXEC + ZCOUNT + ZRANGEBYSCORE");

  if (process.env.REDIS_SMOKE_PRESENCE_ISOLATED === "1") {
    created.push(presenceOnline, presenceConns, presenceExpiry);
    await withTimeout(
      client.eval(CONNECT_SCRIPT, {
        keys: [presenceConns, presenceOnline, presenceExpiry],
        arguments: [String(smokePlayerId), String(now), String(exp), "60"],
      }),
      "presence-connect",
    );
    ok("presence CONNECT Lua (isolated cp05 keys)");
    await withTimeout(
      client.eval(DISCONNECT_SCRIPT, {
        keys: [presenceConns, presenceOnline, presenceExpiry],
        arguments: [String(smokePlayerId), String(now), String(exp), "60"],
      }),
      "presence-disconnect",
    );
    await withTimeout(
      client.eval(DISCONNECT_SCRIPT, {
        keys: [presenceConns, presenceOnline, presenceExpiry],
        arguments: [String(smokePlayerId), String(now), String(exp), "60"],
      }),
      "presence-disconnect-2",
    );
    ok("presence DISCONNECT Lua (isolated; no HGET; no shared keys)");
  } else {
    console.log(
      "SKIP presence Lua against shared battle-arena:presence:online|conns|expiry (live safety)",
    );
    console.log(
      "LIMIT production ACL only grants those exact keys — isolated presence:* not authorized on Upstash; see REDIS_ACL_CP05.md",
    );
  }

  await expectNoperm(
    () => client.getDel(foreignLaravelKey),
    "GETDEL foreign laravel key denied (key ACL)",
  );
  await expectNoperm(
    () => client.hGet(`${prefix}conn:${connId}`, "player_id"),
    "HGET command denied",
  );
  await expectNoperm(
    () => client.publish("battle-arena:realtime:notifications:v1", "x"),
    "PUBLISH denied",
  );

  console.log(`PASS Node Redis ACL smoke (${runId})`);
} catch (e) {
  console.error(sanitize(e instanceof Error ? e.message : e));
  process.exitCode = 1;
} finally {
  if (handle?.client) {
    for (const key of created) {
      try {
        await withTimeout(handle.client.del(key), `cleanup-del:${key.slice(-24)}`);
      } catch {
        // best-effort
      }
    }
  }
  if (handle) {
    try {
      await withTimeout(handle.destroy(), "destroy");
    } catch {
      // best-effort
    }
  }
}
