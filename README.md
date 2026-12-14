# LeadBridge

**LeadBridge** is a three-tier Windows desktop application, local background gateway service, and local backend/Yamux relay built as a free, 100% local system connecting to **`https://seller.indiamart.com`** and **`http://127.0.0.1:4000`**.

---

## Architecture Overview

1. **`apps/desktop` (`leadbridge-client`)** — Tauri v2 (Rust) + React + TypeScript + Dexie IndexedDB (`LeadBridgeDB.leads`) + Socket.IO client.
   - Routes all backend HTTP/HTTPS requests through the Rust `native_request` command using a DPAPI-encrypted session vault (`CryptProtectData` / `CryptUnprotectData`, entropy `"LeadBridge-App-Vault-v1"`).
   - Captures IndiaMART seller cookies locally inside an isolated WebView2 sign-in window (`indiamart_relogin`) or manual cookie import.
   - Connects to the local background gateway over a mutually SID-verified Windows Named Pipe (`\\.\pipe\leadbridge-gateway`).
2. **`crates/tunnel-proto`** — Shared `serde` wire protocol (`OpenFrame`, `OpenAck`, `ToDevice`, `FromDevice`, `IndiaMartLead` `ETO_OFR_*` schema, `FilterSettings`, length-prefixed framing, `allow_hosts` matcher).
3. **`crates/gateway-service` (`leadbridge-gateway`)** — Standalone Rust/Tokio service binary supporting `--console` dev mode and Windows SCM service lifecycle (`run`, `install`, `repair`, `uninstall`, `prepare-dirs`, `--version`).
   - Enforces SDDL ACLs + `GetNamedPipeClientProcessId` / `QueryFullProcessImageNameW` caller checks on `\\.\pipe\leadbridge-gateway`.
   - Watches OS network changes via `NotifyIpInterfaceChange` / `NotifyUnicastIpAddressChange`.
   - Maintains a WebSocket + **Yamux** tunnel to `http://127.0.0.1:4000/gateway/connect` running `OpenFrame::Connect` / `Vpn` allowlisted TCP relays and `OpenFrame::Proc` local lead filtering + `contactBuyNow` execution (`SAFE_DRY_RUN=1` protected).
4. **`services/backend-relay`** — Free local Node.js + Express + built-in `node:sqlite` (`.data/leadbridge.db`) + Socket.IO + RFC-compliant TypeScript Yamux server + `im-coordinator`.

---

## Free Local Prerequisites (Windows)

1. **Node.js 22+ / 26+** (uses built-in `node:sqlite` — zero `node-gyp` or Postgres/Redis required):
   ```powershell
   winget install OpenJS.NodeJS.LTS
   ```
2. **Microsoft Edge WebView2 Runtime** (pre-installed on Windows 11; verify or install Evergreen Bootstrapper if needed).
3. **Rust & Visual Studio C++ Build Tools** (required to compile `crates/tunnel-proto`, `crates/gateway-service`, and `apps/desktop/src-tauri`):
   ```powershell
   winget install Rustlang.Rustup
   winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
   ```
   After installation, open a new PowerShell window and verify:
   ```powershell
   cargo --version
   rustc --version
   ```

---

## Quick Start

1. **Install JavaScript/TypeScript dependencies:**
   ```powershell
   cmd /c "npm install"
   ```

2. **Start everything with one command (free `SAFE_DRY_RUN=1` dev mode):**
   ```powershell
   .\scripts\start-dev.cmd
   # or directly with Node (works even when PowerShell .ps1 scripts are disabled):
   node scripts\start-dev.mjs
   ```
   *(You can also run `.\scripts\start-dev.ps1` if your PowerShell execution policy permits `.ps1` scripts.)*
   Or start each component individually in separate terminals:
   ```powershell
   # Terminal 1: Local Backend + SQLite + Yamux Relay (http://127.0.0.1:4000)
   cmd /c "npm run dev --workspace=services/backend-relay"

   # Terminal 2: Local Gateway Service in console dev mode (no UAC needed)
   cargo run -p leadbridge-gateway -- console

   # Terminal 3: Tauri v2 Desktop App
   cmd /c "npm run tauri:dev --workspace=apps/desktop"
   ```

3. **Demo Login Credentials (auto-seeded on first backend run):**
   - Email: `student@leadbridge.local`
   - Password: `School@123`

4. **Demonstrating the End-to-End Pipeline:**
   - Sign in on `/login`.
   - In the **Gateway Control** card, accept consent (`plugin:gateway|set_consent`), start/pair the gateway (`gateway_sync`), and inspect **Tunnel & Protocol Inspector** to verify Named Pipe auth, Yamux connected status, `SAFE_DRY_RUN=1`, and `live:ping` latency.
   - Click **Connect IndiaMART** to either sign in via the isolated WebView2 window (`https://seller.indiamart.com/`) or paste test cookies (`im_iss=demo-iss; ImeshVisitor=glid%3D99887766; userDet=glid=99887766`).
   - Click **Simulate Incoming IndiaMART Lead** to push a realistic `ETO_OFR_*` lead through `im-coordinator` -> Yamux `ToDevice::Buy` -> `leadbridge-gateway` filter/dry-run -> `FromDevice::Ev` -> Socket.IO + Dexie IndexedDB (`LeadBridgeDB.leads`).

---

## Optional Free Local TLS Pinning Test (`ENABLE_LOCAL_TLS=1`)

To test TLS trust-anchor pinning locally without paying for domains or certificates:

```powershell
node scripts/gen-local-tls.mjs
.\scripts\start-dev.ps1 -EnableTls
```

This generates `.data/tls/ca.cert.pem` and `server.cert.pem` / `server.key.pem`, runs the relay on `https://127.0.0.1:4000` (`wss://127.0.0.1:4000/gateway/connect`), and pins `native_request` and `leadbridge-gateway` strictly against `.data/tls/ca.cert.pem`.

---

## Running Automated Tests

```powershell
# Backend SQLite, Auth, Yamux Multiplexer, Coordinator tests
cmd /c "npm test --workspace=services/backend-relay"

# Frontend Dexie cursor deduplication & apiRequest tests
cmd /c "npm test --workspace=apps/desktop"

# Rust protocol, DPAPI, Named Pipe ACL/SID, native_request security, IndiaMART filter/parser, & Yamux E2E tests
cargo test --workspace
```

---

## Windows Service Installation (Production / Elevated Demo)

To install `leadbridge-gateway.exe` as a real Windows Service (`LeadBridgeGateway`) managed by SCM:

```powershell
cargo build --release -p leadbridge-gateway
# Run in an Administrator PowerShell:
.\target\release\leadbridge-gateway.exe prepare-dirs
.\target\release\leadbridge-gateway.exe install
sc.exe start LeadBridgeGateway
```
