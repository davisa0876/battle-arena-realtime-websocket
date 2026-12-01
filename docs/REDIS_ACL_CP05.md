# CP-05 — Production Upstash ACL compatibility smoke

Final ACL text: [`REDIS_ACL_CP04.md`](./REDIS_ACL_CP04.md) (realtime) + Audit §4.1 with CP-04 API additions (`~battle-arena:presence:expiry`, `+zrangebyscore`, `+zrem`).

Owner applied both `ACL SETUSER` commands in the Upstash production console (OK). Passwords were not rotated. Parameter Store Redis SecureString parameters already exist.

## Scope

Bounded Smoke **A** (Audit §10-A), safety-corrected:

- TLS, ACL username, HELLO/AUTH (Predis), bounded connect/command timeouts
- Allowed commands + Lua on **temporary** keys only
- Ticket `SET` → `GETDEL` handoff (build realtime **before** ticket `SET`)
- Key-pattern denial via an otherwise **permitted** command (`GET` / `GETDEL`)
- Command-level denials that are non-destructive (`GETDEL`/`HGET`/`PUBLISH` as applicable)

**Never** on live Upstash: `FLUSHDB`, `FLUSHALL`, `KEYS *`, shared presence mutation, ACL changes, Parameter Store reads by scripts, CP-06.

Destructive denial (`FLUSHDB`/`KEYS`) is validated **only** on disposable local Redis (`scripts/acl-smoke-upstash-local-validate.ps1`).

## Scripts

| Side | Path | Client |
|---|---|---|
| API | `battle-arena-api/scripts/acl-smoke-upstash.php` | Predis 3 |
| Realtime | `battle-arena-realtime/scripts/acl-smoke-upstash.mjs` | `createRedisHandle` (requires `npm run build`) |
| Local validate | `scripts/acl-smoke-upstash-local-validate.ps1` | disposable Compose Redis |

Temporary key namespaces: `battle-arena:laravel:cp05:{runId}:*`, `battle-arena:ws-ticket:cp05-{runId}`, `battle-arena:ws-registry:cp05-{runId}:*`. Run id and player id are random per execution.

## Coverage limitations (presence)

Production realtime/API ACLs grant **exact** keys `battle-arena:presence:online|conns|expiry`, not a wildcard. Live smoke therefore:

- **Does not** read, write, `EXPIRE`, or alter fields on those shared keys
- **Does not** run presence CONNECT/DISCONNECT Lua against production
- Documents this gap: presence Lua shape is proven on disposable Redis under an **extra** local-only pattern `~battle-arena:presence:cp05:*` (`REDIS_SMOKE_PRESENCE_ISOLATED=1`)

Extending production ACL with a smoke wildcard is out of scope for CP-05.

## Secure PowerShell runbook (live Upstash)

Do **not** paste tokens into chat, git, docs, or plain `$env:... = 'rediss://…:token@…'` lines that land in history. Prefer SecureString prompts; clear env when finished.

```powershell
# 0) Paths
$apiRoot = 'C:\FREELANCE\games\battle-arena-api'
$rtRoot  = 'C:\FREELANCE\games\battle-arena-realtime'
$handoff = Join-Path $env:TEMP ('ba-cp05-ticket-' + [guid]::NewGuid().ToString('N') + '.json')

# 1) Build realtime FIRST (ticket TTL is 30s — do not build after SET)
Set-Location $rtRoot
npm run build
if ($LASTEXITCODE -ne 0) { throw 'build failed' }

# 2) Masked credential input (not echoed)
$hostName = Read-Host 'Upstash host (no scheme)'
$port     = Read-Host 'Port'
$apiSecure = Read-Host 'API ACL token (battle_arena_api)' -AsSecureString
$rtSecure  = Read-Host 'Realtime ACL token (battle_arena_realtime)' -AsSecureString

function ConvertFrom-SecurePlain([Security.SecureString]$s) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

$apiTok = ConvertFrom-SecurePlain $apiSecure
$rtTok  = ConvertFrom-SecurePlain $rtSecure
$apiSecure = $null
$rtSecure = $null

# URLs live only in process env — do not Write-Host them
$env:REDIS_API_URL = "rediss://battle_arena_api:${apiTok}@${hostName}:${port}"
$env:REDIS_REALTIME_URL = "rediss://battle_arena_realtime:${rtTok}@${hostName}:${port}"
$apiTok = $null
$rtTok = $null
$env:REDIS_TICKET_PAYLOAD_FILE = $handoff

# 3) API smoke (creates ticket last)
Set-Location $apiRoot
php scripts/acl-smoke-upstash.php
if ($LASTEXITCODE -ne 0) { throw 'API smoke failed' }

# 4) Realtime smoke immediately (within ticket TTL)
Set-Location $rtRoot
node scripts/acl-smoke-upstash.mjs
if ($LASTEXITCODE -ne 0) { throw 'realtime smoke failed' }

# 5) Scrub
Remove-Item Env:REDIS_API_URL, Env:REDIS_REALTIME_URL, Env:REDIS_TICKET_PAYLOAD_FILE, Env:REDIS_TICKET_KEY -ErrorAction SilentlyContinue
Remove-Item $handoff -ErrorAction SilentlyContinue
Write-Host 'Done — report PASS/FAIL to the agent. Do not paste URLs or tokens.'
```

## Local disposable validation (required before live)

Requires Compose Redis + API containers healthy. Runs Predis inside the API container (PHP 8.4), Node smoke on the host against `127.0.0.1:6379`, and local-only `FLUSHDB`/`KEYS` denial checks.

```powershell
powershell -File C:\FREELANCE\games\battle-arena-realtime\scripts\acl-smoke-upstash-local-validate.ps1
```

## Safety

- Live scripts refuse non-`rediss://` unless `REDIS_SMOKE_ALLOW_PLAINTEXT=1` (local only)
- Expected ACL usernames enforced (`battle_arena_api` / `battle_arena_realtime`)
- Errors sanitized (no raw URLs/tokens in output)
- No FLUSH*/KEYS in live scripts
- CP-05 stays incomplete until live PASS
