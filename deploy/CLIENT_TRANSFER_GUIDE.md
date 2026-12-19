# LeadBridge Option A — Commercial Server & Client Transfer Guide

## 1. Host the Backend Relay (Ubuntu 22.04/24.04 VPS)

1. Point a DNS `A` record (e.g. `api.leadbridge.app` or your domain) to your VPS public IP.
   *(If you use a domain other than `*.leadbridge.app`, add `https://YOUR_DOMAIN wss://YOUR_DOMAIN` to `app.security.csp` in `apps/desktop/src-tauri/tauri.conf.json` before building the installer.)*
2. Install Docker + Compose plugin on the VPS and clone this repo:
   ```bash
   git clone https://github.com/Karandalwani/leadbridge.git
   cd leadbridge/deploy
   mkdir -p data
   cp .env.production.example .env.production
   ```
3. Edit `.env.production` with your real `DOMAIN`, `LEADBRIDGE_API_ORIGIN`, `LEADBRIDGE_ADMIN_SECRET`, and `FIREBASE_WEB_API_KEY`.
4. Copy your `firebase-service-account.json` securely onto the VPS at `deploy/data/firebase-service-account.json` (`scp` — never commit it to Git). Do **not** copy your personal `leadbridge.db` or `server-secrets.json`.
5. Start the stack with automatic HTTPS (`Caddy` + `Node 24` backend):
   ```bash
   DOMAIN=$(grep '^DOMAIN=' .env.production | cut -d= -f2) docker compose up -d --build
   ```
6. Verify from any browser/laptop:
   - `https://YOUR_DOMAIN/api/health` → `"ok": true`, `"safeDryRun": false`, `"commercialMode": true`
   - `https://YOUR_DOMAIN/admin` → LeadBridge Admin Dashboard

## 2. Build & Publish the Signed Windows Installer (GitHub Actions)

1. In GitHub repo **Settings → Secrets and variables → Actions**:
   - **Variables:**
     - `LEADBRIDGE_API_ORIGIN` = `https://YOUR_DOMAIN`
     - `SAFE_DRY_RUN` = `0`
   - **Secrets:**
     - `TAURI_SIGNING_PRIVATE_KEY` = contents of your local `.data/updater.key`
     - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` = password if set when generating the key
2. Bump `"version"` in `apps/desktop/src-tauri/tauri.conf.json` (e.g. `1.0.1`), commit, push, and push tag `v1.0.1`.
3. GitHub Actions (`.github/workflows/release.yml`) creates a draft release with `LeadBridge_1.0.1_x64-setup.exe` and `latest.json`. Review and click **Publish release**.

*(Alternative local build without GitHub Actions:)*
```powershell
$env:LEADBRIDGE_API_ORIGIN = "https://YOUR_DOMAIN"
$env:VITE_API_ORIGIN = "https://YOUR_DOMAIN"
$env:SAFE_DRY_RUN = "0"
npm.cmd run build:commercial
```
Installer output: `target\release\bundle\nsis\LeadBridge_<version>_x64-setup.exe`.

## 3. Activate the Client in Admin Dashboard

1. Open `https://YOUR_DOMAIN/admin` and sign in with `LEADBRIDGE_ADMIN_SECRET`.
2. After the client signs up (or after you create their Firebase account), assign their **subscription plan** (1/3/6/12 months), **lead limit**, and mark them **Active**.

## 4. Client Laptop Setup Checklist

1. Send **only** `LeadBridge_<version>_x64-setup.exe` (never `.env`, `.data/`, or Firebase keys).
2. Double-click the installer on Windows 10/11 (64-bit, Edge WebView2 required — built into Win 11). If SmartScreen warns, click **More info → Run anyway**.
3. Open **LeadBridge** and sign in with the client's activated **email + password**.
4. Connect the client's **own** IndiaMART Seller account inside the app (confirm GLID and balance load).
5. In the Gateway panel, click **Start / Install service**, accept the Windows UAC prompt (`leadbridge-gateway.exe repair`), confirm **Connected**, and enable **Autostart**.
6. Add **Keywords** (or upload Excel with a `keyword` column), select target **Countries** and **Phone filter**, then turn **Autopilot** ON (`Auto` mode).
7. Click **Fetch Live** once to confirm leads load (avoid repeated rapid clicks so Cloud Armor stays clear).
8. Set Windows Power settings to **Never sleep** while plugged in and prefer **Ethernet** over Wi-Fi for steady XMPP uptime.
