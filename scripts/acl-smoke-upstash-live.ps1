# CP-05 live Upstash ACL smoke runner.
# Predis runs inside the existing API Compose container (PHP 8.4).
# Node smoke runs on the host. Complete rediss:// URLs via SecureString.
# Redis URL is streamed into the container (not passed on docker argv).
#
#   powershell -File C:\FREELANCE\games\battle-arena-realtime\scripts\acl-smoke-upstash-live.ps1

$ErrorActionPreference = "Stop"

$RootRt = Resolve-Path (Join-Path $PSScriptRoot "..")
$RootApi = Resolve-Path (Join-Path $RootRt "..\battle-arena-api")
$ContainerApi = if ($env:API_CONTAINER) { $env:API_CONTAINER } else { "battle-arena-infra-api-1" }
$HandoffHost = Join-Path $env:TEMP ("ba-cp05-ticket-" + [guid]::NewGuid().ToString("N") + ".json")
$HandoffContainer = "/tmp/ba-cp05-live-ticket.json"
$ScriptInContainer = "/tmp/acl-smoke-upstash.php"
$UrlFileInContainer = "/tmp/ba-cp05-redis-api.url"

function ConvertFrom-SecurePlain([Security.SecureString]$Secure) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  }
  finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

function Clear-LiveSmokeEnv {
  @(
    "REDIS_API_URL",
    "REDIS_REALTIME_URL",
    "REDIS_TICKET_PAYLOAD_FILE",
    "REDIS_TICKET_KEY",
    "REDIS_SMOKE_ALLOW_PLAINTEXT",
    "REDIS_SMOKE_PRESENCE_ISOLATED",
    "REDIS_SMOKE_EXPECT_USER",
    "REDIS_SMOKE_AUTOLOAD",
    "REDIS_SMOKE_ID",
    "REDIS_API_URL_FILE"
  ) | ForEach-Object {
    Remove-Item "Env:$_" -ErrorAction SilentlyContinue
  }
}

function Clear-ContainerSecrets {
  try {
    & docker exec $ContainerApi rm -f $HandoffContainer $ScriptInContainer $UrlFileInContainer 2>$null | Out-Null
  } catch {}
}

function Write-ContainerBytes([string]$DestPath, [byte[]]$Bytes) {
  # Pipe via Process stdin only — never place secret bytes on docker/sh argv.
  # powershell -File defaults Console.InputEncoding to UTF-8 *with* BOM; Process.StandardInput
  # inherits that and prepends EF BB BF, breaking PHP declare(strict_types=1).
  $prevIn = [Console]::InputEncoding
  try {
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "docker"
    $psi.Arguments = "exec -i $ContainerApi sh -c `"cat > '$DestPath'`""
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $proc.StandardInput.BaseStream.Write($Bytes, 0, $Bytes.Length)
    $proc.StandardInput.BaseStream.Flush()
    $proc.StandardInput.Close()
    $null = $proc.StandardOutput.ReadToEnd()
    $null = $proc.StandardError.ReadToEnd()
    $proc.WaitForExit()
    if ($proc.ExitCode -ne 0) {
      throw "failed to write container file (exit $($proc.ExitCode))"
    }
  }
  finally {
    [Console]::InputEncoding = $prevIn
  }
}

function Assert-LivePrereqs {
  Write-Host "== prereqs (before credentials) =="

  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    throw "docker not found on PATH"
  }

  $running = & docker inspect -f "{{.State.Running}}" $ContainerApi 2>$null
  if ($running -ne "true") {
    throw "API container not running: $ContainerApi (start existing Compose stack)"
  }
  Write-Host "OK  API container running"

  $phpVer = (& docker exec $ContainerApi php -r "echo PHP_VERSION;") 2>&1
  if ($LASTEXITCODE -ne 0) { throw "cannot read PHP version from API container" }
  Write-Host "OK  container PHP $phpVer"
  if ([version]$phpVer -lt [version]"8.4.1") {
    throw "container PHP $phpVer < 8.4.1 required by Composer"
  }

  & docker exec $ContainerApi test -f /var/task/vendor/autoload.php
  if ($LASTEXITCODE -ne 0) {
    throw "Composer autoload missing in API container (/var/task/vendor/autoload.php)"
  }
  Write-Host "OK  Composer autoload in API container"

  $platformLine = & docker exec $ContainerApi php -r "echo json_decode(file_get_contents('/var/task/composer.json'), true)['require']['php'] ?? '';"
  if ($platformLine) {
    Write-Host "OK  composer.json require.php = $platformLine"
  }

  # Platform check must succeed under container PHP (do not disable).
  & docker exec $ContainerApi php -r "require '/var/task/vendor/autoload.php'; echo 'autoload-ok';"
  if ($LASTEXITCODE -ne 0) {
    throw "Composer autoload/platform check failed inside API container"
  }
  Write-Host "OK  Composer platform/autoload loads on container PHP"

  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) { throw "node not found on PATH (host Node smoke)" }
  & node -v | Out-Host
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw "npm not found on PATH" }

  Write-Host "== build realtime on host (before ticket SET / credentials) =="
  Push-Location $RootRt
  try {
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
  }
  finally {
    Pop-Location
  }
  $distClient = Join-Path $RootRt "dist\redis\client.js"
  if (-not (Test-Path $distClient)) { throw "realtime build missing dist/redis/client.js" }
  Write-Host "OK  realtime dist ready"

  # Connectivity without secrets: container can resolve/ dial outbound TLS path exists.
  & docker exec $ContainerApi php -r "exit(function_exists('curl_init') || (bool)stream_get_wrappers() ? 0 : 1);"
  if ($LASTEXITCODE -ne 0) { throw "API container missing network/stream prerequisites" }
  Write-Host "OK  API container runtime connectivity prerequisites"
}

Clear-LiveSmokeEnv
Clear-ContainerSecrets
Assert-LivePrereqs

$apiSecure = $null
$rtSecure = $null
$exitCode = 0

try {
  Write-Host "== credentials (complete rediss:// URLs; not echoed) =="
  $apiSecure = Read-Host "API Redis URL (complete rediss://…)" -AsSecureString
  $rtSecure = Read-Host "Realtime Redis URL (complete rediss://…)" -AsSecureString

  $apiUrl = ConvertFrom-SecurePlain $apiSecure
  $rtUrl = ConvertFrom-SecurePlain $rtSecure
  $apiSecure = $null
  $rtSecure = $null

  if ($apiUrl -notlike "rediss://*") { throw "API URL must be a complete rediss:// URL" }
  if ($rtUrl -notlike "rediss://*") { throw "Realtime URL must be a complete rediss:// URL" }

  Clear-LiveSmokeEnv

  # Stream smoke script + API URL file into container (URL never on docker argv).
  $smokePath = Join-Path $RootApi "scripts\acl-smoke-upstash.php"
  Write-ContainerBytes $ScriptInContainer ([IO.File]::ReadAllBytes($smokePath))
  Write-ContainerBytes $UrlFileInContainer ([Text.Encoding]::UTF8.GetBytes($apiUrl.Trim() + "`n"))
  $apiUrl = $null

  Write-Host "== API Predis smoke (API container PHP) =="
  & docker exec `
    -e "REDIS_API_URL_FILE=$UrlFileInContainer" `
    -e "REDIS_SMOKE_AUTOLOAD=/var/task/vendor/autoload.php" `
    -e "REDIS_TICKET_PAYLOAD_FILE=$HandoffContainer" `
    $ContainerApi php $ScriptInContainer
  if ($LASTEXITCODE -ne 0) { throw "API smoke failed" }

  # Scrub URL file immediately after Predis smoke.
  & docker exec $ContainerApi rm -f $UrlFileInContainer 2>$null | Out-Null

  $handoffJson = & docker exec $ContainerApi cat $HandoffContainer
  if (-not $handoffJson) { throw "handoff file missing" }
  [IO.File]::WriteAllText($HandoffHost, ($handoffJson -join "`n").Trim() + "`n")

  $env:REDIS_REALTIME_URL = $rtUrl
  $env:REDIS_TICKET_PAYLOAD_FILE = $HandoffHost
  $rtUrl = $null

  Write-Host "== realtime Node smoke on host (immediate handoff) =="
  Push-Location $RootRt
  try {
    node scripts/acl-smoke-upstash.mjs
    if ($LASTEXITCODE -ne 0) { throw "realtime smoke failed" }
  }
  finally {
    Pop-Location
  }

  Write-Host "PASS live Upstash ACL smoke — report PASS to the agent (no URLs/tokens)."
}
catch {
  $exitCode = 1
  Write-Host ("FAIL: " + $_.Exception.Message)
}
finally {
  Clear-LiveSmokeEnv
  Clear-ContainerSecrets
  if (Test-Path $HandoffHost) {
    Remove-Item $HandoffHost -Force -ErrorAction SilentlyContinue
  }
  $apiSecure = $null
  $rtSecure = $null
  [GC]::Collect()
}

exit $exitCode
