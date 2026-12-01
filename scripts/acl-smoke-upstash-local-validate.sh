#!/bin/sh
# Disposable Compose Redis validation for corrected CP-05 Upstash smoke scripts.
# Does NOT touch Upstash. Creates temporary ACL users, runs API then realtime smoke, deletes users.
#
# From battle-arena-infra (Redis running):
#   sh ../battle-arena-realtime/scripts/acl-smoke-upstash-local-validate.sh
#
# Or from battle-arena-realtime with REDIS_CONTAINER set.

set -eu

ROOT_RT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
ROOT_API="$(CDPATH= cd -- "$ROOT_RT/../battle-arena-api" && pwd)"
CONTAINER="${REDIS_CONTAINER:-battle-arena-infra-redis-1}"
PASS_API="cp05api$(date +%s)"
PASS_RT="cp05rt$(date +%s)"
USER_API="ba_api_cp05_val"
USER_RT="ba_rt_cp05_val"
HANDOFF="${TMPDIR:-/tmp}/ba-cp05-local-ticket-$$.json"

cli() { docker exec "$CONTAINER" redis-cli "$@"; }

cleanup() {
  cli ACL DELUSER "$USER_API" >/dev/null 2>&1 || true
  cli ACL DELUSER "$USER_RT" >/dev/null 2>&1 || true
  rm -f "$HANDOFF"
}
trap cleanup EXIT

echo "== build realtime dist (before ticket SET) =="
(cd "$ROOT_RT" && npm run build)

echo "== create disposable ACL users (prod-equivalent + presence:cp05:*) =="
cli ACL DELUSER "$USER_API" >/dev/null 2>&1 || true
cli ACL DELUSER "$USER_RT" >/dev/null 2>&1 || true

# API: Audit §4.1 + CP-04 presence + isolated smoke presence pattern for local-only probes.
cli ACL SETUSER "$USER_API" on ">${PASS_API}" resetkeys resetchannels -@all \
  '~battle-arena:laravel:*' '~battle-arena:ws-ticket:*' '~battle-arena:ws-room-grant:*' \
  '~battle-arena:presence:online' '~battle-arena:presence:conns' '~battle-arena:presence:expiry' \
  '~battle-arena:presence:cp05:*' \
  +ping +select +get +set +setex +del +exists +incrby +eval +smembers +srem +hdel +zrangebyscore +zrem

# Realtime: REDIS_ACL_CP04.md + isolated smoke presence pattern.
cli ACL SETUSER "$USER_RT" on ">${PASS_RT}" resetkeys resetchannels -@all \
  '~battle-arena:ws-ticket:*' '~battle-arena:ws-room-grant:*' \
  '~battle-arena:presence:online' '~battle-arena:presence:conns' '~battle-arena:presence:expiry' \
  '~battle-arena:presence:cp05:*' \
  '~battle-arena:ws-registry:*' \
  +ping +getdel +del +expire +hset +hgetall +hdel +hincrby +sadd +srem +smembers +scard \
  +zadd +zrem +zcount +zrangebyscore +zremrangebyscore +multi +exec +eval

# Destructive denial belongs ONLY on disposable Redis (not in live scripts).
echo "== local-only destructive denial check =="
set +e
OUT=$(cli --user "$USER_API" --pass "$PASS_API" --no-auth-warning FLUSHDB 2>&1)
RC=$?
set -e
echo "$OUT" | grep -qi NOPERM || test "$RC" -ne 0
set +e
OUT=$(cli --user "$USER_API" --pass "$PASS_API" --no-auth-warning KEYS '*' 2>&1)
RC=$?
set -e
echo "$OUT" | grep -qi NOPERM || test "$RC" -ne 0
echo "OK  FLUSHDB/KEYS denied for API user (local only)"

API_URL="redis://${USER_API}:${PASS_API}@127.0.0.1:6379"
RT_URL="redis://${USER_RT}:${PASS_RT}@127.0.0.1:6379"

echo "== API Predis smoke =="
export REDIS_SMOKE_ALLOW_PLAINTEXT=1
export REDIS_SMOKE_PRESENCE_ISOLATED=1
export REDIS_SMOKE_EXPECT_USER="$USER_API"
export REDIS_API_URL="$API_URL"
export REDIS_TICKET_PAYLOAD_FILE="$HANDOFF"
(cd "$ROOT_API" && php scripts/acl-smoke-upstash.php)

echo "== realtime Node smoke (immediate handoff) =="
export REDIS_SMOKE_EXPECT_USER="$USER_RT"
export REDIS_REALTIME_URL="$RT_URL"
export REDIS_TICKET_PAYLOAD_FILE="$HANDOFF"
(cd "$ROOT_RT" && node scripts/acl-smoke-upstash.mjs)

echo "PASS local disposable validation of corrected CP-05 smokes"
