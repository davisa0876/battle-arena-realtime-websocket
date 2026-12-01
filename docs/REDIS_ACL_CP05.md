# CP-05 — Production Upstash ACL compatibility smoke

**Status:** **completed** (2026-12-01) within documented Smoke A scope.

Final ACL text: [`REDIS_ACL_CP04.md`](./REDIS_ACL_CP04.md) (realtime) + Audit §4.1 with CP-04 API additions (`~battle-arena:presence:expiry`, `+zrangebyscore`, `+zrem`).

Owner applied both `ACL SETUSER` commands in the Upstash production console (OK). Passwords were not rotated. Parameter Store Redis SecureString parameters already exist.

## Scope

Bounded Smoke **A** (Audit §10-A), safety-corrected:

- TLS, ACL username, HELLO/AUTH (Predis), bounded connect/command timeouts
- Allowed commands + Lua on **temporary** keys only
- Ticket `SET` → `GETDEL` handoff (build realtime **before** ticket `SET`)
- Ticket key must match `battle-arena:ws-ticket:cp05-` + 16 lowercase hex chars before `GETDEL`
- Key-pattern denial via an otherwise **permitted** command (`GET` / `GETDEL`)
- Command-level denials that are non-destructive (`GETDEL`/`HGET`/`PUBLISH` as applicable)

**Never** on live Upstash: `FLUSHDB`, `FLUSHALL`, `KEYS *`, shared presence mutation, ACL changes, Parameter Store reads by scripts, CP-06.

Destructive denial (`FLUSHDB`/`KEYS`) is validated **only** on disposable local Redis (`scripts/acl-smoke-upstash-local-validate.ps1`).

## Scripts

| Side | Path | Client |
|---|---|---|
| API | `battle-arena-api/scripts/acl-smoke-upstash.php` | Predis 3 |
| Realtime | `battle-arena-realtime/scripts/acl-smoke-upstash.mjs` | `createRedisHandle` (requires `npm run build`) |
| Local validate | `scripts/acl-smoke-upstash-local-validate.ps1` | disposable Compose Redis; Predis in API container |
| Live runner | `scripts/acl-smoke-upstash-live.ps1` | Predis in API container (PHP 8.4); Node on host; SecureString `rediss://` |

Temporary key namespaces: `battle-arena:laravel:cp05:{runId}:*`, `battle-arena:ws-ticket:cp05-{runId}`, `battle-arena:ws-registry:cp05-{runId}:*`. Run id and player id are random per execution.

### Docker-based PHP runner

Host Windows PHP 8.3 cannot satisfy Composer `php >= 8.4.1`. Live and local runners execute Predis inside the **existing** API Compose container (PHP 8.4.28). They do not install host PHP, disable platform checks, or create a second Compose stack. Prereqs (container PHP version, Composer autoload/platform, connectivity, realtime build) run **before** credential prompts. Redis URL is streamed into a container file via Process stdin (`REDIS_API_URL_FILE`), never on `docker exec` argv. Under `powershell -File`, `Console.InputEncoding` is forced to UTF-8 **without BOM** while piping so PHP `declare(strict_types=1)` is not broken.

## Coverage limitations (presence)

Production realtime/API ACLs grant **exact** keys `battle-arena:presence:online|conns|expiry`, not a wildcard. Live smoke therefore:

- **Does not** read, write, `EXPIRE`, or alter fields on those shared keys
- **Does not** run presence CONNECT/DISCONNECT Lua against production
- Documents this gap: presence Lua shape is proven on disposable Redis under an **extra** local-only pattern `~battle-arena:presence:cp05:*` (`REDIS_SMOKE_PRESENCE_ISOLATED=1`)

Extending production ACL with a smoke wildcard is out of scope for CP-05.

## Results (2026-12-01)

| Check | Result |
|---|---|
| Local disposable validation (Compose Redis; container Predis + host Node) | **PASS** |
| Live Predis (API container PHP 8.4.28) | **PASS** |
| Live Node (`createRedisHandle` on host) | **PASS** |
| TLS + named ACL auth (both clients) | **PASS** |
| HELLO/AUTH compatibility | **PASS** |
| Allowed commands + tested Lua | **PASS** |
| Forbidden command + key-pattern enforcement | **PASS** |
| MULTI/EXEC | **PASS** |
| Laravel SET → Node GETDEL ticket handoff | **PASS** |
| Second ticket redemption → nil | **PASS** |
| Overall live Upstash ACL smoke | **PASS** |

Shared production presence keys: **intentionally not exercised** (see coverage limitations). Presence Lua: **PASS** on disposable local Redis only.

## Live Upstash (owner re-run)

```powershell
powershell -File C:\FREELANCE\games\battle-arena-realtime\scripts\acl-smoke-upstash-live.ps1
```

Local-only overrides cleared. SecureString prompts for **complete** `rediss://` URLs. `try/finally` scrubs env, handoff, and container temp files.

## Local disposable validation

```powershell
powershell -File C:\FREELANCE\games\battle-arena-realtime\scripts\acl-smoke-upstash-local-validate.ps1
```

## Safety

- Live scripts refuse non-`rediss://` unless `REDIS_SMOKE_ALLOW_PLAINTEXT=1` (local only)
- Expected ACL usernames enforced (`battle_arena_api` / `battle_arena_realtime`)
- Errors sanitized (no raw URLs/tokens in output)
- No FLUSH*/KEYS in live scripts
