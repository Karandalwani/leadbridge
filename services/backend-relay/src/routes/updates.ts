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

  return router;
}
