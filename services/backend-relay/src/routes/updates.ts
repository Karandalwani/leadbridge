/**
 * Commercial Tauri v2 auto-updater manifest routes (`latest.json`) and admin publisher.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';

export interface TauriUpdateManifest {
  version: string;
  notes?: string;
  pub_date?: string;
  platforms: Record<
    string,
    {
      url: string;
      signature: string;
    }
  >;
}

export function verifyAdminSecret(req: Request, expectedSecret = process.env.LEADBRIDGE_ADMIN_SECRET): boolean {
  const secret = String(expectedSecret ?? '').trim();
  if (!secret) return false;
  const supplied = String(req.headers['x-admin-secret'] ?? '').trim();
  if (!supplied) return false;
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function normalizeTargetKey(rawTarget?: string): string {
  const t = String(rawTarget ?? 'windows-x86_64').trim().toLowerCase();
  if (!t || t === 'latest.json') return 'windows-x86_64';
  return t;
}

function loadManifestForTarget(dataDir: string, rawTarget?: string): TauriUpdateManifest | null {
  const target = normalizeTargetKey(rawTarget);
  const candidates = [
    path.join(dataDir, 'updates', target, 'latest.json'),
    path.join(dataDir, 'updates', 'latest.json'),
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as TauriUpdateManifest;
        if (parsed?.version && parsed?.platforms) {
          return parsed;
        }
      } catch {
        // Ignore malformed manifest file
      }
    }
  }

  const envVersion = String(process.env.LEADBRIDGE_UPDATE_VERSION ?? '').trim();
  const envUrl = String(process.env.LEADBRIDGE_UPDATE_URL ?? '').trim();
  const envSig = String(process.env.LEADBRIDGE_UPDATE_SIGNATURE ?? '').trim();
  if (envVersion && envUrl && envSig) {
    return {
      version: envVersion,
      notes: String(process.env.LEADBRIDGE_UPDATE_NOTES ?? 'LeadBridge release').trim(),
      pub_date: process.env.LEADBRIDGE_UPDATE_PUB_DATE || new Date().toISOString(),
      platforms: {
        [target]: {
          url: envUrl,
          signature: envSig,
        },
      },
    };
  }
  return null;
}

export interface InstallerMeta {
  filename: string;
  version: string;
  size: number;
  sha256: string;
  uploadedAt: string;
}

const MAX_INSTALLER_BYTES = 100 * 1024 * 1024;
const SAFE_EXE_NAME_RE = /^[A-Za-z0-9._-]+\.exe$/i;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function loadInstallerMeta(dataDir: string): InstallerMeta | null {
  const metaPath = path.join(dataDir, 'downloads', 'meta.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as InstallerMeta;
    if (!parsed?.filename || !SAFE_EXE_NAME_RE.test(parsed.filename)) return null;
    const exePath = path.join(dataDir, 'downloads', path.basename(parsed.filename));
    if (!fs.existsSync(exePath)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function createUpdatesRouter(dataDir: string) {
  const router = express.Router();

  const handleManifest = (req: Request, res: Response) => {
    const rawTarget = Array.isArray(req.params.target) ? req.params.target[0] : req.params.target;
    const manifest = loadManifestForTarget(dataDir, rawTarget);
    if (!manifest) {
      // Tauri v2 updater treats HTTP 204 as "no update available" without erroring.
      res.status(204).end();
      return;
    }
    res.json(manifest);
  };

  router.get('/updates/latest.json', handleManifest);
  router.get('/updates/:target/latest.json', handleManifest);
  router.get('/updates/:target/:currentVersion', handleManifest);

  router.post('/admin/updates', (req, res) => {
    if (!verifyAdminSecret(req)) {
      res.status(403).json({ error: 'Valid x-admin-secret required', code: 'FORBIDDEN' });
      return;
    }
    const body = (req.body ?? {}) as Partial<TauriUpdateManifest>;
    if (!body.version || !body.platforms || typeof body.platforms !== 'object') {
      res.status(400).json({ error: 'version and platforms map are required' });
      return;
    }
    const manifest: TauriUpdateManifest = {
      version: String(body.version).trim(),
      notes: body.notes ? String(body.notes) : undefined,
      pub_date: body.pub_date ? String(body.pub_date) : new Date().toISOString(),
      platforms: body.platforms,
    };
    const updatesDir = path.join(dataDir, 'updates');
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.writeFileSync(path.join(updatesDir, 'latest.json'), JSON.stringify(manifest, null, 2));
    res.json({ ok: true, manifest });
  });

  // Streams a signed Windows `.exe` installer into `<dataDir>/downloads/` for direct public hosting.
  router.post('/admin/installer', (req, res) => {
    if (!verifyAdminSecret(req)) {
      res.status(403).json({ error: 'Valid x-admin-secret required', code: 'FORBIDDEN' });
      return;
    }
    const rawName = path.basename(
      String(req.query.filename ?? req.headers['x-installer-filename'] ?? 'LeadBridge-setup.exe').trim()
    );
    if (!SAFE_EXE_NAME_RE.test(rawName)) {
      res.status(400).json({ error: 'Invalid installer filename; must end in .exe' });
      return;
    }
    const version = String(req.query.version ?? req.headers['x-installer-version'] ?? '1.0.1').trim() || '1.0.1';
    const downloadsDir = path.join(dataDir, 'downloads');
    fs.mkdirSync(downloadsDir, { recursive: true });
    const tmpPath = path.join(downloadsDir, `${rawName}.${crypto.randomUUID()}.tmp`);
    const finalPath = path.join(downloadsDir, rawName);
    const out = fs.createWriteStream(tmpPath);
    const hash = crypto.createHash('sha256');
    let totalBytes = 0;
    let aborted = false;

    const cleanup = () => {
      if (aborted) return;
      aborted = true;
      out.destroy();
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    };

    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_INSTALLER_BYTES) {
        cleanup();
        res.status(413).json({ error: 'Installer exceeds 100 MB limit' });
        req.destroy();
        return;
      }
      hash.update(chunk);
    });
    req.on('error', () => {
      cleanup();
      if (!res.headersSent) res.status(500).json({ error: 'Upload stream failed' });
    });
    req.on('aborted', () => cleanup());
    out.on('error', () => {
      cleanup();
      if (!res.headersSent) res.status(500).json({ error: 'Failed saving installer' });
    });

    req.pipe(out);
    out.on('finish', () => {
      if (aborted) return;
      if (totalBytes < 1024) {
        cleanup();
        res.status(400).json({ error: 'Installer payload is empty or too small' });
        return;
      }
      try {
        const prev = loadInstallerMeta(dataDir);
        fs.renameSync(tmpPath, finalPath);
        const meta: InstallerMeta = {
          filename: rawName,
          version,
          size: totalBytes,
          sha256: hash.digest('hex'),
          uploadedAt: new Date().toISOString(),
        };
        fs.writeFileSync(path.join(downloadsDir, 'meta.json'), JSON.stringify(meta, null, 2));
        if (prev && prev.filename !== rawName) {
          const oldPath = path.join(downloadsDir, path.basename(prev.filename));
          if (fs.existsSync(oldPath)) {
            try {
              fs.unlinkSync(oldPath);
            } catch {
              // ignore stale file delete error
            }
          }
        }
        res.json({
          ok: true,
          downloadPage: '/download',
          downloadUrl: `/download/${encodeURIComponent(rawName)}`,
          meta,
        });
      } catch (err) {
        cleanup();
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed finalizing installer' });
      }
    });
  });

  return router;
}

export function createDownloadRouter(dataDir: string) {
  const router = express.Router();

  const sendCurrentInstaller = (res: Response) => {
    const extUrl = String(process.env.LEADBRIDGE_DOWNLOAD_URL ?? '').trim();
    const meta = loadInstallerMeta(dataDir);
    if (meta) {
      const exePath = path.join(dataDir, 'downloads', path.basename(meta.filename));
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${meta.filename}"`);
      res.setHeader('X-Installer-Version', meta.version);
      res.setHeader('X-Installer-SHA256', meta.sha256);
      res.sendFile(exePath);
      return;
    }
    if (extUrl && /^https:\/\//i.test(extUrl)) {
      res.redirect(302, extUrl);
      return;
    }
    const manifest = loadManifestForTarget(dataDir, 'windows-x86_64');
    const manifestUrl = manifest?.platforms?.['windows-x86_64']?.url;
    if (manifestUrl && /^https:\/\//i.test(manifestUrl)) {
      res.redirect(302, manifestUrl);
      return;
    }
    res.status(404).send('No LeadBridge installer has been uploaded yet.');
  };

  router.get('/download', (_req, res) => {
    const meta = loadInstallerMeta(dataDir);
    const extUrl = String(process.env.LEADBRIDGE_DOWNLOAD_URL ?? '').trim();
    const manifest = loadManifestForTarget(dataDir, 'windows-x86_64');
    const manifestUrl = manifest?.platforms?.['windows-x86_64']?.url;
    const downloadHref = meta
      ? `/download/${encodeURIComponent(meta.filename)}`
      : extUrl && /^https:\/\//i.test(extUrl)
        ? extUrl
        : manifestUrl && /^https:\/\//i.test(manifestUrl)
          ? manifestUrl
          : '';
    const version = meta?.version ?? manifest?.version ?? '';
    const sizeMb = meta ? `${(meta.size / (1024 * 1024)).toFixed(2)} MB` : '';
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Download LeadBridge for Windows</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#0f172a;color:#e2e8f0;padding:24px}
    .card{max-width:480px;width:100%;background:#111827;border:1px solid #334155;border-radius:16px;padding:32px;box-shadow:0 20px 50px rgba(0,0,0,.4)}
    h1{margin:0 0 8px;font-size:24px;color:#fff}
    p{margin:0 0 20px;line-height:1.5;color:#94a3b8}
    .btn{display:inline-block;width:100%;box-sizing:border-box;text-align:center;padding:14px 20px;border-radius:10px;background:#2563eb;color:#fff;font-weight:600;text-decoration:none}
    .btn:hover{background:#1d4ed8}
    .meta{margin-top:16px;font-size:12px;color:#94a3b8;word-break:break-all;line-height:1.6}
    ol{margin:20px 0 0;padding-left:20px;font-size:13px;color:#cbd5e1;line-height:1.7}
  </style>
</head>
<body>
  <main class="card">
    <h1>LeadBridge for Windows</h1>
    <p>Download the latest desktop installer${version ? ` (v${escapeHtml(version)})` : ''} for Windows 10/11 (64-bit).</p>
    ${
      downloadHref
        ? `<a class="btn" href="${escapeHtml(downloadHref)}">Download Installer${sizeMb ? ` (${escapeHtml(sizeMb)})` : ''}</a>`
        : `<p>Installer upload is pending. Please check back shortly.</p>`
    }
    ${
      meta
        ? `<div class="meta">File: ${escapeHtml(meta.filename)}<br/>SHA-256: ${escapeHtml(meta.sha256)}</div>`
        : ''
    }
    <ol>
      <li>Run the downloaded installer (if Windows SmartScreen warns, click <b>More info &rarr; Run anyway</b>).</li>
      <li>Sign in with your activated LeadBridge email &amp; password.</li>
      <li>Connect your IndiaMART Seller account and start the Gateway service (enable <b>Autostart</b>).</li>
      <li>Set your keywords, countries, and turn <b>Autopilot ON</b>.</li>
    </ol>
  </main>
</body>
</html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  });

  router.get('/download/latest', (_req, res) => {
    sendCurrentInstaller(res);
  });

  router.get('/download/:filename', (req, res) => {
    const requested = path.basename(String(req.params.filename ?? ''));
    const meta = loadInstallerMeta(dataDir);
    if (meta && requested === meta.filename) {
      sendCurrentInstaller(res);
      return;
    }
    res.status(404).send('Installer not found.');
  });

  return router;
}
