# CP-05 — Production Upstash ACL compatibility smoke

Final ACL text: [`REDIS_ACL_CP04.md`](./REDIS_ACL_CP04.md) (realtime) + Audit §4.1 with CP-04 API additions (`~battle-arena:presence:expiry`, `+zrangebyscore`, `+zrem`).

Owner applied both `ACL SETUSER` commands in the Upstash production console (OK). Passwords were not rotated. Parameter Store Redis SecureString parameters already exist.

## Scope

Bounded Smoke **A** only (Audit §10-A): TLS, username auth, HELLO (Predis), allowed commands, Lua, negatives, ticket SET→GETDEL. No FLUSH*, no ACL changes, no AWS/Parameter Store reads by the scripts, no CP-06.

## Scripts

| Side | Path | Client |
|---|---|---|
| API | `battle-arena-api/scripts/acl-smoke-upstash.php` | Predis 3 (same as Laravel) |
| Realtime | `battle-arena-realtime/scripts/acl-smoke-upstash.mjs` | `redis` / `createRedisHandle` |

Unique keys: `battle-arena:laravel:cp05:{runId}:*`, `battle-arena:ws-ticket:cp05-*`, `battle-arena:ws-registry:cp05-{runId}:*`. Presence Lua uses shared keys but **only field `900001`**, then deletes that field.

Approximate budget: well under ~100 charged commands per full run.

## Owner action before live execution

1. Confirm CP-04 merge posture (see checkpoint): corrective realtime work may still be uncommitted/unmerged; smoke scripts do not require a deploy.
2. Export **session-only** URLs (do not paste into chat, git, or docs):

```powershell
# From password manager / Parameter Store console — owner pastes locally:
$env:REDIS_API_URL = 'rediss://battle_arena_api:<token>@<host>:<port>'
$env:REDIS_REALTIME_URL = 'rediss://battle_arena_realtime:<token>@<host>:<port>'
$env:REDIS_SMOKE_ID = 'manual1'
$handoff = Join-Path $env:TEMP "ba-cp05-ticket.json"
$env:REDIS_TICKET_PAYLOAD_FILE = $handoff
```

3. API Predis smoke (from `battle-arena-api`, `vendor/` present):

```powershell
php scripts/acl-smoke-upstash.php
```

4. Build realtime dist (recommended), then Node smoke within 60s (ticket TTL):

```powershell
cd ..\battle-arena-realtime
npm run build
$env:REDIS_TICKET_PAYLOAD_FILE = $handoff
node scripts/acl-smoke-upstash.mjs
```

5. Unset env vars and delete the handoff file when done:

```powershell
Remove-Item Env:REDIS_API_URL, Env:REDIS_REALTIME_URL, Env:REDIS_TICKET_PAYLOAD_FILE, Env:REDIS_TICKET_KEY, Env:REDIS_SMOKE_ID -ErrorAction SilentlyContinue
Remove-Item $handoff -ErrorAction SilentlyContinue
```

6. Report pass/fail to the agent session so the checkpoint can be updated. **CP-05 stays incomplete until both scripts PASS.**

## Safety

- Never `FLUSHDB` / `FLUSHALL` / `KEYS` as a cleanup strategy.
- Do not modify ACLs, production data beyond the temporary keys/fields above, AWS resources, or billing plans.
- Scripts refuse non-`rediss://` URLs and never print tokens.
