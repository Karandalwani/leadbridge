/**
 * Commercial Admin Dashboard API router:
 * - Admin authentication (`x-admin-secret` or HMAC-signed session token/cookie)
 * - Global & per-user 1d / 7d / 1m lead analytics
 * - Subscription plan templates (1m / 3m / 6m / 1y) with max lead quotas
 * - Instant user activation & deactivation (Firestore + SQLite + Socket.IO + Yamux teardown)
 * - Client keyword management (add/remove/lock keywords, negative keywords, countries)
 */
import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  addSubscriptionDuration,
  DEFAULT_BEHAVIOR_CONFIG,
  DEFAULT_FILTER_SETTINGS,
  normalizeSubscriptionDuration,
  type BehaviorConfig,
  type LocalDatabase,
} from '../db.js';
import { extractKeywordsFromWorkbookBuffer } from '../excel.js';
import {
  FirebaseAuthError,
  FirebaseService,
  type FirestoreSubscriptionRecord,
} from '../firebase.js';
import type { ImCoordinator } from '../relay/im-coordinator.js';
import type { LiveSocketHub } from '../relay/socket.js';
import type { FilterSettings } from '../yamux/frames.js';
import { verifyAdminSecret } from './updates.js';
import { WebSocket } from 'ws';

const ADMIN_SESSION_TTL_MS = 12 * 3600_000;
const BOOT_NONCE = crypto.randomBytes(16).toString('hex');

function getAdminSigningKey(): string | null {
  const secret = String(process.env.LEADBRIDGE_ADMIN_SECRET ?? '').trim();
  if (!secret) return null;
  return `${secret}:${BOOT_NONCE}`;
}

function createAdminToken(): { token: string; expiresAt: string } | null {
  const key = getAdminSigningKey();
  if (!key) return null;
  const expMs = Date.now() + ADMIN_SESSION_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ exp: expMs, nonce: crypto.randomBytes(8).toString('hex') })).toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  return {
    token: `${payload}.${sig}`,
    expiresAt: new Date(expMs).toISOString(),
  };
}

function verifyAdminToken(token: string | undefined): boolean {
  const key = getAdminSigningKey();
  if (!key || !token) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!payload || !sig) return false;
  const expected = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: number };
    return Boolean(parsed.exp && parsed.exp > Date.now());
  } catch {
    return false;
  }
}

function extractAdminToken(req: Request): string | undefined {
  const bearer = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7).trim()
    : undefined;
  if (bearer) return bearer;
  const cookieHdr = req.headers.cookie;
  if (!cookieHdr) return undefined;
  for (const part of cookieHdr.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === 'lb_admin_session') {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

export function isAdminAuthorized(req: Request): boolean {
  if (verifyAdminSecret(req)) return true;
  return verifyAdminToken(extractAdminToken(req));
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!String(process.env.LEADBRIDGE_ADMIN_SECRET ?? '').trim()) {
    res.status(503).json({
      error: 'LEADBRIDGE_ADMIN_SECRET is not configured on the server.',
      code: 'ADMIN_NOT_CONFIGURED',
    });
    return;
  }
  if (!isAdminAuthorized(req)) {
    res.status(403).json({
      error: 'Valid x-admin-secret or admin session required',
      code: 'FORBIDDEN',
    });
    return;
  }
  next();
}

function parseTokenListInput(raw: unknown): string[] {
  const items: string[] = [];
  if (Array.isArray(raw)) {
    for (const v of raw) {
      if (typeof v === 'string') {
        for (const piece of v.split(/[\r\n,]+/)) {
          const clean = piece.trim();
          if (clean) items.push(clean);
        }
      }
    }
  } else if (typeof raw === 'string') {
    for (const piece of raw.split(/[\r\n,]+/)) {
      const clean = piece.trim();
      if (clean) items.push(clean);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function normalizeListField(raw?: unknown): 'keywords' | 'negative_keywords' | 'countries' {
  const s = String(raw ?? 'keywords').trim().toLowerCase();
  if (s === 'negative_keywords' || s === 'negative' || s === 'negatives') return 'negative_keywords';
  if (s === 'countries' || s === 'country') return 'countries';
  return 'keywords';
}

export function createAdminRouter(
  db: LocalDatabase,
  coordinator: ImCoordinator,
  sockets: LiveSocketHub,
  firebase: FirebaseService = new FirebaseService()
) {
  const router = express.Router();

  router.post('/admin/login', (req, res) => {
    const secret = String(req.body?.secret ?? req.headers['x-admin-secret'] ?? '').trim();
    const expected = String(process.env.LEADBRIDGE_ADMIN_SECRET ?? '').trim();
    if (!expected) {
      res.status(503).json({
        error: 'LEADBRIDGE_ADMIN_SECRET is not configured on this server.',
        code: 'ADMIN_NOT_CONFIGURED',
      });
      return;
    }
    const a = Buffer.from(secret, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (!secret || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.status(403).json({ error: 'Invalid Admin Secret', code: 'FORBIDDEN' });
      return;
    }
    const issued = createAdminToken();
    if (!issued) {
      res.status(503).json({ error: 'Admin secret unavailable' });
      return;
    }
    res.cookie('lb_admin_session', issued.token, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: ADMIN_SESSION_TTL_MS,
      path: '/',
    });
    res.json({ ok: true, adminToken: issued.token, expiresAt: issued.expiresAt });
  });

  router.post('/admin/logout', (_req, res) => {
    res.clearCookie('lb_admin_session', { path: '/' });
    res.json({ ok: true });
  });

  router.get('/admin/session', requireAdmin, (_req, res) => {
    res.json({ ok: true, authenticated: true });
  });

  router.get('/admin/overview', requireAdmin, (_req, res) => {
    const overview = db.getGlobalLeadStats();
    const onlineDevices = coordinator.getConnectedDevices().length;
    const plans = db.listPlans();
    res.json({
      ...overview,
      onlineDevices,
      plansCount: plans.length,
    });
  });

  router.get('/admin/diag-indiamart', requireAdmin, async (_req, res) => {
    const checks: Array<{ name: string; url: string; init: RequestInit }> = [
      {
        name: 'bltxn_minimal',
        url: 'https://seller.indiamart.com/bltxn/?pref=relevant',
        init: {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          },
          signal: AbortSignal.timeout(8_000),
        },
      },
      {
        name: 'bltxn_chrome',
        url: 'https://seller.indiamart.com/bltxn/?pref=relevant',
        init: {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Accept:
              'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
            'sec-ch-ua-mobile': '?0',
            'sec-ch-ua-platform': '"Windows"',
            'sec-fetch-dest': 'document',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'same-origin',
            'upgrade-insecure-requests': '1',
            Referer: 'https://seller.indiamart.com/',
          },
          signal: AbortSignal.timeout(8_000),
        },
      },
      {
        name: 'getBuyLeadBalanceData',
        url: 'https://seller.indiamart.com/blreact/getBuyLeadBalanceData',
        init: {
          method: 'POST',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Content-Type': 'application/json',
            Origin: 'https://seller.indiamart.com',
            Referer: 'https://seller.indiamart.com/bltxn/?pref=relevant',
          },
          body: JSON.stringify({
            glusrid: '0',
            token: 'imobile@15061981',
            modid: 'MY',
            bl_credits_curweek: '1',
          }),
          signal: AbortSignal.timeout(8_000),
        },
      },
      {
        name: 'getBLDisplayData',
        url: 'https://seller.indiamart.com/blreact/getBLDisplayData',
        init: {
          method: 'POST',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Content-Type': 'application/json',
            Accept: '*/*',
            'Accept-Language': 'en-US,en;q=0.9',
            Origin: 'https://seller.indiamart.com',
            Referer: 'https://seller.indiamart.com/bltxn/?pref=relevant',
            'sec-fetch-dest': 'empty',
            'sec-fetch-mode': 'cors',
            'sec-fetch-site': 'same-origin',
          },
          body: JSON.stringify({ glusrid: '0', start: 1, end: 1 }),
          signal: AbortSignal.timeout(8_000),
        },
      },
    ];

    const httpResults = await Promise.all(
      checks.map(async (c) => {
        const t0 = Date.now();
        try {
          const r = await fetch(c.url, c.init);
          const bodyPreview = (await r.text()).slice(0, 220).replace(/\s+/g, ' ');
          return {
            name: c.name,
            status: r.status,
            ms: Date.now() - t0,
            server: r.headers.get('server'),
            via: r.headers.get('via'),
            contentType: r.headers.get('content-type'),
            location: r.headers.get('location'),
            bodyPreview,
          };
        } catch (err) {
          return { name: c.name, error: String(err), ms: Date.now() - t0 };
        }
      })
    );

    const xmppResult = await new Promise<Record<string, unknown>>((resolve) => {
      const t0 = Date.now();
      let settled = false;
      const done = (payload: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ...payload, ms: Date.now() - t0 });
      };
      const ws = new WebSocket('wss://imchat.indiamart.com/ws', ['xmpp'], {
        handshakeTimeout: 6_000,
        perMessageDeflate: false,
        headers: {
          Origin: 'https://seller.indiamart.com',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
      });
      const timer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        done({ status: 'timeout' });
      }, 7_000);
      ws.once('open', () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        done({ status: 'open', protocol: ws.protocol });
      });
      ws.once('unexpected-response', (_req, response) => {
        done({
          status: 'unexpected_response',
          httpStatus: response.statusCode,
          server: response.headers.server ?? null,
          via: response.headers.via ?? null,
        });
        response.resume();
      });
      ws.once('error', (err) => {
        done({ status: 'error', error: String(err) });
      });
    });

    res.json({
      region: process.env.RAILWAY_REGION ?? null,
      http: httpResults,
      xmpp: xmppResult,
    });
  });

  router.get('/admin/debug-user/:uid', requireAdmin, async (req, res) => {
    const uid = String(req.params.uid ?? '').trim();
    const user = db.getUserByUidOrId(uid);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    const rows = db.db
      .prepare(
        `SELECT ofr_id, status, rejection_reason, title, country, raw_json, created_at
           FROM leads
          WHERE user_id = ?
          ORDER BY cursor_a DESC
          LIMIT 30`
      )
      .all(user.id) as Array<{
      ofr_id: string;
      status: string;
      rejection_reason: string | null;
      title: string;
      country: string;
      raw_json: string;
      created_at: string;
    }>;
    const byCountry = db.db
      .prepare('SELECT country, status, COUNT(*) as cnt FROM leads WHERE user_id = ? GROUP BY country, status ORDER BY cnt DESC LIMIT 40')
      .all(user.id);
    const recentLeads = rows.map((r) => {
      let source: string | null = null;
      let pref: string | null = null;
      let bldatetime: string | null = null;
      try {
        const parsed = JSON.parse(r.raw_json) as Record<string, unknown>;
        source = String(parsed._leadbridge_source ?? parsed.source ?? '') || null;
        pref = String(parsed.PREF ?? '') || null;
        bldatetime = String(parsed.BLDATETIME ?? parsed.ETO_OFR_DATE ?? '') || null;
      } catch {
        // ignore
      }
      return {
        ofr_id: r.ofr_id,
        status: r.status,
        country: r.country,
        title: r.title.slice(0, 60),
        rejection_reason: r.rejection_reason,
        source,
        pref,
        bldatetime,
        created_at: r.created_at,
      };
    });
    const probe = req.query.probe === '1' ? await coordinator.probeIndiaMartFeedsForUser(user.id) : null;
    res.json({
      uid: user.firebase_uid ?? user.id,
      diag: coordinator.getDebugSnapshotForUser(user.id),
      byCountry,
      recentLeads,
      probe,
    });
  });

  router.get('/admin/plans', requireAdmin, (_req, res) => {
    res.json({ plans: db.listPlans() });
  });

  router.post('/admin/plans', requireAdmin, (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    if (!name) {
      res.status(400).json({ error: 'Plan name is required' });
      return;
    }
    const plan = db.upsertPlan({
      id: typeof req.body?.id === 'string' ? req.body.id : undefined,
      name,
      duration: String(req.body?.duration ?? '1m'),
      max_leads_subscription: Number(req.body?.max_leads_subscription ?? req.body?.maxLeads ?? 0),
      default_daily_limit: Number(req.body?.default_daily_limit ?? req.body?.dailyLimit ?? 0),
      active: req.body?.active !== false,
    });
    res.status(201).json({ ok: true, plan });
  });

  router.put('/admin/plans/:id', requireAdmin, (req, res) => {
    const id = String(req.params.id ?? '').trim();
    const existing = db.getPlan(id);
    if (!existing) {
      res.status(404).json({ error: 'Plan not found' });
      return;
    }
    const plan = db.upsertPlan({
      id,
      name: String(req.body?.name ?? existing.name),
      duration: String(req.body?.duration ?? existing.duration),
      max_leads_subscription: Number(
        req.body?.max_leads_subscription ?? req.body?.maxLeads ?? existing.max_leads_subscription
      ),
      default_daily_limit: Number(
        req.body?.default_daily_limit ?? req.body?.dailyLimit ?? existing.default_daily_limit
      ),
      active: req.body?.active !== undefined ? Boolean(req.body.active) : Boolean(existing.active),
    });
    res.json({ ok: true, plan });
  });

  router.delete('/admin/plans/:id', requireAdmin, (req, res) => {
    const id = String(req.params.id ?? '').trim();
    const deleted = db.deletePlan(id);
    if (!deleted) {
      res.status(404).json({ error: 'Plan not found' });
      return;
    }
    res.json({ ok: true });
  });

  router.get('/admin/users', requireAdmin, async (_req, res) => {
    if (firebase.isFirestoreConfigured()) {
      try {
        const fsUsers = await firebase.listAllUserDocuments(200);
        for (const rec of fsUsers) {
          if (!rec.uid) continue;
          db.upsertFirebaseUser({
            uid: rec.uid,
            email: rec.email || `${rec.uid}@firebase.local`,
            name: rec.name || rec.email?.split('@')[0] || 'LeadBridge User',
            subscription_status: rec.subscription_status,
            plan: rec.plan,
            gateway_disabled: rec.gateway_disabled,
            subscription_duration: rec.subscription_duration,
            subscription_started_at: rec.subscription_started_at ?? null,
            subscription_expires_at: rec.subscription_expires_at ?? null,
            subscription_lead_limit: rec.subscription_lead_limit,
            daily_lead_limit: rec.daily_lead_limit,
            lead_capture_paused: rec.lead_capture_paused,
            filters_locked: rec.filters_locked,
            syncSubscription: true,
          });
        }
      } catch {
        // Non-fatal: continue with local SQLite user directory
      }
    }

    const rows = db.listAllUsersWithStats().map((u) => {
      const devices = coordinator.getConnectedDevices(u.id);
      const subLimit = Number(u.subscription_lead_limit ?? 0) || 0;
      return {
        id: u.id,
        uid: u.firebase_uid ?? u.id,
        email: u.email,
        name: u.name,
        subscription_status: u.subscription_status,
        plan: u.plan ?? 'pending',
        subscription_duration: u.subscription_duration ?? '1m',
        subscription_started_at: u.subscription_started_at ?? null,
        subscription_expires_at: u.subscription_expires_at ?? null,
        subscription_lead_limit: subLimit,
        daily_lead_limit: Number(u.daily_lead_limit ?? 0) || 0,
        lead_capture_paused: Boolean(u.lead_capture_paused),
        filters_locked: Boolean(u.filters_locked),
        gateway_disabled: Boolean(u.gateway_disabled),
        created_at: u.created_at ?? null,
        account: u.account
          ? {
              id: u.account.id,
              glid: u.account.glid,
              account_name: u.account.account_name,
              owner_name: u.account.owner_name,
              status: u.account.status,
              balance: u.account.balance,
              export_balance: u.account.export_balance,
              clicks_done: u.account.clicks_done,
              click_limit: u.account.click_limit,
            }
          : null,
        stats: {
          ...u.stats,
          remainingSubscriptionLeads:
            subLimit > 0 ? Math.max(0, subLimit - u.stats.leadsSubscription) : null,
        },
        settings: u.settings,
        behavior: u.behavior,
        onlineDevices: devices.length,
      };
    });

    res.json({ users: rows });
  });

  // Activate, deactivate, or assign a plan + lead quota to a user (Firestore + SQLite + live teardown/sync)
  router.post('/admin/users/:uid/subscription', requireAdmin, async (req, res) => {
    const uid = String(req.params.uid ?? '').trim();
    if (!uid) {
      res.status(400).json({ error: 'User uid is required' });
      return;
    }

    const existing = db.getUserByUidOrId(uid);
    const status = req.body?.status === 'active' ? 'active' : 'inactive';
    const planTemplate =
      typeof req.body?.planId === 'string' && req.body.planId.trim()
        ? db.getPlan(req.body.planId.trim())
        : undefined;

    const durationRaw = req.body?.duration ?? req.body?.subscription_duration ?? planTemplate?.duration ?? existing?.subscription_duration ?? '1m';
    const duration = normalizeSubscriptionDuration(String(durationRaw));
    const plan =
      typeof req.body?.plan === 'string' && req.body.plan.trim()
        ? req.body.plan.trim()
        : planTemplate?.name ??
          (status === 'active' ? existing?.plan && existing.plan !== 'pending' ? existing.plan : 'commercial' : 'pending');

    const explicitSubLimit = req.body?.subscription_lead_limit ?? req.body?.maxLeads;
    const explicitDailyLimit = req.body?.daily_lead_limit ?? req.body?.dailyLimit;
    const subscriptionLeadLimit =
      explicitSubLimit !== undefined
        ? Math.max(0, Math.floor(Number(explicitSubLimit) || 0))
        : planTemplate
          ? planTemplate.max_leads_subscription
          : (existing?.subscription_lead_limit ?? 0);
    const dailyLeadLimit =
      explicitDailyLimit !== undefined
        ? Math.max(0, Math.floor(Number(explicitDailyLimit) || 0))
        : planTemplate
          ? planTemplate.default_daily_limit
          : (existing?.daily_lead_limit ?? 0);

    const nowIso = new Date().toISOString();
    const shouldResetStart =
      req.body?.resetPeriodStart === true ||
      (status === 'active' && existing?.subscription_status !== 'active') ||
      !existing?.subscription_started_at;
    const startedAt =
      status === 'active'
        ? (typeof req.body?.startedAt === 'string' && req.body.startedAt.trim()
            ? req.body.startedAt.trim()
            : shouldResetStart
              ? nowIso
              : (existing?.subscription_started_at ?? nowIso))
        : (existing?.subscription_started_at ?? null);

    let expiresAt: string | null = null;
    if (typeof req.body?.expiresAt === 'string' && req.body.expiresAt.trim()) {
      expiresAt = req.body.expiresAt.trim();
    } else if (status === 'active') {
      expiresAt = addSubscriptionDuration(startedAt ?? nowIso, duration);
    } else {
      expiresAt = existing?.subscription_expires_at ?? null;
    }

    const gatewayDisabled =
      req.body?.gatewayDisabled !== undefined || req.body?.gateway_disabled !== undefined
        ? Boolean(req.body?.gatewayDisabled ?? req.body?.gateway_disabled)
        : status !== 'active';

    const targetUid = existing?.firebase_uid ?? uid;
    const stats = existing
      ? db.getUserLeadStats(existing.id, startedAt)
      : { leadsSubscription: 0 };

    try {
      let fsUpdated: FirestoreSubscriptionRecord | null = null;
      if (firebase.isFirestoreConfigured()) {
        fsUpdated = await firebase.updateSubscriptionState(targetUid, {
          subscription_status: status,
          plan,
          gateway_disabled: gatewayDisabled,
          subscription_duration: duration,
          subscription_started_at: startedAt,
          subscription_expires_at: expiresAt,
          subscription_lead_limit: subscriptionLeadLimit,
          daily_lead_limit: dailyLeadLimit,
          lead_capture_paused: existing ? Boolean(existing.lead_capture_paused) : false,
          filters_locked: existing ? Boolean(existing.filters_locked) : false,
          leads_captured_in_subscription: stats.leadsSubscription,
        });
      }

      const localUpdated = db.updateUserSubscription(uid, {
        subscription_status: status,
        plan,
        gateway_disabled: gatewayDisabled,
        subscription_duration: duration,
        subscription_started_at: startedAt,
        subscription_expires_at: expiresAt,
        subscription_lead_limit: subscriptionLeadLimit,
        daily_lead_limit: dailyLeadLimit,
      });

      const localUserId = localUpdated?.id ?? existing?.id ?? uid;

      if (status === 'inactive') {
        db.revokeUserSessions(localUserId);
        coordinator.disconnectUser(localUserId, 'USER_UNACTIVATED');
        sockets.disconnectUserSockets(localUserId, {
          code: 'USER_UNACTIVATED',
          message: 'User is unactivated. Your account has been deactivated by admin.',
        });
      } else {
        await coordinator.syncAccountStateForUser(localUserId).catch(() => {});
        sockets.emitToUser(localUserId, 'account-details-update', {
          subscription_status: status,
          plan,
          subscription_duration: duration,
          subscription_expires_at: expiresAt,
          subscription_lead_limit: subscriptionLeadLimit,
          daily_lead_limit: dailyLeadLimit,
        });
      }

      res.json({
        ok: true,
        uid: targetUid,
        firestoreSynced: Boolean(fsUpdated),
        localUserUpdated: Boolean(localUpdated),
        subscription_status: status,
        plan,
        subscription_duration: duration,
        subscription_started_at: startedAt,
        subscription_expires_at: expiresAt,
        subscription_lead_limit: subscriptionLeadLimit,
        daily_lead_limit: dailyLeadLimit,
        gateway_disabled: gatewayDisabled,
      });
    } catch (err) {
      if (err instanceof FirebaseAuthError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/admin/users/:uid/leads', requireAdmin, (req, res) => {
    const uid = String(req.params.uid ?? '').trim();
    const user = db.getUserByUidOrId(uid);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const windowParam = String(req.query.window ?? '1m').trim().toLowerCase();
    const statusParam = String(req.query.status ?? 'all').trim().toLowerCase();
    const limit = Math.min(200, Math.max(10, Number(req.query.limit ?? 80) || 80));

    let sinceIso = '1970-01-01T00:00:00.000Z';
    if (windowParam === '1d') sinceIso = new Date(Date.now() - 1 * 86_400_000).toISOString();
    else if (windowParam === '7d') sinceIso = new Date(Date.now() - 7 * 86_400_000).toISOString();
    else if (windowParam === '1m') sinceIso = new Date(Date.now() - 30 * 86_400_000).toISOString();

    const leads =
      statusParam && statusParam !== 'all'
        ? db.db
            .prepare(
              `SELECT id, ofr_id, title, country, mcat_name, matched_keyword, buyer_name, buyer_mobile, status, rejection_reason, lead_time, created_at
               FROM leads
               WHERE user_id = ? AND created_at >= ? AND status = ?
               ORDER BY cursor_a DESC LIMIT ?`
            )
            .all(user.id, sinceIso, statusParam, limit)
        : db.db
            .prepare(
              `SELECT id, ofr_id, title, country, mcat_name, matched_keyword, buyer_name, buyer_mobile, status, rejection_reason, lead_time, created_at
               FROM leads
               WHERE user_id = ? AND created_at >= ?
               ORDER BY cursor_a DESC LIMIT ?`
            )
            .all(user.id, sinceIso, limit);

    const stats = db.getUserLeadStats(user.id, user.subscription_started_at ?? null);
    const settings = db.getEffectiveUserSettings(user.id);
    const acct = db.getActiveAccount(user.id);
    let behavior: BehaviorConfig = { ...DEFAULT_BEHAVIOR_CONFIG };
    if (acct?.behavior_json) {
      try {
        behavior = { ...DEFAULT_BEHAVIOR_CONFIG, ...JSON.parse(acct.behavior_json) };
      } catch {
        // ignore
      }
    }

    res.json({
      uid: user.firebase_uid ?? user.id,
      email: user.email,
      name: user.name,
      stats,
      settings,
      behavior,
      subscription_lead_limit: Number(user.subscription_lead_limit ?? 0) || 0,
      daily_lead_limit: Number(user.daily_lead_limit ?? 0) || 0,
      lead_capture_paused: Boolean(user.lead_capture_paused),
      filters_locked: Boolean(user.filters_locked),
      leads,
    });
  });

  async function addUserKeywordsAndSync(
    user: { id: string; filters_locked?: number },
    field: 'keywords' | 'negative_keywords' | 'countries',
    toAdd: string[]
  ) {
    const current = db.getEffectiveUserSettings(user.id);
    const existingList = [...(current[field] ?? [])];
    const seen = new Set(existingList.map((k) => k.trim().toLowerCase()));
    let addedCount = 0;
    let skippedCount = 0;
    for (const kw of toAdd) {
      const lc = kw.toLowerCase();
      if (!seen.has(lc)) {
        seen.add(lc);
        existingList.push(kw);
        addedCount += 1;
      } else {
        skippedCount += 1;
      }
    }

    const updated = db.updateUserSettings(user.id, {
      ...current,
      [field]: existingList,
    });
    await coordinator.syncAccountStateForUser(user.id).catch(() => {});
    sockets.emitToUser(user.id, 'settings-updated', {
      settings: updated,
      filters_locked: Boolean(user.filters_locked),
      updatedBy: 'admin',
      action: 'add',
      field,
      count: addedCount,
    });

    return { addedCount, skippedCount, settings: updated };
  }

  // Add client keywords / negative keywords / countries immediately from Admin Dashboard
  router.post('/admin/users/:uid/keywords', requireAdmin, async (req, res) => {
    const uid = String(req.params.uid ?? '').trim();
    const user = db.getUserByUidOrId(uid);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const field = normalizeListField(req.body?.list ?? req.body?.field);
    const toAdd = parseTokenListInput(req.body?.add ?? req.body?.keywords ?? req.body?.keyword);
    if (toAdd.length === 0) {
      res.status(400).json({ error: 'Provide one or more keywords to add' });
      return;
    }

    const { addedCount, skippedCount, settings } = await addUserKeywordsAndSync(user, field, toAdd);
    res.json({
      ok: true,
      field,
      addedCount,
      skippedCount,
      settings,
    });
  });

  // Upload Excel (.xlsx/.xls/.csv) in Admin Dashboard matching client column heading "keyword"
  router.post('/admin/users/:uid/keywords/excel', requireAdmin, async (req, res) => {
    const uid = String(req.params.uid ?? '').trim();
    const user = db.getUserByUidOrId(uid);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const rawB64 = String(req.body?.fileBase64 ?? '').trim();
    if (!rawB64) {
      res.status(400).json({ error: 'fileBase64 is required' });
      return;
    }

    const cleanB64 = rawB64.includes(',') ? rawB64.slice(rawB64.indexOf(',') + 1) : rawB64;
    const bytes = Buffer.from(cleanB64, 'base64');
    if (bytes.length === 0) {
      res.status(400).json({ error: 'Uploaded file is empty' });
      return;
    }

    try {
      const field = normalizeListField(req.body?.list ?? req.body?.field);
      const extracted = extractKeywordsFromWorkbookBuffer(new Uint8Array(bytes));
      const { addedCount, skippedCount, settings } = await addUserKeywordsAndSync(
        user,
        field,
        extracted.keywords
      );
      res.json({
        ok: true,
        field,
        fileName: String(req.body?.fileName ?? 'keywords.xlsx'),
        sheetName: extracted.sheetName,
        headerName: extracted.headerName,
        extractedCount: extracted.keywords.length,
        addedCount,
        skippedCount,
        settings,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to parse uploaded Excel file',
      });
    }
  });

  // Remove client keywords / negative keywords / countries immediately from Admin Dashboard
  router.delete('/admin/users/:uid/keywords', requireAdmin, async (req, res) => {
    const uid = String(req.params.uid ?? '').trim();
    const user = db.getUserByUidOrId(uid);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const field = normalizeListField(req.body?.list ?? req.query.list ?? req.body?.field);
    const clearAll = Boolean(req.body?.clearAll || req.query.clearAll === '1');
    const toRemove = parseTokenListInput(
      req.body?.remove ?? req.body?.keywords ?? req.body?.keyword ?? req.query.keyword
    );
    if (!clearAll && toRemove.length === 0) {
      res.status(400).json({ error: 'Provide keyword(s) to remove or clearAll=true' });
      return;
    }

    const current = db.getEffectiveUserSettings(user.id);
    const removeSet = new Set(toRemove.map((k) => k.toLowerCase()));
    const nextList = clearAll
      ? []
      : (current[field] ?? []).filter((k) => !removeSet.has(k.trim().toLowerCase()));

    const updated = db.updateUserSettings(user.id, {
      ...current,
      [field]: nextList,
    });
    await coordinator.syncAccountStateForUser(user.id).catch(() => {});
    sockets.emitToUser(user.id, 'settings-updated', {
      settings: updated,
      filters_locked: Boolean(user.filters_locked),
      updatedBy: 'admin',
      action: 'remove',
      field,
    });

    res.json({
      ok: true,
      field,
      settings: updated,
    });
  });

  // Update user lead quotas, pause flag, filter lock, and full filter/behavior overrides
  router.put('/admin/users/:uid/lead-controls', requireAdmin, async (req, res) => {
    const uid = String(req.params.uid ?? '').trim();
    const user = db.getUserByUidOrId(uid);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const subStatus: 'active' | 'inactive' =
      user.subscription_status === 'active' ? 'active' : 'inactive';
    const nextSubLimit =
      req.body?.subscription_lead_limit !== undefined
        ? Math.max(0, Math.floor(Number(req.body.subscription_lead_limit) || 0))
        : (user.subscription_lead_limit ?? 0);
    const nextDailyLimit =
      req.body?.daily_lead_limit !== undefined
        ? Math.max(0, Math.floor(Number(req.body.daily_lead_limit) || 0))
        : (user.daily_lead_limit ?? 0);
    const nextPaused =
      req.body?.lead_capture_paused !== undefined
        ? Boolean(req.body.lead_capture_paused)
        : Boolean(user.lead_capture_paused);
    const nextLocked =
      req.body?.filters_locked !== undefined
        ? Boolean(req.body.filters_locked)
        : Boolean(user.filters_locked);

    try {
      const targetUid = user.firebase_uid ?? user.id;
      if (firebase.isFirestoreConfigured()) {
        await firebase.updateSubscriptionState(targetUid, {
          subscription_status: subStatus,
          plan: user.plan ?? (subStatus === 'active' ? 'commercial' : 'pending'),
          gateway_disabled: Boolean(user.gateway_disabled),
          subscription_expires_at: user.subscription_expires_at ?? null,
          subscription_lead_limit: nextSubLimit,
          daily_lead_limit: nextDailyLimit,
          lead_capture_paused: nextPaused,
          filters_locked: nextLocked,
        });
      }

      const updatedUser = db.updateUserSubscription(user.id, {
        subscription_status: subStatus,
        plan: user.plan ?? 'pending',
        gateway_disabled: Boolean(user.gateway_disabled),
        subscription_expires_at: user.subscription_expires_at ?? null,
        subscription_lead_limit: nextSubLimit,
        daily_lead_limit: nextDailyLimit,
        lead_capture_paused: nextPaused,
        filters_locked: nextLocked,
      });

      let updatedSettings = db.getEffectiveUserSettings(user.id);
      if (req.body?.settings && typeof req.body.settings === 'object') {
        const incoming = req.body.settings as Partial<FilterSettings>;
        updatedSettings = db.updateUserSettings(user.id, {
          ...DEFAULT_FILTER_SETTINGS,
          ...updatedSettings,
          ...incoming,
          ...(incoming.keywords !== undefined ? { keywords: parseTokenListInput(incoming.keywords) } : {}),
          ...(incoming.negative_keywords !== undefined
            ? { negative_keywords: parseTokenListInput(incoming.negative_keywords) }
            : {}),
          ...(incoming.countries !== undefined ? { countries: parseTokenListInput(incoming.countries) } : {}),
        });
      }

      if (req.body?.behavior && typeof req.body.behavior === 'object') {
        const acct = db.getActiveAccount(user.id);
        if (acct) {
          const prevBeh = acct.behavior_json ? JSON.parse(acct.behavior_json) : {};
          const mergedBeh: BehaviorConfig = {
            ...DEFAULT_BEHAVIOR_CONFIG,
            ...prevBeh,
            ...(req.body.behavior as Partial<BehaviorConfig>),
          };
          if (nextPaused) {
            mergedBeh.autopilotRunning = false;
          }
          db.db
            .prepare('UPDATE indiamart_accounts SET behavior_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(mergedBeh), new Date().toISOString(), acct.id);
        }
      }

      await coordinator.syncAccountStateForUser(user.id).catch(() => {});
      sockets.emitToUser(user.id, 'settings-updated', {
        settings: updatedSettings,
        filters_locked: nextLocked,
        lead_capture_paused: nextPaused,
        updatedBy: 'admin',
      });
      sockets.emitToUser(user.id, 'account-details-update', {
        subscription_lead_limit: nextSubLimit,
        daily_lead_limit: nextDailyLimit,
        lead_capture_paused: nextPaused,
        filters_locked: nextLocked,
      });

      res.json({
        ok: true,
        user: {
          uid: targetUid,
          subscription_lead_limit: updatedUser?.subscription_lead_limit ?? nextSubLimit,
          daily_lead_limit: updatedUser?.daily_lead_limit ?? nextDailyLimit,
          lead_capture_paused: Boolean(updatedUser?.lead_capture_paused ?? nextPaused),
          filters_locked: Boolean(updatedUser?.filters_locked ?? nextLocked),
        },
        settings: updatedSettings,
      });
    } catch (err) {
      if (err instanceof FirebaseAuthError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
