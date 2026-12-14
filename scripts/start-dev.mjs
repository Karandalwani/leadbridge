import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2).map((a) => a.toLowerCase()));
const enableTls = args.has('--enable-tls') || args.has('-enabletls');
const liveBuy = args.has('--live-buy') || args.has('-livebuy');
const uiOnly = args.has('--ui-only') || args.has('-uionly');
const forceRebuild = args.has('--rebuild');

const cargoBin = path.join(os.homedir(), '.cargo', 'bin');
const currentPath = process.env.PATH ?? '';
const pathWithCargo =
  fs.existsSync(cargoBin) && !currentPath.toLowerCase().includes(cargoBin.toLowerCase())
    ? `${cargoBin}${path.delimiter}${currentPath}`
    : currentPath;

const env = {
  ...process.env,
  PATH: pathWithCargo,
  ALLOW_LOOPBACK_HTTP: '1',
  GATEWAY_DEV_MODE: '1',
  LM_LINK_PING_MS: process.env.LM_LINK_PING_MS ?? '15000',
  VERIFY_INDIAMART_LIVE: process.env.VERIFY_INDIAMART_LIVE ?? '1',
  SAFE_DRY_RUN: liveBuy ? '0' : '1',
};

if (liveBuy) {
  console.warn('[WARN] SAFE_DRY_RUN=0 enabled! Live purchases still require explicit UI opt-in.');
}

if (enableTls) {
  spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'gen-local-tls.mjs')], {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
  });
  env.ENABLE_LOCAL_TLS = '1';
  env.LEADBRIDGE_API_ORIGIN = 'https://127.0.0.1:4000';
  env.LEADBRIDGE_TLS_CA_CERT = path.join(repoRoot, '.data', 'tls', 'ca.cert.pem');
  env.LEADBRIDGE_TLS_CERT = path.join(repoRoot, '.data', 'tls', 'server.cert.pem');
  env.LEADBRIDGE_TLS_KEY = path.join(repoRoot, '.data', 'tls', 'server.key.pem');
} else {
  env.ENABLE_LOCAL_TLS = '0';
  env.LEADBRIDGE_API_ORIGIN = 'http://127.0.0.1:4000';
}

const children = [];
let shuttingDown = false;

function killTree(child) {
  if (!child || child.killed || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n==> Stopping LeadBridge processes...');
  for (const c of children) {
    killTree(c);
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

function spawnTracked(command, cmdArgs, label, cwd = repoRoot) {
  const child = spawn(command, cmdArgs, {
    cwd,
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.on('error', (err) => {
    console.error(`[${label}] failed to start: ${err.message}`);
  });
  children.push(child);
  return child;
}

function spawnNpmWorkspace(npmArgs, label) {
  if (process.platform === 'win32') {
    return spawnTracked('cmd.exe', ['/c', 'npm.cmd', ...npmArgs], label, repoRoot);
  }
  return spawnTracked('npm', npmArgs, label, repoRoot);
}

async function waitForHttp(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // retry until service binds
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(300);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => {
      resolve(false);
    });
  });
}

async function cleanupExistingInstances() {
  if (process.platform !== 'win32') return;

  let killedAny = false;
  for (const exe of ['leadbridge-client.exe', 'leadbridge-gateway.exe']) {
    const res = spawnSync('taskkill', ['/IM', exe, '/T', '/F'], { stdio: 'ignore' });
    if (res.status === 0) killedAny = true;
  }

  const netstat = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' });
  const pids = new Set();
  for (const line of String(netstat.stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 5) continue;
    const localAddr = cols[1];
    const state = cols[3];
    const pid = Number(cols[4]);
    if (
      state === 'LISTENING' &&
      (localAddr.endsWith(':4000') || localAddr.endsWith(':1420')) &&
      Number.isFinite(pid) &&
      pid > 0 &&
      pid !== process.pid
    ) {
      pids.add(pid);
    }
  }

  for (const pid of pids) {
    const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    if (res.status === 0) killedAny = true;
  }

  if (killedAny) {
    console.log('==> Stopped previous LeadBridge instance; waiting for ports/WebView2 to release...');
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const [p4000, p1420] = await Promise.all([isPortOpen(4000), isPortOpen(1420)]);
      if (!p4000 && !p1420) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    await new Promise((r) => setTimeout(r, 350));
  }
}

async function main() {
  await cleanupExistingInstances();
  console.log(`==> Starting LeadBridge Backend + Yamux Relay (${env.LEADBRIDGE_API_ORIGIN})...`);
  const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const backendCwd = path.join(repoRoot, 'services', 'backend-relay');
  if (fs.existsSync(tsxCli)) {
    spawnTracked(process.execPath, [tsxCli, 'watch', 'src/index.ts'], 'backend-relay', backendCwd);
  } else {
    spawnNpmWorkspace(['run', 'dev', '--workspace=services/backend-relay'], 'backend-relay');
  }

  if (enableTls) {
    await new Promise((r) => setTimeout(r, 1500));
  } else {
    await waitForHttp(`${env.LEADBRIDGE_API_ORIGIN}/api/health`, 15000);
  }

  const gatewayExe = path.join(repoRoot, 'target', 'debug', 'leadbridge-gateway.exe');
  const clientExe = path.join(repoRoot, 'target', 'debug', 'leadbridge-client.exe');
  const hasCargo = spawnSync('cargo', ['--version'], { env, stdio: 'ignore' }).status === 0;

  if (!uiOnly) {
    if (fs.existsSync(gatewayExe) && !forceRebuild) {
      console.log('==> Starting leadbridge-gateway.exe --console (no UAC needed)...');
      spawnTracked(gatewayExe, ['--console'], 'gateway');
    } else if (hasCargo) {
      console.log('==> Starting cargo run -p leadbridge-gateway -- console...');
      spawnTracked('cargo', ['run', '-p', 'leadbridge-gateway', '--', 'console'], 'gateway');
    } else {
      console.warn('[WARN] Neither target/debug/leadbridge-gateway.exe nor cargo was found; starting UI + backend only.');
    }
  }

  console.log('==> Starting Vite Frontend UI at http://127.0.0.1:1420/ ...');
  const viteCli = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  const desktopCwd = path.join(repoRoot, 'apps', 'desktop');
  const viteProc = fs.existsSync(viteCli)
    ? spawnTracked(process.execPath, [viteCli], 'vite-ui', desktopCwd)
    : spawnNpmWorkspace(['run', 'dev', '--workspace=apps/desktop'], 'vite-ui');

  if (!uiOnly && (fs.existsSync(clientExe) || hasCargo)) {
    const viteReady = await waitForHttp('http://127.0.0.1:1420/', 30000);
    if (!viteReady) {
      console.error('Timed out waiting for http://127.0.0.1:1420/');
      shutdown(1);
      return;
    }
    if (fs.existsSync(clientExe) && !forceRebuild) {
      console.log('==> Launching LeadBridge Desktop Client (leadbridge-client.exe)...');
      const clientProc = spawnTracked(clientExe, [], 'desktop-client');
      clientProc.on('exit', (code) => shutdown(code ?? 0));
      return;
    }
    if (hasCargo) {
      console.log('==> Starting cargo run -p leadbridge-desktop...');
      const clientProc = spawnTracked('cargo', ['run', '-p', 'leadbridge-desktop'], 'desktop-client');
      clientProc.on('exit', (code) => shutdown(code ?? 0));
      return;
    }
  }

  viteProc.on('exit', (code) => shutdown(code ?? 0));
}

main().catch((err) => {
  console.error(err);
  shutdown(1);
});
