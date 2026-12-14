#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const release = process.argv.includes('--release');
const profile = release ? 'release' : 'debug';

const targetTriple =
  process.env.TAURI_ENV_TARGET_TRIPLE ||
  (process.platform === 'win32'
    ? 'x86_64-pc-windows-msvc'
    : process.platform === 'darwin'
      ? process.arch === 'arm64'
        ? 'aarch64-apple-darwin'
        : 'x86_64-apple-darwin'
      : 'x86_64-unknown-linux-gnu');

const ext = targetTriple.includes('windows') ? '.exe' : '';
const srcBin = path.join(rootDir, 'target', profile, `leadbridge-gateway${ext}`);
const binDir = path.join(rootDir, 'apps', 'desktop', 'src-tauri', 'binaries');
const dstBin = path.join(binDir, `leadbridge-gateway-${targetTriple}${ext}`);

if (!process.argv.includes('--skip-build')) {
  const cmd = release
    ? 'cargo build --release -p leadbridge-gateway'
    : 'cargo build -p leadbridge-gateway';
  console.log(`[prepare-sidecar] Running: ${cmd}`);
  execSync(cmd, { cwd: rootDir, stdio: 'inherit' });
}

if (!fs.existsSync(srcBin)) {
  console.error(`[prepare-sidecar] Missing built gateway binary: ${srcBin}`);
  process.exit(1);
}

fs.mkdirSync(binDir, { recursive: true });
fs.copyFileSync(srcBin, dstBin);
console.log(`[prepare-sidecar] Staged sidecar -> ${dstBin}`);
