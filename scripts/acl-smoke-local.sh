#!/bin/sh
# Disposable local Redis ACL smoke (CP-04 corrective). Does not touch Upstash.
# docker cp scripts/acl-smoke-local.sh <redis-container>:/tmp/acl-smoke.sh
# docker compose exec -T redis sh /tmp/acl-smoke.sh

set -eu
HOST="${REDIS_HOST:-127.0.0.1}"
PORT="${REDIS_PORT:-6379}"
USER="ba_rt_acl_smoke_$$"
PASS="smokepass$$"

cli() { redis-cli -h "$HOST" -p "$PORT" "$@"; }
ru() { redis-cli -h "$HOST" -p "$PORT" --user "$USER" --pass "$PASS" --no-auth-warning "$@"; }

cleanup() { cli ACL DELUSER "$USER" >/dev/null 2>&1 || true; }
trap cleanup EXIT

cli PING | grep -q PONG
cli ACL DELUSER "$USER" >/dev/null 2>&1 || true
cli ACL SETUSER "$USER" on resetkeys resetchannels -@all \
  '~battle-arena:ws-ticket:*' '~battle-arena:ws-room-grant:*' \
  '~battle-arena:presence:online' '~battle-arena:presence:conns' '~battle-arena:presence:expiry' \
  '~battle-arena:ws-registry:*' \
  +ping +getdel +del +expire +hset +hgetall +hdel +hincrby +sadd +srem +smembers +scard \
  +zadd +zrem +zcount +zrangebyscore +zremrangebyscore +multi +exec +eval \
  ">${PASS}"

ru PING | grep -q PONG

NOW=$(date +%s)000
EXP=$((NOW + 60000))
ONLINE=battle-arena:presence:online
CONNS=battle-arena:presence:conns
EXPIRY=battle-arena:presence:expiry

CONNECT='local stale = redis.call("ZRANGEBYSCORE", KEYS[3], "-inf", ARGV[2])
for _, id in ipairs(stale) do
  redis.call("HDEL", KEYS[1], id)
  redis.call("SREM", KEYS[2], id)
  redis.call("ZREM", KEYS[3], id)
end
local count = redis.call("HINCRBY", KEYS[1], ARGV[1], 1)
if count == 1 then
  redis.call("SADD", KEYS[2], ARGV[1])
end
redis.call("ZADD", KEYS[3], ARGV[3], ARGV[1])
redis.call("EXPIRE", KEYS[1], ARGV[4])
redis.call("EXPIRE", KEYS[2], ARGV[4])
redis.call("EXPIRE", KEYS[3], ARGV[4])
return count'

DISCONNECT='local stale = redis.call("ZRANGEBYSCORE", KEYS[3], "-inf", ARGV[2])
for _, id in ipairs(stale) do
  redis.call("HDEL", KEYS[1], id)
  redis.call("SREM", KEYS[2], id)
  redis.call("ZREM", KEYS[3], id)
end
local count = redis.call("HINCRBY", KEYS[1], ARGV[1], -1)
if count <= 0 then
  redis.call("HDEL", KEYS[1], ARGV[1])
  redis.call("SREM", KEYS[2], ARGV[1])
  redis.call("ZREM", KEYS[3], ARGV[1])
  return 0
end
redis.call("ZADD", KEYS[3], ARGV[3], ARGV[1])
redis.call("EXPIRE", KEYS[1], ARGV[4])
redis.call("EXPIRE", KEYS[2], ARGV[4])
redis.call("EXPIRE", KEYS[3], ARGV[4])
return count'

TRY_REGISTER='local now = ARGV[10]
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
return 1'

ru EVAL "$CONNECT" 3 "$CONNS" "$ONLINE" "$EXPIRY" 7 "$NOW" "$EXP" 60 >/dev/null
ru SMEMBERS "$ONLINE" | grep -q 7
ru EVAL "$DISCONNECT" 3 "$CONNS" "$ONLINE" "$EXPIRY" 7 "$NOW" "$EXP" 60 >/dev/null
ru EVAL "$DISCONNECT" 3 "$CONNS" "$ONLINE" "$EXPIRY" 7 "$NOW" "$EXP" 60 >/dev/null

PREFIX=battle-arena:ws-registry:
REG=$(ru EVAL "$TRY_REGISTER" 4 \
  "${PREFIX}conn:c1" "${PREFIX}idx:all" "${PREFIX}idx:user:7" "${PREFIX}idx:ip:127.0.0.1" \
  c1 7 127.0.0.1 "$NOW" "$EXP" 60 10 5 5 "$NOW")
test "$REG" = "1"

cli SET battle-arena:ws-ticket:smoke '{"user_id":1}' EX 30 >/dev/null
TICKET=$(ru GETDEL battle-arena:ws-ticket:smoke)
test -n "$TICKET"

set +e
HGET_OUT=$(ru HGET "$CONNS" 7 2>&1)
HGET_RC=$?
set -e
echo "$HGET_OUT" | grep -qi NOPERM || test "$HGET_RC" -ne 0

echo "ACL smoke OK: presence Lua, tryRegister, GETDEL; HGET denied"
