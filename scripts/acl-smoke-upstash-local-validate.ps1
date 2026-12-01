# Disposable Compose Redis validation for corrected CP-05 smoke scripts.
# Does NOT touch Upstash. Run with Docker Compose stack healthy.
#
#   powershell -File C:\FREELANCE\games\battle-arena-realtime\scripts\acl-smoke-upstash-local-validate.ps1

$ErrorActionPreference = "Stop"

$RootRt = Resolve-Path (Join-Path $PSScriptRoot "..")
$RootApi = Resolve-Path (Join-Path $RootRt "..\battle-arena-api")
$ContainerRedis = if ($env:REDIS_CONTAINER) { $env:REDIS_CONTAINER } else { "battle-arena-infra-redis-1" }
$ContainerApi = if ($env:API_CONTAINER) { $env:API_CONTAINER } else { "battle-arena-infra-api-1" }
$UserApi = "ba_api_cp05_val"
$UserRt = "ba_rt_cp05_val"
$PassApi = "cp05api" + [guid]::NewGuid().ToString("N").Substring(0, 12)
$PassRt = "cp05rt" + [guid]::NewGuid().ToString("N").Substring(0, 12)
$HandoffHost = Join-Path $env:TEMP ("ba-cp05-local-ticket-" + [guid]::NewGuid().ToString("N") + ".json")
$HandoffContainer = "/tmp/ba-cp05-local-ticket.json"
$ScriptInContainer = "/tmp/acl-smoke-upstash.php"

function Invoke-RedisCli {
  param([Parameter(ValueFromRemainingArguments = $true)][string[]]$CliArgs)
  & docker exec $ContainerRedis redis-cli @CliArgs
}

function Remove-SmokeUsers {
  try { Invoke-RedisCli ACL DELUSER $UserApi | Out-Null } catch {}
  try { Invoke-RedisCli ACL DELUSER $UserRt | Out-Null } catch {}
  if (Test-Path $HandoffHost) { Remove-Item $HandoffHost -Force -ErrorAction SilentlyContinue }
  try { & docker exec $ContainerApi rm -f $HandoffContainer $ScriptInContainer 2>$null | Out-Null } catch {}
}

Remove-SmokeUsers

try {
  Write-Host "== build realtime dist (before ticket SET) =="
  Push-Location $RootRt
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
  Pop-Location

  Write-Host "== create disposable ACL users =="
  $apiAcl = @(
    "ACL", "SETUSER", $UserApi, "on", ">$PassApi", "resetkeys", "resetchannels", "-@all",
    "~battle-arena:laravel:*", "~battle-arena:ws-ticket:*", "~battle-arena:ws-room-grant:*",
    "~battle-arena:presence:online", "~battle-arena:presence:conns", "~battle-arena:presence:expiry",
    "~battle-arena:presence:cp05:*",
    "+ping", "+select", "+get", "+set", "+setex", "+del", "+exists", "+incrby", "+eval",
    "+smembers", "+srem", "+hdel", "+zrangebyscore", "+zrem"
  )
  $null = Invoke-RedisCli @apiAcl

  $rtAcl = @(
    "ACL", "SETUSER", $UserRt, "on", ">$PassRt", "resetkeys", "resetchannels", "-@all",
    "~battle-arena:ws-ticket:*", "~battle-arena:ws-room-grant:*",
    "~battle-arena:presence:online", "~battle-arena:presence:conns", "~battle-arena:presence:expiry",
    "~battle-arena:presence:cp05:*",
    "~battle-arena:ws-registry:*",
    "+ping", "+getdel", "+del", "+expire", "+hset", "+hgetall", "+hdel", "+hincrby",
    "+sadd", "+srem", "+smembers", "+scard",
    "+zadd", "+zrem", "+zcount", "+zrangebyscore", "+zremrangebyscore", "+multi", "+exec", "+eval"
  )
  $null = Invoke-RedisCli @rtAcl

  Write-Host "== local-only destructive denial check =="
  $flush = & docker exec $ContainerRedis redis-cli --user $UserApi --pass $PassApi --no-auth-warning FLUSHDB 2>&1 | Out-String
  if ($flush -notmatch "(?i)noperm") { throw "expected FLUSHDB NOPERM locally" }
  $keys = & docker exec $ContainerRedis redis-cli --user $UserApi --pass $PassApi --no-auth-warning KEYS "*" 2>&1 | Out-String
  if ($keys -notmatch "(?i)noperm") { throw "expected KEYS NOPERM locally" }
  Write-Host "OK  FLUSHDB/KEYS denied for API user (local only)"

  # API Lambda rootfs is read-only for docker cp; stream UTF-8 (no BOM) into /tmp.
  $smokePath = Join-Path $RootApi "scripts\acl-smoke-upstash.php"
  $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($smokePath))
  & docker exec -i $ContainerApi sh -c "echo $b64 | base64 -d > $ScriptInContainer"
  if ($LASTEXITCODE -ne 0) { throw "stream API smoke into container failed" }

  # From inside the API container, Redis hostname is "redis".
  $apiUrl = "redis://${UserApi}:${PassApi}@redis:6379"

  Write-Host "== API Predis smoke (in api container) =="
  & docker exec `
    -e "REDIS_SMOKE_ALLOW_PLAINTEXT=1" `
    -e "REDIS_SMOKE_PRESENCE_ISOLATED=1" `
    -e "REDIS_SMOKE_EXPECT_USER=$UserApi" `
    -e "REDIS_SMOKE_AUTOLOAD=/var/task/vendor/autoload.php" `
    -e "REDIS_API_URL=$apiUrl" `
    -e "REDIS_TICKET_PAYLOAD_FILE=$HandoffContainer" `
    $ContainerApi php $ScriptInContainer
  if ($LASTEXITCODE -ne 0) { throw "API smoke failed" }

  $handoffJson = & docker exec $ContainerApi cat $HandoffContainer
  if (-not $handoffJson) { throw "handoff file missing" }
  [IO.File]::WriteAllText($HandoffHost, ($handoffJson -join "`n").Trim() + "`n")

  $env:REDIS_SMOKE_ALLOW_PLAINTEXT = "1"
  $env:REDIS_SMOKE_PRESENCE_ISOLATED = "1"
  $env:REDIS_SMOKE_EXPECT_USER = $UserRt
  $env:REDIS_REALTIME_URL = "redis://${UserRt}:${PassRt}@127.0.0.1:6379"
  $env:REDIS_TICKET_PAYLOAD_FILE = $HandoffHost

  Write-Host "== realtime Node smoke (immediate handoff) =="
  Push-Location $RootRt
  node scripts/acl-smoke-upstash.mjs
  if ($LASTEXITCODE -ne 0) { throw "realtime smoke failed" }
  Pop-Location

  Write-Host "PASS local disposable validation of corrected CP-05 smokes"
}
finally {
  Remove-SmokeUsers
  Remove-Item Env:REDIS_API_URL, Env:REDIS_REALTIME_URL, Env:REDIS_TICKET_PAYLOAD_FILE, Env:REDIS_SMOKE_ALLOW_PLAINTEXT, Env:REDIS_SMOKE_PRESENCE_ISOLATED, Env:REDIS_SMOKE_EXPECT_USER -ErrorAction SilentlyContinue
}
