#!/usr/bin/env node
/**
 * CP-05 Upstash ACL smoke — Node Redis (application client) side.
 *
 * Prefer `npm run build` then this script so createRedisHandle is used.
 * Falls back to the `redis` package directly if dist/ is missing.
 * Does NOT read Parameter Store, write secrets, or run FLUSHDB/FLUSHALL.
 *
 * Owner supplies (PowerShell, session-only):
 *   $env:REDIS_REALTIME_URL = 'rediss://battle_arena_realtime:<token>@<host>:<port>'
 *   $env:REDIS_TICKET_KEY   = 'battle-arena:ws-ticket:cp05-…'   # from API smoke
 *   node scripts/acl-smoke-upstash.mjs
 *
 * Optional: REDIS_SMOKE_ID, REDIS_TICKET_PAYLOAD_FILE (JSON from API smoke).
 *
 * Exit 0 on pass. Never prints tokens or full URLs.
 */

import { createClient } from "redis";
import { readFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

function redactUrl(url) {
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
  throw new Error(`FAIL: ${label}${detail ? ` — ${detail}` : ""}`);
}

async function expectNoperm(fn, label) {
  try {
    await fn();
    fail(label, "expected NOPERM");
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("FAIL:")) throw e;
    const msg = String(e?.message ?? e).toLowerCase();
    if (msg.includes("noperm") || msg.includes("noper") || msg.includes("permission")) {
      ok(`${label} (denied)`);
      return;
    }
    fail(label, `unexpected error: ${e?.message ?? e}`);
  }
}

const url = process.env.REDIS_REALTIME_URL ?? "";
if (!url) {
  console.error(
    "REDIS_REALTIME_URL is required (rediss://battle_arena_realtime:…@host:port). Do not commit it.",
  );
  process.exit(2);
}
if (!url.startsWith("rediss://")) {
  console.error("REDIS_REALTIME_URL must use rediss:// (TLS).");
  process.exit(2);
}

let ticketKey = process.env.REDIS_TICKET_KEY ?? "";
const handoff = process.env.REDIS_TICKET_PAYLOAD_FILE ?? "";
if (!ticketKey && handoff && existsSync(handoff)) {
  const parsed = JSON.parse(readFileSync(handoff, "utf8"));
  ticketKey = parsed.key;
}

const runId = process.env.REDIS_SMOKE_ID ?? randomBytes(6).toString("hex");
const smokePlayerId = 900001;
const prefix = `battle-arena:ws-registry:cp05-${runId}:`;
const connId = `c-${runId}`;
const online = "battle-arena:presence:online";
const conns = "battle-arena:presence:conns";
const expiry = "battle-arena:presence:expiry";

console.log(`CP-05 Node Redis smoke run_id=${runId} target=${redactUrl(url)}`);

const root = dirname(fileURLToPath(import.meta.url));
const distClient = join(root, "../dist/redis/client.js");

async function openClient() {
  if (existsSync(distClient)) {
    const mod = await import(pathToFileURL(distClient).href);
    const handle = mod.createRedisHandle({
      url,
      requireTls: true,
      connectTimeoutMs: 5_000,
      maxReconnectAttempts: 0,
      disableOfflineQueue: true,
    });
    await handle.connect();
    ok("using application createRedisHandle");
    return {
      client: handle.client,
      async close() {
        await handle.destroy();
      },
    };
  }
  console.log("WARN dist/ missing — using redis createClient (run npm run build for app client)");
  const client = createClient({
    url,
    socket: { connectTimeout: 5_000 },
    disableOfflineQueue: true,
  });
  await client.connect();
  return {
    client,
    async close() {
      try {
        await client.quit();
      } catch {
        await client.disconnect();
      }
    },
  };
}

const { client, close } = await openClient();
const created = [];

async function cleanupPresenceField() {
  try {
    await client.hDel(conns, String(smokePlayerId));
    await client.sRem(online, String(smokePlayerId));
    await client.zRem(expiry, String(smokePlayerId));
  } catch {
    // ignore
  }
}

try {
  const pong = await client.ping();
  if (pong !== "PONG") fail("TLS + AUTH + PING", String(pong));
  ok("TLS + username AUTH + PING");

  if (!ticketKey) {
    fail("ticket handoff", "set REDIS_TICKET_KEY or REDIS_TICKET_PAYLOAD_FILE from API smoke");
  }

  const first = await client.getDel(ticketKey);
  if (first == null) fail("GETDEL ticket first redeem", "nil");
  ok("GETDEL ticket (Laravel Predis → realtime)");
  const second = await client.getDel(ticketKey);
  if (second != null) fail("GETDEL ticket second redeem", "expected nil");
  ok("GETDEL ticket second redeem → nil");

  const now = Date.now();
  const exp = now + 60_000;
  const kConn = `${prefix}conn:${connId}`;
  const kAll = `${prefix}idx:all`;
  const kUser = `${prefix}idx:user:${smokePlayerId}`;
  const kIp = `${prefix}idx:ip:127.0.0.1`;
  created.push(kConn, kAll, kUser, kIp);

  const reg = await client.eval(TRY_REGISTER, {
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
  });
  if (Number(reg) !== 1) fail("EVAL tryRegister", String(reg));
  ok("EVAL tryRegister (isolated cp05 keys)");

  const kConn2 = `${prefix}conn:${connId}-m`;
  created.push(kConn2);
  await client
    .multi()
    .hSet(kConn2, { player_id: String(smokePlayerId), source_ip: "127.0.0.1", connected_at: String(now) })
    .expire(kConn2, 60)
    .zAdd(kAll, { score: exp, value: `${connId}-m` })
    .expire(kAll, 60)
    .exec();
  const zc = await client.zCount(kAll, String(now), "+inf");
  if (zc < 1) fail("MULTI/EXEC + ZCOUNT", String(zc));
  const zr = await client.zRangeByScore(kAll, String(now), "+inf");
  if (!Array.isArray(zr) || zr.length < 1) fail("ZRANGEBYSCORE", String(zr));
  ok("MULTI/EXEC + ZCOUNT + ZRANGEBYSCORE");

  await client.eval(CONNECT_SCRIPT, {
    keys: [conns, online, expiry],
    arguments: [String(smokePlayerId), String(now), String(exp), "60"],
  });
  ok("presence CONNECT Lua (field 900001 only)");
  await client.eval(DISCONNECT_SCRIPT, {
    keys: [conns, online, expiry],
    arguments: [String(smokePlayerId), String(now), String(exp), "60"],
  });
  await client.eval(DISCONNECT_SCRIPT, {
    keys: [conns, online, expiry],
    arguments: [String(smokePlayerId), String(now), String(exp), "60"],
  });
  await cleanupPresenceField();
  ok("presence DISCONNECT Lua + field cleanup (no HGET)");

  await expectNoperm(() => client.sendCommand(["FLUSHDB"]), "FLUSHDB denied");
  await expectNoperm(() => client.sendCommand(["KEYS", "*"]), "KEYS denied");
  await expectNoperm(
    () => client.get(`battle-arena:laravel:cp05-${runId}:x`),
    "foreign laravel key denied",
  );
  await expectNoperm(() => client.hGet(conns, String(smokePlayerId)), "HGET denied");
  await expectNoperm(
    () => client.publish("battle-arena:realtime:notifications:v1", "x"),
    "PUBLISH denied",
  );

  console.log(`PASS Node Redis Upstash ACL smoke (${runId})`);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  for (const key of created) {
    try {
      await client.del(key);
    } catch {
      // best-effort
    }
  }
  await cleanupPresenceField();
  await close();
}
