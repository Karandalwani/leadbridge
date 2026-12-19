/**
 * IndiaMART account cookies verification, filter settings, cursor-paginated lead sync,
 * history, telemetry counters, and demo lead simulator routes.
 */
import express from 'express';
import {
  DEFAULT_AUTOREPLY_CONFIG,
  DEFAULT_BEHAVIOR_CONFIG,
  DEFAULT_FILTER_SETTINGS,
  type AutoReplyConfig,
  type BehaviorConfig,
  type LeadRecordRow,
  type LocalDatabase,
} from '../db.js';
import { isForeignOnlySettings, type ImCoordinator } from '../relay/im-coordinator.js';
import type { LiveSocketHub } from '../relay/socket.js';
import { isCloudArmor403 } from '../relay/tunnel-http.js';
import type { FilterSettings, PortalCookie } from '../yamux/frames.js';
import type { FirebaseService } from '../firebase.js';
import {
  areDevDemoToolsEnabled,
  createAuthMiddleware,
  requireActiveSubscription,
  type AuthedRequest,
} from './auth.js';

export function parseCookieInput(body: unknown): PortalCookie[] {
  if (!body || typeof body !== 'object') return [];
  const obj = body as Record<string, unknown>;

  if (Array.isArray(obj.cookies)) {
    return obj.cookies
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => ({
        name: String(c.name ?? '').trim(),
        value: String(c.value ?? ''),
        domain: String(c.domain ?? '.indiamart.com'),
        path: String(c.path ?? '/'),
        http_only: Boolean(c.http_only),
        secure: c.secure !== false,
      }))
      .filter((c) => c.name.length > 0);
  }

  const rawText = typeof obj.cookieHeader === 'string'
    ? obj.cookieHeader
    : typeof obj.raw === 'string'
      ? obj.raw
      : '';

  const trimmed = rawText.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as Array<Record<string, unknown>>;
    return parseCookieInput({ cookies: parsed });
  }

  // Parse raw "Cookie: a=1; b=2" string
  const stripped = trimmed.toLowerCase().startsWith('cookie:')
    ? trimmed.slice(7).trim()
    : trimmed;

  return stripped
    .split(';')
    .map((part): PortalCookie | null => {
      const idx = part.indexOf('=');
      if (idx <= 0) return null;
      return {
        name: part.slice(0, idx).trim(),
        value: part.slice(idx + 1).trim(),
        domain: '.indiamart.com',
        path: '/',
        http_only: false,
        secure: true,
      };
    })
    .filter((c): c is PortalCookie => c !== null && c.name.length > 0);
}

export function extractIndiaMartGlid(cookies: PortalCookie[]): {
  hasImIss: boolean;
  glid: string | null;
  ownerName: string;
} {
  const byName = new Map(cookies.map((c) => [c.name.trim(), c.value]));
  const imIss = byName.get('im_iss') ?? '';
  const hasImIss = imIss.trim().length > 0;

  let glid: string | null = null;
  let ownerName = 'IndiaMART Seller';

  for (const key of ['userDet', 'ImeshVisitor']) {
    const rawVal = byName.get(key);
    if (!rawVal) continue;
    const decoded = decodeURIComponent(rawVal);
    const glidMatch = decoded.match(/glid\s*=\s*([0-9A-Za-z_-]+)/i);
    if (glidMatch) {
      glid = glidMatch[1];
    }
    const nameMatch = decoded.match(/(?:fn|nm|name)\s*=\s*([^|;&]+)/i);
    if (nameMatch?.[1]) {
      ownerName = nameMatch[1].replace(/\+/g, ' ').trim();
    }
  }

  return { hasImIss, glid, ownerName };
}

export function isImIssJwtExpired(cookies: PortalCookie[], nowMs = Date.now()): boolean {
  const raw = cookies.find((c) => c.name.trim() === 'im_iss')?.value ?? '';
  if (!raw.trim()) return true;
  let decoded = raw.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // keep raw
  }
  const token = decoded.replace(/^t=/i, '').trim();
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      exp?: unknown;
    };
    const exp = Number(payload.exp);
    return Number.isFinite(exp) && exp > 0 && exp * 1000 <= nowMs;
  } catch {
    return false;
  }
}

export function createAutopickRouter(
  db: LocalDatabase,
  coordinator: ImCoordinator,
  sockets: LiveSocketHub,
  firebase?: FirebaseService
) {
  const router = express.Router();
  const requireAuth = createAuthMiddleware(db, firebase);

  router.post('/autopick/cookies', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const cookies = parseCookieInput(req.body);
      const { hasImIss, glid, ownerName } = extractIndiaMartGlid(cookies);

      if (!hasImIss || !glid) {
        res.status(400).json({
          verified: false,
          code: 'verify_failed',
          message:
            'Missing required IndiaMART cookies: need im_iss and userDet/ImeshVisitor containing glid=...',
        });
        return;
      }

      let deferredToGateway = false;
      if (process.env.VERIFY_INDIAMART_LIVE === '1') {
        try {
          const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
          const probe = await coordinator.fetchIndiaMartForUser(
            req.user!.id,
            'https://seller.indiamart.com/bltxn/?pref=relevant',
            {
              headers: {
                Cookie: cookieHeader,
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
              redirect: 'manual',
              signal: AbortSignal.timeout(10_000),
            }
          );
          const loc = (probe.headers.get('location') ?? '').toLowerCase();
          const isLoginRedirect =
            probe.status >= 300 &&
            probe.status < 400 &&
            (loc.includes('login') ||
              loc.includes('signin') ||
              loc.includes('succ_url=') ||
              /^https?:\/\/seller\.indiamart\.com\/?(?:[?#].*)?$/.test(loc));
          if (probe.status >= 400 || isLoginRedirect) {
            const bodyPreview = await probe
              .text()
              .then((t) => t.slice(0, 220).replace(/\s+/g, ' '))
              .catch(() => '');
            if (
              !probe.viaGateway &&
              isCloudArmor403(probe.status, probe.headers, bodyPreview)
            ) {
              if (isImIssJwtExpired(cookies)) {
                res.status(400).json({
                  verified: false,
                  code: 'verify_failed',
                  message:
                    'Your IndiaMART session token (im_iss) appears expired. Please sign in to IndiaMART again.',
                });
                return;
              }
              deferredToGateway = true;
              console.warn(
                '[autopick/cookies] cloud egress hit Cloud Armor 403; accepting WebView2 session pending gateway-tunneled verification',
                { userId: req.user!.id, glid, status: probe.status }
              );
            } else {
              console.warn('[autopick/cookies] live probe failed', {
                viaGateway: probe.viaGateway,
                status: probe.status,
                server: probe.headers.get('server'),
                via: probe.headers.get('via'),
                contentType: probe.headers.get('content-type'),
                location: loc || null,
                bodyPreview,
              });
              res.status(400).json({
                verified: false,
                code: 'verify_failed',
                message: `Live IndiaMART session verification failed (HTTP ${probe.status}${loc ? ` -> ${loc}` : ''})`,
              });
              return;
            }
          }
        } catch (err) {
          res.status(502).json({
            verified: false,
            code: 'pending_verification',
            message: `Could not reach seller.indiamart.com for live probe: ${String(err)}`,
          });
          return;
        }
      }

      const prevAccountId = db.getActiveAccount(req.user!.id)?.id ?? null;
      let acct = db.upsertIndiaMartAccount({
        userId: req.user!.id,
        glid,
        accountName: `IndiaMART Seller (${glid})`,
        ownerName,
        cookies,
      });
      if (prevAccountId && prevAccountId !== acct.id) {
        coordinator.stopXmppForUser(req.user!.id);
      }

      if (process.env.VERIFY_INDIAMART_LIVE === '1' && !deferredToGateway) {
        try {
          await coordinator.refreshBalanceForUser(req.user!.id);
          acct = db.getActiveAccount(req.user!.id) ?? acct;
        } catch {
          // Keep account connected even if balance API temporarily throttles
        }
      }

      const balanceDetails = JSON.parse(acct.balance_details_json || '{}');
      const payload = {
        verified: true,
        ...(deferredToGateway ? { verificationMode: 'deferred_to_gateway' } : {}),
        status: acct.status,
        imAccountId: acct.id,
        glid: acct.glid,
        account_name: acct.account_name,
        owner_name: acct.owner_name,
        balance: acct.balance,
        exportBalance: acct.export_balance,
        weekly_balance_lapsable: acct.weekly_balance_lapsable,
        clicks_done: acct.clicks_done,
        click_limit: acct.click_limit,
        balanceDetails,
        last_verified_at: acct.last_verified_at,
      };

      sockets.emitToUser(req.user!.id, 'account-details-update', payload);
      await coordinator.syncAccountStateForUser(req.user!.id, { refreshGateway: true });

      if (process.env.VERIFY_INDIAMART_LIVE === '1' && !deferredToGateway) {
        void coordinator.pollLiveIndiaMartForUser(req.user!.id, { background: true }).catch(() => {});
      }

      res.json(payload);
    } catch (err) {
      res.status(400).json({
        verified: false,
        code: 'verify_failed',
        message: String(err),
      });
    }
  });

  router.get('/autopick/account-details', requireAuth, async (req: AuthedRequest, res) => {
    let acct = db.getActiveAccount(req.user!.id);
    if (!acct) {
      res.json({ connected: false, account: null });
      return;
    }
    if (
      process.env.VERIFY_INDIAMART_LIVE === '1' &&
      (acct.balance_details_json === '{}' || req.query.refresh === '1')
    ) {
      try {
        await coordinator.refreshBalanceForUser(req.user!.id);
        acct = db.getActiveAccount(req.user!.id) ?? acct;
      } catch {
        // fallback to last stored values
      }
    }
    res.json({
      connected: true,
      account: {
        id: acct.id,
        glid: acct.glid,
        account_name: acct.account_name,
        owner_name: acct.owner_name,
        status: acct.status,
        balance: acct.balance,
        exportBalance: acct.export_balance,
        weekly_balance_lapsable: acct.weekly_balance_lapsable,
        clicks_done: acct.clicks_done,
        click_limit: acct.click_limit,
        balanceDetails: JSON.parse(acct.balance_details_json || '{}'),
        last_verified_at: acct.last_verified_at,
        settings: JSON.parse(acct.settings_json) as FilterSettings,
      },
    });
  });

  router.get('/autopick/settings', requireAuth, (req: AuthedRequest, res) => {
    res.json({
      settings: db.getEffectiveUserSettings(req.user!.id),
      filters_locked: Boolean(req.user!.filters_locked),
    });
  });

  router.put(
    '/autopick/settings',
    requireAuth,
    requireActiveSubscription,
    async (req: AuthedRequest, res) => {
      if (req.user!.filters_locked) {
        res.status(403).json({
          error: 'Keywords and filter rules are locked by Admin.',
          code: 'FILTERS_LOCKED',
        });
        return;
      }
      const acct = db.getActiveAccount(req.user!.id);
      if (!acct) {
        res.status(404).json({ error: 'Connect an IndiaMART account first' });
        return;
      }
      const currentSettings = db.getEffectiveUserSettings(req.user!.id);
      const nextSettings: FilterSettings = {
        ...DEFAULT_FILTER_SETTINGS,
        ...currentSettings,
        ...(req.body?.settings ?? req.body ?? {}),
      };
      const savedSettings = db.updateUserSettings(req.user!.id, nextSettings);
      await coordinator.syncAccountStateForUser(req.user!.id);
      res.json({ ok: true, settings: savedSettings });
    }
  );

  router.post('/autopick/reset-preferences', requireAuth, async (req: AuthedRequest, res) => {
    if (req.user!.filters_locked) {
      res.status(403).json({
        error: 'Keywords and filter rules are locked by Admin.',
        code: 'FILTERS_LOCKED',
      });
      return;
    }
    const acct = db.getActiveAccount(req.user!.id);
    if (!acct) {
      res.status(404).json({ error: 'Connect an IndiaMART account first' });
      return;
    }
    db.updateUserSettings(req.user!.id, { ...DEFAULT_FILTER_SETTINGS });
    await coordinator.syncAccountStateForUser(req.user!.id);
    res.json({ ok: true, settings: DEFAULT_FILTER_SETTINGS });
  });

  router.get('/autopick/behavior', requireAuth, (req: AuthedRequest, res) => {
    const acct = db.getActiveAccount(req.user!.id);
    const parsed = acct?.behavior_json ? JSON.parse(acct.behavior_json) : {};
    const behavior: BehaviorConfig = { ...DEFAULT_BEHAVIOR_CONFIG, ...parsed };
    const adminDaily = Number(req.user!.daily_lead_limit ?? 0) || 0;
    if (adminDaily > 0) {
      behavior.dailyLimit = Math.min(behavior.dailyLimit, adminDaily);
    }
    res.json({
      behavior,
      filters_locked: Boolean(req.user!.filters_locked),
      daily_lead_limit: adminDaily,
      lead_capture_paused: Boolean(req.user!.lead_capture_paused),
    });
  });

  router.put('/autopick/behavior', requireAuth, (req: AuthedRequest, res) => {
    if (req.user!.filters_locked) {
      res.status(403).json({
        error: 'Capture behavior & limits are locked by Admin.',
        code: 'FILTERS_LOCKED',
      });
      return;
    }
    const acct = db.getActiveAccount(req.user!.id);
    if (!acct) {
      res.status(404).json({ error: 'Connect an IndiaMART account first' });
      return;
    }
    const prev = acct.behavior_json ? JSON.parse(acct.behavior_json) : {};
    const next: BehaviorConfig = {
      ...DEFAULT_BEHAVIOR_CONFIG,
      ...prev,
      ...(req.body?.behavior ?? req.body ?? {}),
    };
    const adminDaily = Number(req.user!.daily_lead_limit ?? 0) || 0;
    if (adminDaily > 0 && next.dailyLimit > adminDaily) {
      next.dailyLimit = adminDaily;
    }
    db.db
      .prepare('UPDATE indiamart_accounts SET behavior_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(next), new Date().toISOString(), acct.id);
    sockets.emitToUser(req.user!.id, 'autopick-telemetry', {
      running: next.autopilotRunning,
      syncing: false,
      log: `Autopilot ${next.autopilotRunning ? 'enabled' : 'paused'} (${next.mode.toUpperCase()} mode)`,
      ts: new Date().toISOString(),
    });
    res.json({ ok: true, behavior: next });
  });

  router.post('/autopick/autopilot', requireAuth, (req: AuthedRequest, res) => {
    if (req.body?.running === true) {
      const allowance = coordinator.evaluateUserLeadAllowance(req.user!.id);
      if (!allowance.allowed) {
        res.status(403).json({
          error: allowance.reason ?? 'Lead capture paused by admin or quota reached',
          code: allowance.code ?? 'PAUSED_BY_ADMIN',
        });
        return;
      }
    }
    const acct = db.getActiveAccount(req.user!.id);
    const prev = acct?.behavior_json ? JSON.parse(acct.behavior_json) : {};
    const next: BehaviorConfig = {
      ...DEFAULT_BEHAVIOR_CONFIG,
      ...prev,
      ...(typeof req.body?.running === 'boolean' ? { autopilotRunning: req.body.running } : {}),
      ...(req.body?.mode === 'auto' || req.body?.mode === 'manual' ? { mode: req.body.mode } : {}),
    };
    if (acct) {
      db.db
        .prepare('UPDATE indiamart_accounts SET behavior_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(next), new Date().toISOString(), acct.id);
    }
    sockets.emitToUser(req.user!.id, 'autopick-telemetry', {
      running: next.autopilotRunning,
      syncing: false,
      log: `LeadBridge ${next.mode.toUpperCase()} monitor ${next.autopilotRunning ? 'STARTED' : 'PAUSED'}`,
      ts: new Date().toISOString(),
    });
    res.json({ ok: true, behavior: next });
  });

  router.get('/autopick/autoreply', requireAuth, (req: AuthedRequest, res) => {
    const acct = db.getActiveAccount(req.user!.id);
    const parsed = acct?.autoreply_json ? JSON.parse(acct.autoreply_json) : {};
    res.json({
      autoreply: { ...DEFAULT_AUTOREPLY_CONFIG, ...parsed } satisfies AutoReplyConfig,
    });
  });

  router.put('/autopick/autoreply', requireAuth, (req: AuthedRequest, res) => {
    const acct = db.getActiveAccount(req.user!.id);
    if (!acct) {
      res.status(404).json({ error: 'Connect an IndiaMART account first' });
      return;
    }
    const prev = acct.autoreply_json ? JSON.parse(acct.autoreply_json) : {};
    const next: AutoReplyConfig = {
      ...DEFAULT_AUTOREPLY_CONFIG,
      ...prev,
      ...(req.body?.autoreply ?? req.body ?? {}),
    };
    db.db
      .prepare('UPDATE indiamart_accounts SET autoreply_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(next), new Date().toISOString(), acct.id);
    res.json({ ok: true, autoreply: next });
  });

  router.get('/autopick/counters', requireAuth, async (req: AuthedRequest, res) => {
    const userId = req.user!.id;
    let acct = db.getActiveAccount(userId);
    const rows = db.db
      .prepare(
        'SELECT status, COUNT(*) AS cnt FROM leads WHERE user_id = ? AND (? IS NULL OR account_id = ?) GROUP BY status'
      )
      .all(userId, acct?.id ?? null, acct?.id ?? null) as Array<{ status: string; cnt: number }>;

    const counts: Record<string, number> = {
      incoming: 0,
      bought: 0,
      dry_run: 0,
      rejected: 0,
      interested: 0,
      manual: 0,
      failed: 0,
    };
    for (const r of rows) counts[r.status] = r.cnt;
    if (
      acct &&
      process.env.VERIFY_INDIAMART_LIVE === '1' &&
      (acct.balance_details_json === '{}' || req.query.refresh === '1')
    ) {
      try {
        await coordinator.refreshBalanceForUser(userId);
        acct = db.getActiveAccount(userId);
      } catch {
        // keep stored balance
      }
    }

    const user = req.user!;
    const subLimit = Number(user.subscription_lead_limit ?? 0) || 0;
    const dailyLimit = Number(user.daily_lead_limit ?? 0) || 0;
    const leadStats = db.getUserLeadStats(user.id, user.subscription_started_at ?? null);
    res.json({
      counts,
      clicks_done: acct?.clicks_done ?? 0,
      click_limit: acct?.click_limit ?? 0,
      balance: acct?.balance ?? 0,
      exportBalance: acct?.export_balance ?? 0,
      weeklyLapsable: acct?.weekly_balance_lapsable ?? 0,
      balanceDetails: acct ? JSON.parse(acct.balance_details_json || '{}') : null,
      safeDryRun: coordinator.getSafeDryRun(),
      subscription_lead_limit: subLimit,
      daily_lead_limit: dailyLimit,
      lead_capture_paused: Boolean(user.lead_capture_paused),
      filters_locked: Boolean(user.filters_locked),
      leadStats: {
        ...leadStats,
        remainingSubscriptionLeads:
          subLimit > 0 ? Math.max(0, subLimit - leadStats.leadsSubscription) : null,
      },
    });
  });

  router.post('/autopick/refresh-balance', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const details = await coordinator.refreshBalanceForUser(req.user!.id);
      if (!details) {
        res.status(400).json({ ok: false, error: 'Connect an IndiaMART account first' });
        return;
      }
      res.json({ ok: true, details });
    } catch (err) {
      res.status(502).json({ ok: false, error: String(err) });
    }
  });

  router.get(
    '/autopick/live-leads',
    requireAuth,
    requireActiveSubscription,
    (req: AuthedRequest, res) => {
      const lastCursorA = Number(req.query.lastCursorA ?? 0) || 0;
      const lastCursorB = Number(req.query.lastCursorB ?? 0) || 0;
      const activeAcctId = db.getActiveAccount(req.user!.id)?.id ?? null;
      const foreignOnly = isForeignOnlySettings(db.getEffectiveUserSettings(req.user!.id));

      const leads = db.db
        .prepare(
          foreignOnly
            ? `SELECT * FROM leads
               WHERE user_id = ? AND (? IS NULL OR account_id = ?)
                 AND LOWER(TRIM(country)) NOT IN ('india', 'in')
                 AND (cursor_a > ? OR (cursor_a = ? AND cursor_b > ?))
               ORDER BY cursor_a ASC, cursor_b ASC
               LIMIT 100`
            : `SELECT * FROM leads
               WHERE user_id = ? AND (? IS NULL OR account_id = ?)
                 AND (cursor_a > ? OR (cursor_a = ? AND cursor_b > ?))
               ORDER BY cursor_a ASC, cursor_b ASC
               LIMIT 100`
        )
        .all(req.user!.id, activeAcctId, activeAcctId, lastCursorA, lastCursorA, lastCursorB) as unknown as LeadRecordRow[];

      const maxA = leads.reduce((acc, l) => Math.max(acc, l.cursor_a), lastCursorA);
      const maxB = leads.reduce((acc, l) => Math.max(acc, l.cursor_b), lastCursorB);

      res.json({
        leads,
        lastCursorA: maxA,
        lastCursorB: maxB,
      });
    }
  );

  router.get('/autopick/lead-history', requireAuth, (req: AuthedRequest, res) => {
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 25) || 25));
    const offset = (page - 1) * limit;
    const activeAcctId = db.getActiveAccount(req.user!.id)?.id ?? null;

    const leads = db.db
      .prepare(
        'SELECT * FROM leads WHERE user_id = ? AND (? IS NULL OR account_id = ?) ORDER BY cursor_a DESC LIMIT ? OFFSET ?'
      )
      .all(req.user!.id, activeAcctId, activeAcctId, limit, offset) as unknown as LeadRecordRow[];

    const totalRow = db.db
      .prepare('SELECT COUNT(*) AS total FROM leads WHERE user_id = ? AND (? IS NULL OR account_id = ?)')
      .get(req.user!.id, activeAcctId, activeAcctId) as { total: number };

    res.json({
      leads,
      page,
      limit,
      total: totalRow?.total ?? 0,
      hasMore: offset + leads.length < (totalRow?.total ?? 0),
    });
  });

  router.get('/autopick/leads-by-day', requireAuth, (req: AuthedRequest, res) => {
    const activeAcctId = db.getActiveAccount(req.user!.id)?.id ?? null;
    const days = db.db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day,
                COUNT(*) AS total,
                SUM(CASE WHEN status = 'bought' THEN 1 ELSE 0 END) AS bought,
                SUM(CASE WHEN status = 'dry_run' THEN 1 ELSE 0 END) AS dry_run,
                SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
         FROM leads
         WHERE user_id = ? AND (? IS NULL OR account_id = ?)
         GROUP BY day
         ORDER BY day DESC
         LIMIT 30`
      )
      .all(req.user!.id, activeAcctId, activeAcctId);
    res.json({ days });
  });

  const makeStatusRoute = (routePath: string, statusFilter: string) => {
    router.get(routePath, requireAuth, (req: AuthedRequest, res) => {
      const activeAcctId = db.getActiveAccount(req.user!.id)?.id ?? null;
      const leads = db.db
        .prepare(
          'SELECT * FROM leads WHERE user_id = ? AND (? IS NULL OR account_id = ?) AND status = ? ORDER BY cursor_a DESC LIMIT 100'
        )
        .all(req.user!.id, activeAcctId, activeAcctId, statusFilter);
      res.json({ leads });
    });
  };

  makeStatusRoute('/autopick/rejected-leads', 'rejected');
  makeStatusRoute('/autopick/interested-leads', 'interested');
  makeStatusRoute('/autopick/manual-leads', 'manual');

  router.post('/autopick/leads/:id/mark', requireAuth, (req: AuthedRequest, res) => {
    const status = String(req.body?.status ?? '');
    if (!['interested', 'manual', 'rejected'].includes(status)) {
      res.status(400).json({ error: 'Invalid status mark' });
      return;
    }
    const leadId = String(req.params.id);
    const { cursorA, cursorB } = db.nextLeadCursors();
    db.db
      .prepare('UPDATE leads SET status = ?, cursor_a = ?, cursor_b = ? WHERE id = ? AND user_id = ?')
      .run(status, cursorA, cursorB, leadId, req.user!.id);
    const updated = db.db
      .prepare('SELECT * FROM leads WHERE id = ? AND user_id = ?')
      .get(leadId, req.user!.id);
    if (updated) {
      sockets.emitToUser(req.user!.id, 'monitor-lead', updated);
    }
    res.json({ ok: true, lead: updated });
  });

  router.get('/indiamart/subscriptions', requireAuth, (req: AuthedRequest, res) => {
    const acct = db.getActiveAccount(req.user!.id);
    const u = req.user!;
    const stats = db.getUserLeadStats(u.id, u.subscription_started_at ?? null);
    const subLimit = Number(u.subscription_lead_limit ?? 0) || 0;
    res.json({
      subscriptions: [
        {
          id: u.plan ?? 'sub-commercial',
          plan: u.plan ?? 'LeadBridge Commercial Plan',
          duration: u.subscription_duration ?? '1m',
          status: u.subscription_status,
          subscriptionLeadLimit: subLimit,
          leadsUsedInSubscription: stats.leadsSubscription,
          remainingSubscriptionLeads:
            subLimit > 0 ? Math.max(0, subLimit - stats.leadsSubscription) : null,
          weeklyAllowance: acct?.click_limit ?? 0,
          remainingBalance: acct?.balance ?? 0,
          exportBalance: acct?.export_balance ?? 0,
          renewsAt: u.subscription_expires_at ?? new Date(Date.now() + 30 * 86_400_000).toISOString(),
        },
      ],
    });
  });

  router.get('/indiamart/accounts-live-status', requireAuth, (req: AuthedRequest, res) => {
    const accounts = db.db
      .prepare(
        'SELECT id, glid, account_name, owner_name, status, balance, export_balance, clicks_done, click_limit, last_verified_at FROM indiamart_accounts WHERE user_id = ? ORDER BY updated_at DESC'
      )
      .all(req.user!.id);
    res.json({
      accounts,
      devices: coordinator.getConnectedDevices(req.user!.id),
      safeDryRun: coordinator.getSafeDryRun(),
    });
  });

  router.post(
    '/autopick/poll-live',
    requireAuth,
    requireActiveSubscription,
    async (req: AuthedRequest, res) => {
      try {
        const allowance = coordinator.evaluateUserLeadAllowance(req.user!.id);
        if (!allowance.allowed) {
          res.status(403).json({
            ok: false,
            fetchedCount: 0,
            code: allowance.code ?? 'PAUSED_BY_ADMIN',
            message: allowance.reason ?? 'Lead capture paused by admin or subscription quota reached.',
          });
          return;
        }
        const result = await coordinator.pollLiveIndiaMartForUser(req.user!.id);
        res.status(result.ok ? 200 : 400).json(result);
      } catch (err) {
        res.status(502).json({ ok: false, fetchedCount: 0, message: String(err) });
      }
    }
  );

  router.post(
    '/dev/simulate-lead',
    requireAuth,
    requireActiveSubscription,
    async (req: AuthedRequest, res) => {
      if (!areDevDemoToolsEnabled(firebase)) {
        res.status(403).json({
          error: 'Lead simulator is disabled in commercial mode.',
          code: 'DEV_TOOLS_DISABLED',
        });
        return;
      }
      try {
        const acct = db.getActiveAccount(req.user!.id);
        if (!acct) {
          res.status(400).json({
            error: 'Connect an IndiaMART account (or paste test cookies) before simulating leads',
          });
          return;
        }
        const customLead = req.body?.lead;
        const lead = customLead?.ETO_OFR_ID ? customLead : coordinator.generateDemoLead();
        const result = await coordinator.dispatchLeadForUser(req.user!.id, lead, {
          kw: req.body?.kw ?? 'hydraulic',
          forceDryRun: req.body?.dry_run,
        });
        res.json({ ok: true, lead, ...result });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    }
  );

  return router;
}
