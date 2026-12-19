/**
 * Gateway pairing, short-lived tunnel token issuance, device naming, and inspector API routes.
 */
import crypto from 'node:crypto';
import express from 'express';
import { DEFAULT_ALLOW_HOSTS, type GatewayDeviceRow, type LocalDatabase } from '../db.js';
import type { ImCoordinator } from '../relay/im-coordinator.js';
import type { FirebaseService } from '../firebase.js';
import { createAuthMiddleware, type AuthedRequest } from './auth.js';

export function resolveGatewayBaseUrl(req: express.Request): string {
  const configured = String(process.env.LEADBRIDGE_GATEWAY_URL ?? '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const fwdProto = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const apiOrigin = String(process.env.LEADBRIDGE_API_ORIGIN ?? '').trim().toLowerCase();
  const isTls =
    process.env.ENABLE_LOCAL_TLS === '1' ||
    req.protocol === 'https' ||
    fwdProto === 'https' ||
    apiOrigin.startsWith('https://');
  const scheme = isTls ? 'wss' : 'ws';
  const fwdHost = String(req.headers['x-forwarded-host'] ?? '')
    .split(',')[0]
    .trim();
  const host = fwdHost || req.get('host') || '127.0.0.1:4000';
  return `${scheme}://${host}`;
}

export function createGatewayRouter(
  db: LocalDatabase,
  coordinator: ImCoordinator,
  firebase?: FirebaseService
) {
  const router = express.Router();
  const requireAuth = createAuthMiddleware(db, firebase);

  router.get('/device/gateway/covers', requireAuth, (req: AuthedRequest, res) => {
    const sid = String(req.query.sid ?? '').trim();
    const acct = String(req.query.acct ?? '').trim();
    if (!sid) {
      res.json({ covered: false, reason: 'missing_sid' });
      return;
    }
    const dev = db.db
      .prepare('SELECT * FROM gateway_devices WHERE sid = ? AND user_id = ? AND paired = 1')
      .get(sid, req.user!.id) as GatewayDeviceRow | undefined;

    if (!dev) {
      res.json({ covered: false, reason: 'not_paired' });
      return;
    }
    const covered = !acct || !dev.account_id || dev.account_id === acct;
    res.json({
      covered,
      sid: dev.sid,
      accountId: dev.account_id,
      deviceName: dev.device_name,
    });
  });

  const issuePairCode = (req: AuthedRequest, res: express.Response) => {
    const code = crypto.randomBytes(16).toString('hex');
    const sid = `gw-${crypto.randomBytes(8).toString('hex')}`;
    const acct = String(req.body?.acct ?? req.query?.acct ?? '').trim() ||
      db.getActiveAccount(req.user!.id)?.id ||
      null;
    const expiresAt = Date.now() + 5 * 60_000;

    db.db
      .prepare(
        'INSERT INTO pairing_codes (code, user_id, account_id, sid, expires_at, used) VALUES (?, ?, ?, ?, ?, 0)'
      )
      .run(code, req.user!.id, acct, sid, expiresAt);

    res.json({ code, sid, expiresAt });
  };

  router.get('/device/gateway/pair-code', requireAuth, issuePairCode);
  router.post('/device/gateway/pair-code', requireAuth, issuePairCode);

  router.post('/device/gateway/pair', (req, res) => {
    const code = String(req.body?.code ?? '').trim();
    const platform = String(req.body?.platform ?? 'windows');
    const appVersion = String(req.body?.app_version ?? '1.0.0');
    const deviceName = String(req.body?.device_name ?? 'LeadBridge-PC');

    const row = db.db
      .prepare('SELECT * FROM pairing_codes WHERE code = ?')
      .get(code) as
      | { code: string; user_id: string; account_id: string | null; sid: string; expires_at: number; used: number }
      | undefined;

    if (!row || row.used || row.expires_at < Date.now()) {
      res.status(400).json({ success: false, error: 'Invalid or expired pairing code' });
      return;
    }

    db.db.prepare('UPDATE pairing_codes SET used = 1 WHERE code = ?').run(code);

    const token = crypto.randomBytes(32).toString('hex');
    const now = new Date().toISOString();
    const allowHosts = DEFAULT_ALLOW_HOSTS;
    const vpnAllowed = false;

    db.db
      .prepare(
        `INSERT INTO gateway_devices
         (sid, user_id, account_id, device_name, platform, app_version, gateway_token, allow_hosts_json, vpn_allowed, paired, last_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(sid) DO UPDATE SET
           gateway_token = excluded.gateway_token,
           account_id = excluded.account_id,
           device_name = excluded.device_name,
           app_version = excluded.app_version,
           paired = 1`
      )
      .run(
        row.sid,
        row.user_id,
        row.account_id,
        deviceName,
        platform,
        appVersion,
        token,
        JSON.stringify(allowHosts),
        vpnAllowed ? 1 : 0,
        now,
        now
      );

    res.json({
      success: true,
      sid: row.sid,
      acct: row.account_id,
      gateway_url: resolveGatewayBaseUrl(req),
      token,
      allow_hosts: allowHosts,
      vpn_allowed: vpnAllowed,
    });
  });

  router.post('/device/gateway/token', (req, res) => {
    const sid = String(req.body?.sid ?? '').trim();
    const token = String(req.body?.token ?? '').trim();

    if (!sid || !token) {
      res.status(401).json({ code: 'not_a_device', error: 'Missing sid or token' });
      return;
    }

    const dev = db.db
      .prepare('SELECT * FROM gateway_devices WHERE sid = ? AND paired = 1')
      .get(sid) as GatewayDeviceRow | undefined;

    if (!dev) {
      res.status(401).json({ code: 'not_a_device', error: 'Device not registered' });
      return;
    }

    if (dev.gateway_token !== token) {
      res.status(401).json({ code: 'session_revoked', error: 'Gateway credential revoked' });
      return;
    }

    const user = db.db
      .prepare('SELECT gateway_disabled FROM users WHERE id = ?')
      .get(dev.user_id) as { gateway_disabled: number } | undefined;

    res.json({
      gateway_url: resolveGatewayBaseUrl(req),
      token: dev.gateway_token,
      allow_hosts: JSON.parse(dev.allow_hosts_json) as string[],
      vpn_allowed: Boolean(dev.vpn_allowed),
      gateway_disabled: Boolean(user?.gateway_disabled),
    });
  });

  router.put('/gateway/device-name', requireAuth, (req: AuthedRequest, res) => {
    const sid = String(req.body?.sid ?? '').trim();
    const deviceName = String(req.body?.deviceName ?? req.body?.device_name ?? '').trim();
    if (!deviceName) {
      res.status(400).json({ error: 'deviceName is required' });
      return;
    }
    if (sid) {
      db.db
        .prepare('UPDATE gateway_devices SET device_name = ? WHERE sid = ? AND user_id = ?')
        .run(deviceName, sid, req.user!.id);
    } else {
      db.db
        .prepare('UPDATE gateway_devices SET device_name = ? WHERE user_id = ?')
        .run(deviceName, req.user!.id);
    }
    res.json({ ok: true, deviceName });
  });

  router.get('/gateway/inspector', requireAuth, (req: AuthedRequest, res) => {
    const events = db.db
      .prepare(
        'SELECT id, direction, frame_type, summary, proc_ms, net_ms, payload_json, created_at FROM gateway_events WHERE user_id = ? ORDER BY id DESC LIMIT 60'
      )
      .all(req.user!.id);

    const devices = db.db
      .prepare('SELECT sid, device_name, platform, app_version, allow_hosts_json, vpn_allowed, last_seen_at FROM gateway_devices WHERE user_id = ? AND paired = 1')
      .all(req.user!.id);

    res.json({
      connectedDevices: coordinator.getConnectedDevices(req.user!.id),
      pairedDevices: devices,
      events,
      safeDryRun: coordinator.getSafeDryRun(),
    });
  });

  return router;
}
