import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLeadBridgeServer } from './app.js';

function loadWorkspaceEnv(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(selfDir, '..', '..', '..');
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.join(repoRoot, '.env'),
  ];
  const envFile = candidates.find((p) => fs.existsSync(p));
  if (envFile) {
    const raw = fs.readFileSync(envFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
    const saPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH?.trim();
    if (saPath && !path.isAbsolute(saPath) && !fs.existsSync(saPath)) {
      const resolved = path.resolve(path.dirname(envFile), saPath);
      if (fs.existsSync(resolved)) {
        process.env.FIREBASE_SERVICE_ACCOUNT_PATH = resolved;
      }
    }
  }
  return repoRoot;
}

const REPO_ROOT = loadWorkspaceEnv();
const PORT = Number(process.env.PORT || 4000);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.LEADBRIDGE_DATA_DIR || path.join(REPO_ROOT, '.data');

const { server, enableTls, coordinator, db, sockets, firebase } = createLeadBridgeServer({
  dataDir: DATA_DIR,
});

function gracefulShutdown() {
  coordinator.shutdown();
  sockets.io.close();
  server.close();
  try {
    db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.db.close();
  } catch {
    // ignore close errors
  }
  process.exit(0);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

server.listen(PORT, HOST, () => {
  const scheme = enableTls ? 'https' : 'http';
  const wsScheme = enableTls ? 'wss' : 'ws';
  console.log(
    `[LeadBridge Backend+Relay] Listening on ${scheme}://${HOST}:${PORT} ` +
      `(Yamux WS: ${wsScheme}://${HOST}:${PORT}/gateway/connect, SAFE_DRY_RUN=${coordinator.getSafeDryRun()}, FIREBASE=${firebase.isAuthConfigured() ? firebase.getProjectId() : 'off'})`
  );
  if (!firebase.isAuthConfigured() && process.env.COMMERCIAL_MODE !== '1') {
    console.log('[LeadBridge Seed Account] student@leadbridge.local / School@123');
  }
});
