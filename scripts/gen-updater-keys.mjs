#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.join(rootDir, '.data');
const keyPath = path.join(dataDir, 'updater.key');
fs.mkdirSync(dataDir, { recursive: true });

execSync(`npm exec --workspace=apps/desktop -- tauri signer generate --ci -w "${keyPath}" --force`, {
  cwd: rootDir,
  stdio: 'inherit',
});

const pubPath = `${keyPath}.pub`;
if (fs.existsSync(pubPath)) {
  const pubKey = fs.readFileSync(pubPath, 'utf8').trim();
  console.log('\n[gen-updater-keys] Public key (paste into apps/desktop/src-tauri/tauri.conf.json -> plugins.updater.pubkey):');
  console.log(pubKey);
}
