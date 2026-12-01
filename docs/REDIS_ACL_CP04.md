# Realtime Redis ACL inventory (CP-04 corrective)

Validated against a **disposable local Redis 7.4** ACL user (`scripts/acl-smoke-local.sh` via Compose Redis). Does **not** modify Upstash.

## Proposed `battle_arena_realtime` (replaces Audit §4.2)

```text
ACL SETUSER battle_arena_realtime on resetkeys resetchannels -@all ~battle-arena:ws-ticket:* ~battle-arena:ws-room-grant:* ~battle-arena:presence:online ~battle-arena:presence:conns ~battle-arena:presence:expiry ~battle-arena:ws-registry:* +ping +getdel +del +expire +hset +hgetall +hdel +hincrby +sadd +srem +smembers +scard +zadd +zrem +zcount +zrangebyscore +zremrangebyscore +multi +exec +eval
```

(Keep the existing token with `resetkeys …`; do not rotate passwords here.)

### Changes vs Audit §4.2

| Item | Change |
|---|---|
| `+eval` | Required for atomic `tryRegister` and presence Lua |
| `~battle-arena:presence:expiry` | Presence expiry ZSET |
| `+hget` | **Not required** — disconnect Lua uses `HINCRBY` only |

## Commands inside Lua (must be granted; Redis ACL checks them)

**Presence CONNECT:** `ZRANGEBYSCORE`, `HDEL`, `SREM`, `ZREM`, `HINCRBY`, `SADD`, `ZADD`, `EXPIRE`  
**Presence DISCONNECT:** `ZRANGEBYSCORE`, `HDEL`, `SREM`, `ZREM`, `HINCRBY`, `ZADD`, `EXPIRE`  
**Registry tryRegister:** `ZCOUNT`, `HSET`, `EXPIRE`, `ZADD`, `ZREMRANGEBYSCORE`

## API ACL addition for CP-05 (presence list)

Laravel now lists online trainers with `ZRANGEBYSCORE` on `battle-arena:presence:expiry` (live scores only) and clears with `ZREM` on logout.

Add to Audit §4.1 `battle_arena_api`:

- Key: `~battle-arena:presence:expiry` (or `~battle-arena:presence:*`)
- Commands: `+zrangebyscore` `+zrem`
