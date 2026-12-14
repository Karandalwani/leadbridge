<#
.SYNOPSIS
One-command local startup script for LeadBridge (100% free local stack).
Starts:
  1. services/backend-relay (http://127.0.0.1:4000 or https://127.0.0.1:4000)
  2. crates/gateway-service (leadbridge-gateway --console)
  3. apps/desktop (Tauri v2 desktop client or Vite UI dev preview)
#>
param(
  [switch]$EnableTls,
  [switch]$LiveBuy,
  [switch]$UiOnly
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

$env:ALLOW_LOOPBACK_HTTP = "1"
$env:GATEWAY_DEV_MODE = "1"
$env:LM_LINK_PING_MS = "15000"
$env:VERIFY_INDIAMART_LIVE = "0"

if ($LiveBuy) {
  Write-Warning "SAFE_DRY_RUN=0 enabled! Live purchases require explicit UI toggle as well."
  $env:SAFE_DRY_RUN = "0"
} else {
  $env:SAFE_DRY_RUN = "1"
}

if ($EnableTls) {
  node "$RepoRoot\scripts\gen-local-tls.mjs"
  $env:ENABLE_LOCAL_TLS = "1"
  $env:LEADBRIDGE_API_ORIGIN = "https://127.0.0.1:4000"
  $env:LEADBRIDGE_TLS_CA_CERT = "$RepoRoot\.data\tls\ca.cert.pem"
  $env:LEADBRIDGE_TLS_CERT = "$RepoRoot\.data\tls\server.cert.pem"
  $env:LEADBRIDGE_TLS_KEY = "$RepoRoot\.data\tls\server.key.pem"
} else {
  $env:ENABLE_LOCAL_TLS = "0"
  $env:LEADBRIDGE_API_ORIGIN = "http://127.0.0.1:4000"
}

Write-Host "==> Starting LeadBridge Backend + Yamux Relay ($env:LEADBRIDGE_API_ORIGIN)..." -ForegroundColor Cyan
$backendProc = Start-Process -FilePath "cmd.exe" `
  -ArgumentList "/c", "npm run dev --workspace=services/backend-relay" `
  -WorkingDirectory $RepoRoot `
  -PassThru

Start-Sleep -Seconds 2

$hasCargo = [bool](Get-Command cargo -ErrorAction SilentlyContinue)
$gatewayProc = $null

if (-not $UiOnly -and $hasCargo) {
  Write-Host "==> Starting leadbridge-gateway in --console dev mode (no UAC needed)..." -ForegroundColor Cyan
  $gatewayProc = Start-Process -FilePath "cargo" `
    -ArgumentList "run", "-p", "leadbridge-gateway", "--", "console" `
    -WorkingDirectory $RepoRoot `
    -PassThru
} elseif (-not $hasCargo) {
  Write-Warning "Rust/Cargo not found on PATH. Skipping Rust gateway binary; UI + backend will still start."
}

try {
  if ($UiOnly -or -not $hasCargo) {
    Write-Host "==> Starting LeadBridge Frontend UI (Vite) at http://127.0.0.1:1420 ..." -ForegroundColor Green
    cmd /c "npm run dev --workspace=apps/desktop"
  } else {
    Write-Host "==> Starting LeadBridge Tauri v2 Desktop Client..." -ForegroundColor Green
    cmd /c "npm run tauri:dev --workspace=apps/desktop"
  }
} finally {
  Write-Host "==> Stopping background LeadBridge processes..." -ForegroundColor Yellow
  if ($gatewayProc -and -not $gatewayProc.HasExited) { Stop-Process -Id $gatewayProc.Id -Force -ErrorAction SilentlyContinue }
  if ($backendProc -and -not $backendProc.HasExited) { Stop-Process -Id $backendProc.Id -Force -ErrorAction SilentlyContinue }
}
