/**
 * IndiaMART Gateway "Box" Coordinator (`im-coordinator`):
 * - Upgrades `/gateway/connect` WebSocket sessions with Bearer token verification
 * - Wraps each connection in Yamux server multiplexer
 * - Opens `OpenFrame::Proc` stream to push Assign/Settings/Cookies/Counts/Buy frames
 * - Receives `FromDevice` telemetry, persists outcomes to SQLite, broadcasts Socket.IO updates
 * - Provides `openTunnelConnect(sid, host, port)` over `OpenFrame::Connect`
 */
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type net from 'node:net';
import { createWebSocketStream, WebSocketServer } from 'ws';
import type {
  GatewayDeviceRow,
  IndiaMartAccountRow,
  IndiaMartBalanceDetails,
  LocalDatabase,
} from '../db.js';
import { DEFAULT_FILTER_SETTINGS } from '../db.js';
import {
  FrameReader,
  type FilterSettings,
  type FromDevice,
  type IndiaMartLead,
  type OpenAck,
  type OpenFrame,
  type PortalCookie,
  type ToDevice,
  readSingleFrame,
  writeFrame,
} from '../yamux/frames.js';
import { YamuxSession, type YamuxStream } from '../yamux/session.js';
import { extractImIssCookieValue, IndiaMartXmppClient } from './im-xmpp.js';
import type { LiveSocketHub } from './socket.js';
import {
  isCloudArmor403,
  normalizeFetchResponse,
  tunnelHttpsRequest,
  type MinimalFetchInit,
  type MinimalHttpResponse,
} from './tunnel-http.js';

export { isCloudArmor403 };
export type IndiaMartHttpFetch = (
  url: string,
  init?: MinimalFetchInit
) => Promise<MinimalHttpResponse>;

interface ActiveGatewaySession {
  sid: string;
  userId: string;
  accountId: string | null;
  epoch: number;
  yamux: YamuxSession;
  procStream: YamuxStream | null;
  pingTimer: NodeJS.Timeout | null;
  latencyMs: number | null;
  connectedAt: string;
  lastProcRxAtMs: number;
  procWriteChain: Promise<void>;
  procWriteInFlight: number;
  cycles: number;
  pickupCount: number;
}

export type IndiaMartFeedPref = 'recent' | 'relevant' | 'foreign' | 'catalog';

export interface LiveFetchOptions {
  start?: number;
  end?: number;
  inbox?: '' | 'P';
  locPref?: string;
  recentFeedMode?: 'all' | 'recommended';
}

export interface PollScheduleOptions {
  recentFeedMode?: 'all' | 'recommended';
  catalogView?: boolean;
  skipForeign?: boolean;
  skipDomestic?: boolean;
  includeIndia?: boolean;
}

export interface PollTaskSpec {
  pref: IndiaMartFeedPref;
  fetchOpts?: LiveFetchOptions;
}

/**
 * Builds the 1-request-per-tick background JSON polling schedule tailored to
 * the seller's active IndiaMART `loc_pref` (`3` = Foreign/Export) and configured
 * filters so Export, Recent All Locations, and Catalog Views are covered cleanly.
 */
export function buildBackgroundPollSchedule(
  locPref: string,
  options: PollScheduleOptions = {}
): PollTaskSpec[] {
  const recentFeedMode = options.recentFeedMode === 'recommended' ? 'recommended' : 'all';
  const catalogView = options.catalogView !== false;
  const skipForeign = Boolean(options.skipForeign);
  const skipDomestic = Boolean(options.skipDomestic);
  const includeIndia = options.includeIndia !== false;

  const recentTask: PollTaskSpec = {
    pref: 'recent',
    fetchOpts: { start: 1, end: 20, inbox: '', recentFeedMode },
  };
  const foreignTask: PollTaskSpec = {
    pref: 'foreign',
    fetchOpts: { start: 1, end: 20, inbox: '', recentFeedMode },
  };
  const catalogTask: PollTaskSpec = {
    pref: 'catalog',
    fetchOpts: { start: 1, end: 20, inbox: '', recentFeedMode },
  };
  const foreignCatalogTask: PollTaskSpec = {
    pref: 'catalog',
    fetchOpts: { start: 1, end: 20, inbox: '', recentFeedMode, locPref: '3' },
  };
  const foreignRelevantTask: PollTaskSpec = {
    pref: 'foreign',
    fetchOpts: { start: 1, end: 20, inbox: 'P', recentFeedMode },
  };
  const relevantTask: PollTaskSpec = {
    pref: 'relevant',
    fetchOpts: { start: 1, end: 20, inbox: 'P', recentFeedMode },
  };

  if (skipForeign) {
    return catalogView
      ? [recentTask, recentTask, catalogTask, recentTask, recentTask, relevantTask]
      : [recentTask, recentTask, relevantTask];
  }

  // When the user explicitly excludes India (`skipDomestic` or `countries` has no India),
  // stay strictly on export/foreign feeds so India leads never pollute polling or crowd out exports.
  if (skipDomestic || !includeIndia) {
    return catalogView
      ? [foreignTask, foreignTask, foreignCatalogTask, foreignTask, foreignRelevantTask]
      : [foreignTask, foreignTask, foreignRelevantTask];
  }

  if (recentFeedMode === 'recommended') {
    if (locPref.trim() === '3') {
      return catalogView
        ? [foreignTask, foreignTask, recentTask, foreignTask, catalogTask, relevantTask]
        : [foreignTask, recentTask, foreignTask, foreignTask, relevantTask, foreignTask];
    }
    return catalogView
      ? [recentTask, foreignTask, catalogTask, recentTask, foreignTask, relevantTask]
      : [recentTask, foreignTask, recentTask, foreignTask, recentTask, foreignTask, relevantTask];
  }

  if (locPref.trim() === '3') {
    return catalogView
      ? [foreignTask, recentTask, foreignTask, catalogTask, foreignTask, recentTask]
      : [foreignTask, recentTask, foreignTask];
  }

  return catalogView
    ? [recentTask, foreignTask, recentTask, catalogTask, recentTask, foreignTask]
    : [recentTask, foreignTask, recentTask, foreignTask];
}

export type LiveHtmlFetcher = (
  pref: IndiaMartFeedPref,
  cookieHeader: string,
  opts?: LiveFetchOptions
) => Promise<{
  status: number;
  location?: string;
  retryAfterHeader?: string | null;
  setCookies?: string[];
  html: string;
}>;

interface AccountRateLimitState {
  untilMs: number;
  retryAfterSeconds: number;
  lastNotifiedAt?: number;
}

interface AdaptivePollState {
  extraDelayMs: number;
  nextAllowedAtMs: number;
  consecutive429: number;
  successStreak: number;
}

export class ImCoordinator {
  private readonly wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  private readonly sessions = new Map<string, ActiveGatewaySession>();
  private readonly safeDryRun: boolean;
  private readonly pingIntervalMs: number;
  private readonly autoPollIntervalMs: number;
  private readonly enableXmpp: boolean;
  private readonly usesRealIndiaMartHttp: boolean;
  private readonly liveHtmlFetcher: LiveHtmlFetcher;
  private readonly pollingUsers = new Set<string>();
  private readonly lastBalanceSyncByUser = new Map<string, number>();
  private readonly lastSessionRefreshByAccount = new Map<string, number>();
  private readonly lastUserDetAttemptByAccount = new Map<string, number>();
  private readonly rateLimitByAccount = new Map<string, AccountRateLimitState>();
  private readonly adaptivePollByAccount = new Map<string, AdaptivePollState>();
  private readonly accountPollTickById = new Map<string, number>();
  private readonly emptyCatalogStreakByAccount = new Map<string, number>();
  private readonly lastCatalogPollTickByAccount = new Map<string, number>();
  private readonly emptyForeignRelevantStreakByAccount = new Map<string, number>();
  private readonly lastForeignRelevantPollTickByAccount = new Map<string, number>();
  private readonly pendingCatchupPageByAccountFeed = new Map<string, number>();
  private readonly lastForeignPollAtByAccount = new Map<string, number>();
  private readonly initialPollDoneByAccount = new Set<string>();
  private readonly lastManualPollByAccount = new Map<string, number>();
  private readonly cloudArmorBlockByAccount = new Map<string, number>();
  private readonly lastPollDiagByUser = new Map<
    string,
    {
      ts: string;
      background: boolean;
      tasks: Array<{ pref: string; inbox?: string; start?: number; end?: number; locPref?: string; status?: number; count?: number }>;
      ok: boolean;
      fetchedCount: number;
      newCount: number;
      message: string;
    }
  >();
  private directCloudArmorBlockedUntilMs = 0;
  private readonly xmppByUser = new Map<string, IndiaMartXmppClient>();
  private pollTick = 0;
  private autoPollTimer: NodeJS.Timeout | null = null;
  private startupPollTimer: NodeJS.Timeout | null = null;
  private epochCounter = Math.floor(Date.now() / 1000);
  private shuttingDown = false;

  constructor(
    private readonly db: LocalDatabase,
    private readonly sockets: LiveSocketHub,
    opts?: {
      safeDryRun?: boolean;
      pingIntervalMs?: number;
      autoPollIntervalMs?: number;
      enableXmpp?: boolean;
      liveHtmlFetcher?: LiveHtmlFetcher;
    }
  ) {
    this.safeDryRun = opts?.safeDryRun ?? (process.env.SAFE_DRY_RUN !== '0');
    this.pingIntervalMs = Math.max(
      1000,
      opts?.pingIntervalMs ?? Number(process.env.LM_LINK_PING_MS || 15_000)
    );
    const defaultPollMs =
      process.env.VERIFY_INDIAMART_LIVE === '1'
        ? Math.max(4_000, Number(process.env.IM_POLL_INTERVAL_MS || 8_500))
        : 0;
    this.autoPollIntervalMs = opts?.autoPollIntervalMs ?? defaultPollMs;
    this.enableXmpp =
      opts?.enableXmpp ??
      (process.env.VERIFY_INDIAMART_LIVE === '1' && process.env.IM_DISABLE_XMPP !== '1');
    this.usesRealIndiaMartHttp =
      !opts?.liveHtmlFetcher && process.env.VERIFY_INDIAMART_LIVE === '1';
    this.liveHtmlFetcher = opts?.liveHtmlFetcher ?? defaultIndiaMartFetcher;

    if (this.enableXmpp) {
      const xmppBoot = setTimeout(() => this.ensureXmppForAllActiveUsers(), 800);
      xmppBoot.unref?.();
    }

    if (this.autoPollIntervalMs > 0) {
      this.startupPollTimer = setTimeout(() => {
        void this.pollAllActiveUsers().catch(() => {});
      }, Math.min(1200, this.autoPollIntervalMs));
      this.startupPollTimer.unref?.();

      this.autoPollTimer = setInterval(() => {
        void this.pollAllActiveUsers().catch(() => {});
      }, this.autoPollIntervalMs);
      this.autoPollTimer.unref?.();
    }
  }

  shutdown(): void {
    this.shuttingDown = true;
    if (this.startupPollTimer) {
      clearTimeout(this.startupPollTimer);
      this.startupPollTimer = null;
    }
    if (this.autoPollTimer) {
      clearInterval(this.autoPollTimer);
      this.autoPollTimer = null;
    }
    for (const client of this.xmppByUser.values()) {
      client.stop();
    }
    this.xmppByUser.clear();
    for (const session of this.sessions.values()) {
      if (session.pingTimer) clearInterval(session.pingTimer);
      session.yamux.goAway();
    }
    this.sessions.clear();
    this.wss.close();
  }

  getSafeDryRun(): boolean {
    return this.safeDryRun;
  }

  private isCommercialModeActive(): boolean {
    return (
      (process.env.COMMERCIAL_MODE === '1' || Boolean(process.env.FIREBASE_WEB_API_KEY)) &&
      process.env.ALLOW_LOCAL_DEMO !== '1'
    );
  }

  stopXmppForUser(userId: string): void {
    const xmpp = this.xmppByUser.get(userId);
    if (xmpp) {
      xmpp.stop();
      this.xmppByUser.delete(userId);
    }
  }

  disconnectUser(userId: string, reason = 'USER_UNACTIVATED'): void {
    const xmpp = this.xmppByUser.get(userId);
    if (xmpp) {
      xmpp.stop();
      this.xmppByUser.delete(userId);
    }
    let closedCount = 0;
    for (const [sid, session] of this.sessions.entries()) {
      if (session.userId === userId) {
        if (session.pingTimer) clearInterval(session.pingTimer);
        try {
          session.yamux.goAway();
        } catch {
          // ignore close error
        }
        this.sessions.delete(sid);
        closedCount += 1;
      }
    }
    if (closedCount > 0) {
      this.db.recordGatewayEvent({
        userId,
        direction: 'mux',
        frameType: 'AdminDisconnect',
        summary: `Disconnected ${closedCount} gateway session(s): ${reason}`,
        payload: { reason, closedCount },
      });
    }
    this.emitDeviceList(userId);
  }

  evaluateUserLeadAllowance(userId: string): {
    allowed: boolean;
    code?: string;
    reason?: string;
    remainingLeads?: number | null;
  } {
    const user = this.db.getUserByUidOrId(userId);
    if (!user || user.subscription_status !== 'active') {
      return { allowed: false, code: 'USER_UNACTIVATED', reason: 'User is unactivated' };
    }
    if (user.subscription_expires_at) {
      const expMs = Date.parse(user.subscription_expires_at);
      if (Number.isFinite(expMs) && expMs <= Date.now()) {
        this.db.updateUserSubscription(user.id, {
          subscription_status: 'inactive',
          plan: user.plan ?? 'expired',
          gateway_disabled: true,
          subscription_expires_at: user.subscription_expires_at,
        });
        return { allowed: false, code: 'SUBSCRIPTION_EXPIRED', reason: 'Subscription expired' };
      }
    }
    if (Boolean(user.gateway_disabled) || Boolean(user.lead_capture_paused)) {
      return { allowed: false, code: 'PAUSED_BY_ADMIN', reason: 'Lead capture paused by admin' };
    }

    const stats = this.db.getUserLeadStats(user.id, user.subscription_started_at ?? null);
    const subLimit = Number(user.subscription_lead_limit ?? 0) || 0;
    const dailyLimit = Number(user.daily_lead_limit ?? 0) || 0;

    let remainingLeads: number | null = null;
    if (subLimit > 0) {
      const remSub = Math.max(0, subLimit - stats.leadsSubscription);
      remainingLeads = remSub;
      if (remSub <= 0) {
        return {
          allowed: false,
          code: 'SUBSCRIPTION_QUOTA_REACHED',
          reason: `Subscription lead limit reached (${stats.leadsSubscription}/${subLimit} leads)`,
          remainingLeads: 0,
        };
      }
    }
    if (dailyLimit > 0) {
      const remDaily = Math.max(0, dailyLimit - stats.leads1d);
      remainingLeads = remainingLeads === null ? remDaily : Math.min(remainingLeads, remDaily);
      if (remDaily <= 0) {
        return {
          allowed: false,
          code: 'DAILY_QUOTA_REACHED',
          reason: `Daily admin lead cap reached (${stats.leads1d}/${dailyLimit} leads today)`,
          remainingLeads: 0,
        };
      }
    }
    return { allowed: true, remainingLeads };
  }

  private computeEffectiveCounts(userId: string, acctRow?: IndiaMartAccountRow): {
    clicks_done: number;
    click_limit: number;
  } {
    const clicksDone = acctRow?.clicks_done ?? 0;
    const imLimit = acctRow?.click_limit ?? 25;
    const allowance = this.evaluateUserLeadAllowance(userId);
    if (!allowance.allowed) {
      const blocked = Math.max(1, clicksDone);
      return { clicks_done: blocked, click_limit: blocked };
    }
    if (allowance.remainingLeads !== null && allowance.remainingLeads !== undefined) {
      const imRemaining = imLimit > 0 ? Math.max(0, imLimit - clicksDone) : Infinity;
      const cappedRemaining = Math.min(imRemaining, Math.max(0, allowance.remainingLeads));
      return {
        clicks_done: clicksDone,
        click_limit: Math.max(1, clicksDone + cappedRemaining),
      };
    }
    return { clicks_done: clicksDone, click_limit: imLimit };
  }

  handleUpgrade(req: IncomingMessage, socket: net.Socket, head: Buffer): void {
    const authHeader = req.headers.authorization ?? '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!bearer) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const device = this.db.db
      .prepare('SELECT * FROM gateway_devices WHERE gateway_token = ? AND paired = 1')
      .get(bearer) as GatewayDeviceRow | undefined;

    if (!device) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const user = this.db.db
      .prepare('SELECT subscription_status, gateway_disabled FROM users WHERE id = ?')
      .get(device.user_id) as { subscription_status: string; gateway_disabled: number } | undefined;
    if (!user || user.subscription_status !== 'active' || user.gateway_disabled) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => {});
      socket.setNoDelay?.(true);
      const wsStream = createWebSocketStream(ws);
      wsStream.on('error', () => {});
      const yamux = new YamuxSession(wsStream, { isServer: true });
      yamux.on('error', () => {});
      this.registerSession(device, yamux);
    });
  }

  private registerSession(device: GatewayDeviceRow, yamux: YamuxSession): void {
    const previous = this.sessions.get(device.sid);
    if (previous) {
      if (previous.pingTimer) clearInterval(previous.pingTimer);
      previous.yamux.goAway();
      this.sessions.delete(device.sid);
    }

    const activeAcct = this.db.getActiveAccount(device.user_id);
    const epoch = ++this.epochCounter;
    const session: ActiveGatewaySession = {
      sid: device.sid,
      userId: device.user_id,
      accountId: activeAcct?.glid ?? device.account_id,
      epoch,
      yamux,
      procStream: null,
      pingTimer: null,
      latencyMs: null,
      connectedAt: new Date().toISOString(),
      lastProcRxAtMs: Date.now(),
      procWriteChain: Promise.resolve(),
      procWriteInFlight: 0,
      cycles: 0,
      pickupCount: 0,
    };

    this.sessions.set(device.sid, session);
    this.db.db
      .prepare('UPDATE gateway_devices SET last_seen_at = ? WHERE sid = ?')
      .run(session.connectedAt, device.sid);

    this.db.recordGatewayEvent({
      userId: device.user_id,
      accountId: session.accountId,
      sid: device.sid,
      direction: 'mux',
      frameType: 'YamuxConnected',
      summary: `Yamux tunnel connected (epoch ${epoch})`,
      payload: { sid: device.sid, epoch },
    });

    this.emitDeviceList(device.user_id);

    // Periodic Yamux Ping heartbeat + stalled procStream watchdog
    session.pingTimer = setInterval(async () => {
      if (yamux.closed) return;
      const stallMs = Math.max(65_000, this.pingIntervalMs * 4);
      if (
        this.usesRealIndiaMartHttp &&
        session.procStream &&
        Date.now() - session.lastProcRxAtMs > stallMs
      ) {
        const silentSec = Math.round((Date.now() - session.lastProcRxAtMs) / 1000);
        this.db.recordGatewayEvent({
          userId: device.user_id,
          accountId: session.accountId,
          sid: device.sid,
          direction: 'mux',
          frameType: 'ProcStalled',
          summary: `No proc telemetry for ${silentSec}s — resetting tunnel`,
          payload: { sid: device.sid, epoch: session.epoch, silentSec },
        });
        this.sockets.emitToUser(device.user_id, 'autopick-telemetry', {
          running: Boolean(this.xmppByUser.get(device.user_id)?.isOnline()),
          syncing: false,
          log: `Gateway proc stream stalled (${silentSec}s silent) — resetting tunnel for recovery`,
          ts: new Date().toISOString(),
        });
        yamux.goAway();
        return;
      }
      try {
        const rtt = await yamux.ping();
        session.latencyMs = rtt;
        this.sockets.emitToUser(device.user_id, 'live:ping', {
          sid: device.sid,
          latencyMs: rtt,
          ts: new Date().toISOString(),
        });
      } catch {
        // Closed session handled by close event
      }
    }, this.pingIntervalMs);
    session.pingTimer.unref();

    yamux.on('close', () => {
      if (session.pingTimer) clearInterval(session.pingTimer);
      if (this.sessions.get(device.sid) === session) {
        this.sessions.delete(device.sid);
      }
      if (this.shuttingDown) return;
      this.db.recordGatewayEvent({
        userId: device.user_id,
        accountId: session.accountId,
        sid: device.sid,
        direction: 'mux',
        frameType: 'YamuxClosed',
        summary: 'Yamux tunnel disconnected',
        payload: { sid: device.sid },
      });
      this.emitDeviceList(device.user_id);
    });

    // Open dedicated Proc stream immediately
    this.openProcStream(session).catch((err) => {
      this.db.recordGatewayEvent({
        userId: device.user_id,
        accountId: session.accountId,
        sid: device.sid,
        direction: 'mux',
        frameType: 'ProcError',
        summary: String(err),
        payload: { error: String(err) },
      });
    });
  }

  private writeProcFrame(session: ActiveGatewaySession, frame: ToDevice | OpenFrame): Promise<void> {
    if (session.procWriteInFlight === 0) {
      const stream = session.procStream;
      if (!stream || session.yamux.closed) {
        return Promise.reject(new Error('Gateway proc stream is not active'));
      }
      session.procWriteInFlight += 1;
      const direct = writeFrame(stream, frame).finally(() => {
        session.procWriteInFlight = Math.max(0, session.procWriteInFlight - 1);
      });
      session.procWriteChain = direct.catch(() => {});
      return direct;
    }
    session.procWriteInFlight += 1;
    const next = session.procWriteChain
      .then(async () => {
        const stream = session.procStream;
        if (!stream || session.yamux.closed) {
          throw new Error('Gateway proc stream is not active');
        }
        await writeFrame(stream, frame);
      })
      .finally(() => {
        session.procWriteInFlight = Math.max(0, session.procWriteInFlight - 1);
      });
    session.procWriteChain = next.catch(() => {});
    return next;
  }

  private async openProcStream(session: ActiveGatewaySession): Promise<void> {
    const stream = session.yamux.openStream();
    stream.on('error', () => {});
    stream.on('close', () => {
      if (session.procStream === stream) {
        session.procStream = null;
      }
    });
    stream.on('end', () => {
      if (session.procStream === stream) {
        session.procStream = null;
      }
    });
    session.procStream = stream;
    session.lastProcRxAtMs = Date.now();
    const acct = session.accountId ?? 'unlinked';

    const openFrame: OpenFrame = {
      type: 'proc',
      acct,
      epoch: session.epoch,
    };
    await this.writeProcFrame(session, openFrame);

    const reader = new FrameReader();
    stream.on('data', (chunk: Buffer) => {
      try {
        const frames = reader.push(chunk) as FromDevice[];
        for (const frame of frames) {
          this.handleFromDevice(session, frame);
        }
      } catch (err) {
        this.db.recordGatewayEvent({
          userId: session.userId,
          accountId: session.accountId,
          sid: session.sid,
          direction: 'in',
          frameType: 'CodecError',
          summary: String(err),
          payload: { error: String(err) },
        });
      }
    });

    if (this.usesRealIndiaMartHttp) {
      const acctRow = this.db.getActiveAccount(session.userId);
      if (acctRow) {
        await this.ensureAccountCookiesFresh(session.userId, acctRow, {
          pushToGateways: false,
        }).catch(() => {});
      }
    }

    await this.syncAccountStateToSession(session);
    if (this.usesRealIndiaMartHttp) {
      const acctRow = this.db.getActiveAccount(session.userId);
      if (acctRow) {
        this.cloudArmorBlockByAccount.delete(acctRow.glid || acctRow.id);
        this.rateLimitByAccount.delete(acctRow.glid || acctRow.id);
        if (acctRow.balance_details_json === '{}') {
          void this.refreshBalanceForUser(session.userId).catch(() => {});
        }
        void this.pollLiveIndiaMartForUser(session.userId, { background: true }).catch(() => {});
      }
      void this.replayRecentIncomingLeads(session).catch(() => {});
    }
  }

  private async replayRecentIncomingLeads(session: ActiveGatewaySession): Promise<void> {
    const acctRow = this.db.getActiveAccount(session.userId);
    if (!acctRow || !session.procStream || session.yamux.closed) return;
    let autoAcquire = true;
    try {
      const b = acctRow.behavior_json ? JSON.parse(acctRow.behavior_json) : {};
      autoAcquire = Boolean(b?.autopilotRunning && b?.mode === 'auto');
    } catch {
      autoAcquire = false;
    }
    if (!autoAcquire) return;

    const cutoffIso = new Date(Date.now() - 90_000).toISOString();
    const pending = this.db.db
      .prepare(
        `SELECT raw_json FROM leads
         WHERE user_id = ? AND account_id = ? AND status = 'incoming' AND created_at >= ?
         ORDER BY cursor_a DESC
         LIMIT 25`
      )
      .all(session.userId, acctRow.id, cutoffIso) as Array<{ raw_json: string }>;

    for (const row of pending) {
      if (!session.procStream || session.yamux.closed) break;
      try {
        const parsed = JSON.parse(row.raw_json) as IndiaMartLead;
        if (parsed?.ETO_OFR_ID) {
          await this.dispatchLeadForUser(session.userId, parsed, {
            forceDryRun: this.safeDryRun,
            source: 'background',
          });
        }
      } catch {
        // Skip invalid historical JSON
      }
    }
  }

  private async persistUpdatedCookies(
    userId: string,
    accountId: string,
    nextCookies: PortalCookie[],
    opts?: { pushToGateways?: boolean }
  ): Promise<{ cookies: PortalCookie[]; changed: boolean }> {
    const freshRow = this.db.db
      .prepare('SELECT cookies_enc FROM indiamart_accounts WHERE id = ?')
      .get(accountId) as { cookies_enc: string } | undefined;
    const prevCookies = freshRow ? this.db.decryptCookies(freshRow.cookies_enc) : [];
    const { cookies: merged, changed } = mergePortalCookies(prevCookies, nextCookies);
    if (!changed) {
      return { cookies: prevCookies, changed: false };
    }

    const prevImIss = extractImIssCookieValue(prevCookies);
    const nextImIss = extractImIssCookieValue(merged);
    const now = new Date().toISOString();
    this.db.db
      .prepare('UPDATE indiamart_accounts SET cookies_enc = ?, updated_at = ? WHERE id = ?')
      .run(this.db.encryptCookies(merged), now, accountId);

    if (this.enableXmpp && nextImIss && nextImIss !== prevImIss) {
      this.ensureXmppForUser(userId);
    }

    if (opts?.pushToGateways !== false) {
      await this.syncAccountStateForUser(userId).catch(() => {});
    }
    return { cookies: merged, changed: true };
  }

  private async ensureAccountCookiesFresh(
    userId: string,
    acctRow: IndiaMartAccountRow,
    opts?: { forceSessionRefresh?: boolean; pushToGateways?: boolean }
  ): Promise<PortalCookie[]> {
    let cookies = this.db.decryptCookies(acctRow.cookies_enc);
    if (!this.usesRealIndiaMartHttp || cookies.length === 0) {
      return cookies;
    }

    let dirty = false;
    const now = Date.now();
    const rateLimitKey = acctRow.glid || acctRow.id;
    const activeCooldown = this.rateLimitByAccount.get(rateLimitKey);
    if (activeCooldown && activeCooldown.untilMs > now) {
      return cookies;
    }
    const lastRefresh = this.lastSessionRefreshByAccount.get(acctRow.id) ?? 0;

    if ((opts?.forceSessionRefresh || isImIssExpiringSoon(cookies)) && now - lastRefresh >= 120_000) {
      this.lastSessionRefreshByAccount.set(acctRow.id, now);
      try {
        const resp = await this.fetchIndiaMartForUser(
          userId,
          'https://seller.indiamart.com/bltxn/?pref=foreign',
          {
            headers: {
              Cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              Referer: 'https://seller.indiamart.com/',
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(10_000),
          }
        );
        if (resp.status === 429) {
          const waitHdr = Number(resp.headers.get('retry-after'));
          const waitSec = Number.isFinite(waitHdr) && waitHdr > 0 ? Math.ceil(waitHdr) : 300;
          this.rateLimitByAccount.set(rateLimitKey, {
            untilMs: Date.now() + (waitSec + 5) * 1000,
            retryAfterSeconds: waitSec,
          });
        }
        const updates = parseSetCookieStrings(getSetCookieList(resp.headers));
        if (updates.length > 0) {
          const res = mergePortalCookies(cookies, updates);
          cookies = res.cookies;
          dirty = dirty || res.changed;
        }
      } catch {
        // Non-fatal; continue with existing cookies
      }
    }

    const lastUserDet = this.lastUserDetAttemptByAccount.get(acctRow.id) ?? 0;
    if (!hasUserDetCookie(cookies) && now - lastUserDet >= 300_000) {
      this.lastUserDetAttemptByAccount.set(acctRow.id, now);
      try {
        const fetchedUserDet = await fetchUserDetCookies(acctRow.glid, cookies, (u, init) =>
          this.fetchIndiaMartForUser(userId, u, init)
        );
        if (fetchedUserDet.length > 0) {
          const res = mergePortalCookies(cookies, fetchedUserDet);
          cookies = res.cookies;
          dirty = dirty || res.changed;
        }
      } catch {
        // Non-fatal; continue with existing cookies
      }
    }

    if (dirty) {
      const persisted = await this.persistUpdatedCookies(userId, acctRow.id, cookies, {
        pushToGateways: opts?.pushToGateways,
      });
      cookies = persisted.cookies;
    }
    return cookies;
  }

  async syncAccountStateForUser(
    userId: string,
    opts?: { refreshGateway?: boolean }
  ): Promise<void> {
    if (this.enableXmpp) {
      this.ensureXmppForUser(userId);
    }
    for (const session of this.sessions.values()) {
      if (session.userId === userId && session.procStream && !session.yamux.closed) {
        const acct = this.db.getActiveAccount(userId);
        session.accountId = acct?.glid ?? session.accountId;
        await this.syncAccountStateToSession(session);
        if (opts?.refreshGateway) {
          try {
            const stream = session.yamux.openStream();
            stream.on('error', () => {});
            await writeFrame(stream, {
              type: 'update',
              reason: 'cookies_refreshed',
            } satisfies OpenFrame);
            stream.end();
          } catch {
            // Ignore transient stream errors during reconnect
          }
        }
      }
    }
  }

  private async syncAccountStateToSession(session: ActiveGatewaySession): Promise<void> {
    if (!session.procStream || session.yamux.closed) return;
    const acctRow = this.db.getActiveAccount(session.userId);
    const acct = acctRow?.glid ?? 'unlinked';
    session.accountId = acct;

    const counts = this.computeEffectiveCounts(session.userId, acctRow);
    const effectiveSettings = this.db.getEffectiveUserSettings(session.userId);
    const frames: ToDevice[] = [
      { type: 'assign', acct, epoch: session.epoch },
      {
        type: 'settings',
        acct,
        epoch: session.epoch,
        rules: effectiveSettings,
      },
      {
        type: 'cookies',
        acct,
        epoch: session.epoch,
        cookies: acctRow ? this.db.decryptCookies(acctRow.cookies_enc) : [],
      },
      {
        type: 'counts',
        acct,
        epoch: session.epoch,
        clicks_done: counts.clicks_done,
        click_limit: counts.click_limit,
      },
    ];

    for (const f of frames) {
      await this.writeProcFrame(session, f);
      this.db.recordGatewayEvent({
        userId: session.userId,
        accountId: acct,
        sid: session.sid,
        direction: 'out',
        frameType: `ToDevice::${f.type}`,
        summary: `Pushed ${f.type} (epoch ${session.epoch})`,
        payload: f.type === 'cookies' ? { type: 'cookies', count: f.cookies.length } : f,
      });
    }
  }

  private handleFromDevice(session: ActiveGatewaySession, msg: FromDevice): void {
    session.lastProcRxAtMs = Date.now();
    this.db.recordGatewayEvent({
      userId: session.userId,
      accountId: session.accountId,
      sid: session.sid,
      direction: 'in',
      frameType: `FromDevice::${msg.type}`,
      summary:
        msg.type === 'ev'
          ? `Lead ${msg.ofr_id} -> ${msg.d} (${msg.proc_ms}ms proc / ${msg.net_ms}ms net)`
          : `Received ${msg.type}`,
      procMs: msg.type === 'ev' ? msg.proc_ms : 0,
      netMs: msg.type === 'ev' ? msg.net_ms : 0,
      payload: msg,
    });

    if (msg.type === 'tick') {
      session.cycles += 1;
      this.sockets.emitToUser(session.userId, 'autopick-telemetry', {
        running: true,
        syncing: false,
        pickupCount: session.pickupCount,
        cycles: session.cycles,
        log: `Gateway tick (proc=${msg.proc}, net=${msg.net}, uptime=${msg.uptime_s}s)`,
        ts: new Date().toISOString(),
      });
      return;
    }

    if (msg.type === 'ev') {
      const acctRow = this.db.getActiveAccount(session.userId);
      if (!acctRow) return;

      const existing = this.db.db
        .prepare('SELECT raw_json FROM leads WHERE user_id = ? AND account_id = ? AND ofr_id = ?')
        .get(session.userId, acctRow.id, msg.ofr_id) as { raw_json: string } | undefined;

      if (existing) {
        const parsedLead = JSON.parse(existing.raw_json) as IndiaMartLead;
        const mappedStatus =
          msg.outcome === 'bought'
            ? 'bought'
            : msg.outcome === 'rejected'
              ? 'rejected'
              : msg.outcome === 'dry_run'
                ? 'dry_run'
                : 'failed';

        const updated = this.db.upsertLead({
          userId: session.userId,
          accountId: acctRow.id,
          lead: parsedLead,
          status: mappedStatus,
          rejectionReason: msg.reason ?? (mappedStatus === 'failed' ? msg.d : null),
          buyerName: msg.buyer?.GLUSR_NAME ?? null,
          buyerMobile: msg.buyer?.GLUSR_USR_PH_MOBILE ?? msg.buyer?.GLUSR_MOBILE ?? null,
          buyerEmail: msg.buyer?.GLUSR_USR_EMAIL ?? null,
        });

        if (msg.outcome === 'bought') {
          session.pickupCount += 1;
          this.db.db
            .prepare(
              'UPDATE indiamart_accounts SET clicks_done = clicks_done + 1, balance = MAX(0, balance - 1), updated_at = ? WHERE id = ?'
            )
            .run(new Date().toISOString(), acctRow.id);

          const refreshed = this.db.getActiveAccount(session.userId);
          const counts = this.computeEffectiveCounts(session.userId, refreshed);
          this.sockets.emitToUser(session.userId, 'balance-update', {
            accountId: acctRow.id,
            balance: refreshed?.balance ?? 0,
            clicks_done: refreshed?.clicks_done ?? 0,
            click_limit: counts.click_limit,
          });
          if (session.procStream && !session.yamux.closed) {
            void writeFrame(session.procStream, {
              type: 'counts',
              acct: acctRow.glid,
              epoch: session.epoch,
              clicks_done: counts.clicks_done,
              click_limit: counts.click_limit,
            }).catch(() => {});
          }
        } else if (msg.outcome === 'session_expired' && acctRow.status !== 'reauth_required') {
          this.markAccountReauthRequired(
            session.userId,
            acctRow.id,
            acctRow.glid,
            `IndiaMART session expired during purchase (${msg.reason ?? 'session_expired'}) — please sign in again.`
          );
        } else if (
          msg.outcome === 'insufficient_balance' &&
          process.env.VERIFY_INDIAMART_LIVE === '1'
        ) {
          void this.refreshBalanceForUser(session.userId).catch(() => {});
        }

        this.sockets.emitToUser(session.userId, 'monitor-lead', updated);
        this.sockets.emitToUser(session.userId, 'autopick-telemetry', {
          running: true,
          syncing: false,
          pickupCount: session.pickupCount,
          cycles: session.cycles,
          log: `Lead ${msg.ofr_id}: ${msg.d}${msg.reason ? ` (${msg.reason})` : ''}`,
          ts: new Date().toISOString(),
        });
      }
    }
  }

  /**
   * Dispatches a lead into SQLite and (if a gateway is connected) pushes `ToDevice::Buy` over Yamux.
   */
  async dispatchLeadForUser(
    userId: string,
    lead: IndiaMartLead,
    opts?: { kw?: string; forceDryRun?: boolean; source?: 'xmpp' | 'background' | 'manual' }
  ): Promise<{ saved: unknown; pushedToGateway: boolean; dryRun: boolean; blockedReason?: string }> {
    if (this.isCommercialModeActive() && userId === 'usr-student-1') {
      throw new Error('Legacy demo account is disabled in commercial mode');
    }
    const acctRow = this.db.getActiveAccount(userId);
    if (!acctRow) {
      throw new Error('No IndiaMART account connected for this user');
    }

    const allowance = this.evaluateUserLeadAllowance(userId);
    const enrichedLead = enrichLeadBuyMetadata(lead, { source: opts?.source });
    const dryRun = opts?.forceDryRun ?? this.safeDryRun;
    if (!allowance.allowed) {
      const blocked = this.db.upsertLead({
        userId,
        accountId: acctRow.id,
        lead: enrichedLead,
        status: 'rejected',
        rejectionReason: allowance.reason ?? 'Lead capture blocked by subscription policy',
        matchedKeyword: opts?.kw ?? null,
      });
      this.sockets.emitToUser(userId, 'monitor-lead', blocked);
      this.sockets.emitToUser(userId, 'autopick-telemetry', {
        running: false,
        syncing: false,
        log: allowance.reason ?? 'Lead capture paused by admin/quota',
        ts: new Date().toISOString(),
      });
      return {
        saved: blocked,
        pushedToGateway: false,
        dryRun,
        blockedReason: allowance.reason,
      };
    }

    if (this.usesRealIndiaMartHttp) {
      const currentCookies = this.db.decryptCookies(acctRow.cookies_enc);
      if (isImIssExpiringSoon(currentCookies, Date.now(), 0)) {
        await this.ensureAccountCookiesFresh(userId, acctRow).catch(() => {});
      } else if (!hasUserDetCookie(currentCookies) || isImIssExpiringSoon(currentCookies)) {
        void this.ensureAccountCookiesFresh(userId, acctRow).catch(() => {});
      }
    }

    const activeSession = Array.from(this.sessions.values()).find(
      (s) => s.userId === userId && s.procStream && !s.yamux.closed
    );

    if (activeSession && activeSession.procStream) {
      const frame: ToDevice = {
        type: 'buy',
        acct: acctRow.glid,
        epoch: activeSession.epoch,
        lead: enrichedLead,
        kw: opts?.kw ?? null,
        kwid: null,
        country: enrichedLead.GLUSR_COUNTRY,
        dry_run: dryRun,
      };
      // Write ToDevice::buy onto the wire immediately BEFORE synchronous SQLite upsert so
      // network dispatch overlaps with persistence (saves ~4-32ms on 0-sec hot leads).
      const writePromise = this.writeProcFrame(activeSession, frame);
      writePromise.catch(() => {});
      const saved = this.db.upsertLead({
        userId,
        accountId: acctRow.id,
        lead: enrichedLead,
        status: 'incoming',
        matchedKeyword: opts?.kw ?? null,
      });
      await writePromise;
      this.sockets.emitToUser(userId, 'monitor-lead', saved);
      this.db.recordGatewayEvent({
        userId,
        accountId: acctRow.glid,
        sid: activeSession.sid,
        direction: 'out',
        frameType: 'ToDevice::buy',
        summary: `Dispatched lead ${enrichedLead.ETO_OFR_ID} (dry_run=${dryRun})`,
        payload: {
          ofr_id: enrichedLead.ETO_OFR_ID,
          title: enrichedLead.ETO_OFR_TITLE,
          dry_run: dryRun,
        },
      });
      return { saved, pushedToGateway: true, dryRun };
    }

    const saved = this.db.upsertLead({
      userId,
      accountId: acctRow.id,
      lead: enrichedLead,
      status: 'incoming',
      matchedKeyword: opts?.kw ?? null,
    });
    this.sockets.emitToUser(userId, 'monitor-lead', saved);
    return { saved, pushedToGateway: false, dryRun };
  }

  /**
   * Opens an allowlisted `OpenFrame::Connect` stream over a connected user's Yamux session.
   */
  async openTunnelConnect(sid: string, host: string, port: number): Promise<YamuxStream> {
    const session = this.sessions.get(sid);
    if (!session || session.yamux.closed) {
      throw new Error('Gateway device is not currently connected');
    }
    const stream = session.yamux.openStream();
    stream.on('error', () => {});
    await writeFrame(stream, { type: 'connect', host, port } satisfies OpenFrame);
    const ack = await readSingleFrame<OpenAck>(stream);
    if (!ack.ok) {
      stream.destroy();
      throw new Error(ack.error ?? 'Target rejected by gateway');
    }
    return stream;
  }

  hasConnectedGateway(userId: string): boolean {
    return this.getConnectedSessionForUser(userId) !== null;
  }

  getDebugSnapshotForUser(userId: string) {
    const acct = this.db.getActiveAccount(userId);
    const rateLimitKey = acct ? acct.glid || acct.id : '';
    const rl = rateLimitKey ? this.rateLimitByAccount.get(rateLimitKey) : undefined;
    const adaptive = rateLimitKey ? this.adaptivePollByAccount.get(rateLimitKey) : undefined;
    return {
      hasConnectedGateway: this.hasConnectedGateway(userId),
      xmppOnline: Boolean(this.xmppByUser.get(userId)?.isOnline()),
      pollingNow: this.pollingUsers.has(userId),
      accountStatus: acct?.status ?? null,
      glid: acct?.glid ?? null,
      balance: acct?.balance ?? null,
      exportBalance: acct?.export_balance ?? null,
      emptyCatalogStreak: acct ? (this.emptyCatalogStreakByAccount.get(acct.id) ?? 0) : 0,
      pendingRecentPage: acct ? (this.pendingCatchupPageByAccountFeed.get(`${acct.id}:recent`) ?? null) : null,
      pendingForeignPage: acct ? (this.pendingCatchupPageByAccountFeed.get(`${acct.id}:foreign`) ?? null) : null,
      rateLimitActive: Boolean(rl && rl.untilMs > Date.now()),
      rateLimitRetrySec: rl && rl.untilMs > Date.now() ? Math.ceil((rl.untilMs - Date.now()) / 1000) : 0,
      adaptiveExtraDelayMs: adaptive?.extraDelayMs ?? 0,
      directCloudArmorBlocked: this.directCloudArmorBlockedUntilMs > Date.now(),
      xmppStats: this.xmppByUser.get(userId)?.getStats() ?? null,
      cookieMeta: acct
        ? (() => {
            const c = this.db.decryptCookies(acct.cookies_enc);
            const ch = c.map((x) => `${x.name}=${x.value}`).join('; ');
            return {
              count: c.length,
              hasUserDet: hasUserDetCookie(c),
              hasImeshVisitor: c.some((x) => x.name === 'ImeshVisitor'),
              locPref: extractLocPrefFromCookieHeader(ch),
              imIssExpiringSoon: isImIssExpiringSoon(c),
            };
          })()
        : null,
      lastPoll: this.lastPollDiagByUser.get(userId) ?? null,
    };
  }

  async probeIndiaMartFeedsForUser(userId: string) {
    const acct = this.db.getActiveAccount(userId);
    if (!acct) return { error: 'No active IndiaMART account' };
    const cookies = this.db.decryptCookies(acct.cookies_enc);
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const glid = acct.glid;
    const baseHeaders = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Content-Type': 'application/json',
      Accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      Origin: 'https://seller.indiamart.com',
      Referer: 'https://seller.indiamart.com/bltxn/?pref=foreign',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      Cookie: cookieHeader,
    };
    const jsonSpecs: Array<{ name: string; payload: Record<string, unknown> }> = [
      { name: 'lp3_pcl1_empty', payload: { ...buildBLDisplayDataPayload(glid, 'foreign', { start: 1, end: 20, inbox: '', locPref: '3' }) } },
      { name: 'lp3_pcl0_empty', payload: { ...buildBLDisplayDataPayload(glid, 'foreign', { start: 1, end: 20, inbox: '', locPref: '3' }), pref_city_lead: 0 } },
      { name: 'lp3_pcl1_notype', payload: { ...buildBLDisplayDataPayload(glid, 'foreign', { start: 1, end: 20, inbox: '', locPref: '3' }), offer_type: '' } },
      { name: 'lp1_pcl1_empty', payload: { ...buildBLDisplayDataPayload(glid, 'recent', { start: 1, end: 20, inbox: '', locPref: '1', recentFeedMode: 'all' }) } },
      { name: 'lp1_pcl0_empty', payload: { ...buildBLDisplayDataPayload(glid, 'recent', { start: 1, end: 20, inbox: '', locPref: '1', recentFeedMode: 'recommended' }) } },
      { name: 'lp3_pcl1_p1_40', payload: { ...buildBLDisplayDataPayload(glid, 'foreign', { start: 1, end: 40, inbox: '', locPref: '3' }), pref_city_lead: 0, is_mobnum: '' } },
    ];
    const summarize = (list: Array<Record<string, unknown>>) => {
      const countries: Record<string, number> = {};
      for (const item of list) {
        const c = String(item.GLUSR_COUNTRY ?? item.FK_GL_COUNTRY_ISO ?? 'unknown').trim() || 'unknown';
        countries[c] = (countries[c] ?? 0) + 1;
      }
      return {
        count: list.length,
        countries,
        sample: list.slice(0, 6).map((item) => ({
          id: String(item.ETO_OFR_ID ?? ''),
          title: String(item.ETO_OFR_TITLE ?? '').slice(0, 50),
          country: String(item.GLUSR_COUNTRY ?? ''),
          mob: item.ETO_OFR_BUYER_IS_MOB_VERF ?? null,
          byLeadType: item.BY_LEAD_TYPE ?? null,
          date: String(item.BLDATETIME ?? item.ETO_OFR_DATE ?? ''),
        })),
      };
    };
    const results: Array<Record<string, unknown>> = [];
    for (const sp of jsonSpecs) {
      const t0 = Date.now();
      try {
        const r = await this.fetchIndiaMartForUser(
          userId,
          'https://seller.indiamart.com/blreact/getBLDisplayData',
          {
            method: 'POST',
            headers: baseHeaders,
            body: JSON.stringify(sp.payload),
            signal: AbortSignal.timeout(12_000),
          }
        );
        const txt = await r.text();
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(txt) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
        const list = Array.isArray(parsed?.DisplayList)
          ? (parsed.DisplayList as Array<Record<string, unknown>>)
          : [];
        results.push({
          name: sp.name,
          status: r.status,
          viaGateway: r.viaGateway,
          ms: Date.now() - t0,
          code: parsed?.CODE ?? null,
          blPageLocation: parsed?.bl_page_location ?? null,
          ...summarize(list),
        });
      } catch (err) {
        results.push({ name: sp.name, ms: Date.now() - t0, error: String(err) });
      }
      await new Promise((res) => setTimeout(res, 1500));
    }
    // Also check SSR /bltxn/?pref=foreign HTML directly
    const t0 = Date.now();
    try {
      const r = await this.fetchIndiaMartForUser(
        userId,
        'https://seller.indiamart.com/bltxn/?pref=foreign',
        {
          headers: {
            Cookie: cookieHeader,
            'User-Agent': baseHeaders['User-Agent'],
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            Referer: 'https://seller.indiamart.com/',
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(12_000),
        }
      );
      const html = await r.text();
      const extracted = extractIndiaMartLeadsFromHtml(html) as unknown as Array<Record<string, unknown>>;
      const locPrefMatch = html.match(/"(?:loc_pref|LocPref)"\s*:\s*"?(\w+)"?/);
      const pclMatch = html.match(/"pref_city_lead"\s*:\s*(\d+)/);
      const totalMatch = html.match(/"total_cnt"\s*:\s*"?(\d+)"?|"TOTAL_COUNT"\s*:\s*"?(\d+)"?/i);
      results.push({
        name: 'ssr_pref_foreign',
        status: r.status,
        viaGateway: r.viaGateway,
        ms: Date.now() - t0,
        htmlLen: html.length,
        locPrefHint: locPrefMatch?.[1] ?? null,
        pclHint: pclMatch?.[1] ?? null,
        totalHint: totalMatch?.[1] ?? totalMatch?.[2] ?? null,
        ...summarize(extracted),
      });
    } catch (err) {
      results.push({ name: 'ssr_pref_foreign', ms: Date.now() - t0, error: String(err) });
    }
    return { glid, results };
  }

  private getConnectedSessionForUser(userId: string): ActiveGatewaySession | null {
    const acct = this.db.getActiveAccount(userId);
    let fallback: ActiveGatewaySession | null = null;
    for (const s of this.sessions.values()) {
      if (s.userId !== userId || s.yamux.closed) continue;
      if (acct && s.accountId === acct.glid) {
        return s;
      }
      if (!fallback || s.connectedAt > fallback.connectedAt) {
        fallback = s;
      }
    }
    return fallback;
  }

  /**
   * Executes an HTTPS request to `seller.indiamart.com` routed through the user's own
   * connected `leadbridge-gateway` Yamux `OpenFrame::Connect` stream (leaving from their
   * Indian residential IP) when available, avoiding Cloud Armor datacenter 403/429 blocks.
   */
  async fetchIndiaMartForUser(
    userId: string,
    urlStr: string,
    init: MinimalFetchInit = {}
  ): Promise<MinimalHttpResponse> {
    const session = this.getConnectedSessionForUser(userId);
    if (session) {
      try {
        return await tunnelHttpsRequest(
          (host, port) => this.openTunnelConnect(session.sid, host, port),
          urlStr,
          { ...init, timeoutMs: init.timeoutMs ?? 12_000 }
        );
      } catch (err) {
        // If direct server egress is known to be Cloud Armor-blocked, surface the tunnel error
        // rather than burning a guaranteed 403 request.
        if (this.directCloudArmorBlockedUntilMs > Date.now()) {
          throw err;
        }
        console.warn('[im-coordinator] gateway tunnel HTTP failed, falling back to direct fetch', {
          sid: session.sid,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const resp = await fetch(urlStr, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: init.redirect,
      signal: init.signal,
    });
    const normalized = normalizeFetchResponse(resp, false);
    if (resp.status === 403 && !resp.headers.get('server')) {
      const preview = await resp
        .clone()
        .text()
        .then((t) => t.slice(0, 300))
        .catch(() => '');
      if (isCloudArmor403(resp.status, resp.headers, preview)) {
        this.directCloudArmorBlockedUntilMs = Date.now() + 5 * 60_000;
      }
    }
    return normalized;
  }

  getConnectedDevices(userId?: string): Array<{
    sid: string;
    accountId: string | null;
    epoch: number;
    latencyMs: number | null;
    connectedAt: string;
  }> {
    return Array.from(this.sessions.values())
      .filter((s) => (!userId || s.userId === userId) && !s.yamux.closed)
      .map((s) => ({
        sid: s.sid,
        accountId: s.accountId,
        epoch: s.epoch,
        latencyMs: s.latencyMs,
        connectedAt: s.connectedAt,
      }));
  }

  async notifyReauth(userId: string, acct: string, reason: string): Promise<void> {
    for (const s of this.sessions.values()) {
      if (s.userId === userId && !s.yamux.closed) {
        try {
          const stream = s.yamux.openStream();
          stream.on('error', () => {});
          await writeFrame(stream, { type: 'reauth', acct, reason } satisfies OpenFrame);
          stream.end();
        } catch {
          // Ignore transient stream resets during disconnect/reauth
        }
      }
    }
  }

  /**
   * Queries `POST https://seller.indiamart.com/blreact/getBuyLeadBalanceData` for the user's
   * active IndiaMART GLID and updates SQLite + Socket.IO with real India/Export/Weekly credits.
   */
  async refreshBalanceForUser(userId: string): Promise<IndiaMartBalanceDetails | null> {
    const acctRow = this.db.getActiveAccount(userId);
    if (!acctRow) return null;

    if (this.usesRealIndiaMartHttp) {
      const rateLimitKey = acctRow.glid || acctRow.id;
      const rl = this.rateLimitByAccount.get(rateLimitKey);
      if (rl && rl.untilMs > Date.now()) {
        return null;
      }
      if (
        !this.hasConnectedGateway(userId) &&
        ((this.cloudArmorBlockByAccount.get(rateLimitKey) ?? 0) > Date.now() ||
          this.directCloudArmorBlockedUntilMs > Date.now())
      ) {
        return null;
      }
    }

    const cookies = this.usesRealIndiaMartHttp
      ? await this.ensureAccountCookiesFresh(userId, acctRow)
      : this.db.decryptCookies(acctRow.cookies_enc);
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    if (!cookieHeader) return null;

    const token = process.env.INDIAMART_BALANCE_TOKEN || 'imobile@15061981';
    const resp = await this.fetchIndiaMartForUser(
      userId,
      'https://seller.indiamart.com/blreact/getBuyLeadBalanceData',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader,
          Origin: 'https://seller.indiamart.com',
          Referer: 'https://seller.indiamart.com/bltxn/?pref=relevant',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        body: JSON.stringify({
          glusrid: acctRow.glid,
          token,
          modid: 'MY',
          bl_credits_curweek: '1',
        }),
        signal: AbortSignal.timeout(12_000),
      }
    );

    if (!resp.ok) {
      throw new Error(`IndiaMART balance API returned HTTP ${resp.status}`);
    }

    const json = (await resp.json()) as {
      RESPONSE?: {
        CODE?: string;
        DATA?: string | number;
        DATA1?: Record<string, unknown>;
        DATA2?: Record<string, unknown>;
        DATA3?: Record<string, unknown>;
        MESSAGE?: string;
      };
    };

    const r = json.RESPONSE;
    if (!r || (r.CODE && r.CODE !== '200')) {
      throw new Error(r?.MESSAGE || 'Unexpected IndiaMART balance response');
    }

    const num = (v: unknown): number => {
      const n = Number(v ?? 0);
      return Number.isFinite(n) ? n : 0;
    };

    const d1 = r.DATA1 ?? {};
    const d2 = r.DATA2 ?? {};
    const d3 = r.DATA3 ?? {};

    const details: IndiaMartBalanceDetails = {
      indiaBalance: num(d1.bl_purchase_count),
      yearlyLapsable: num(d1.yearly_lapsable),
      weeklyLapsable: num(d1.bl_lapse_credit_curweek),
      weeklyAllocated: num(d1.bl_alloc_credit_curweek),
      weeklyConsumed: num(d1.bl_consume_credit_curweek),
      dailyBonus: num(d1.bl_lapse_daily),
      dailyAllocated: num(d1.bl_alloc_daily),
      weeklyLapseDate: d1.weekly_lapse_date ? String(d1.weekly_lapse_date) : null,
      exportBalance: num(d2.total_exp_avai),
      hostingExpAvailable: num(d2.hosting_exp_avai),
      weeklyExpAvailable: num(d2.weekly_exp_avai),
      weeklyExpAllotted: num(d2.weekly_exp_alloted),
      weeklyExpDate: d2.weekly_exp_date ? String(d2.weekly_exp_date) : null,
      priorityAvailable: num(d3.total_avail_credits),
      priorityAllocated: num(d3.total_alloc_credits),
      glusrCreditsAv: num(d1.glusr_credits_av ?? r.DATA),
      updatedAt: new Date().toISOString(),
    };

    const updated = this.db.updateAccountBalance(acctRow.id, details);
    this.sockets.emitToUser(userId, 'balance-update', {
      accountId: acctRow.id,
      balance: details.indiaBalance,
      exportBalance: details.exportBalance,
      clicks_done: updated?.clicks_done ?? details.weeklyConsumed,
      click_limit: updated?.click_limit ?? details.weeklyAllocated,
      balanceDetails: details,
    });

    return details;
  }

  private ensureXmppForAllActiveUsers(): void {
    if (this.shuttingDown || !this.enableXmpp) return;
    const isCommercial = this.isCommercialModeActive();
    const users = this.db.db
      .prepare(
        `SELECT u.id, a.glid
           FROM users u
           JOIN indiamart_accounts a ON a.id = u.im_account_id
          WHERE u.subscription_status = 'active'
            AND u.gateway_disabled = 0
            AND u.lead_capture_paused = 0
          ORDER BY a.updated_at DESC`
      )
      .all() as Array<{ id: string; glid: string }>;

    const seenGlids = new Set<string>();
    for (const u of users) {
      if (isCommercial && u.id === 'usr-student-1') continue;
      if (u.glid && seenGlids.has(u.glid)) {
        this.xmppByUser.get(u.id)?.stop();
        this.xmppByUser.delete(u.id);
        continue;
      }
      if (u.glid) seenGlids.add(u.glid);
      this.ensureXmppForUser(u.id);
    }
  }

  private ensureXmppForUser(userId: string): void {
    if (this.shuttingDown || !this.enableXmpp) return;
    if (this.isCommercialModeActive() && userId === 'usr-student-1') {
      this.stopXmppForUser(userId);
      return;
    }
    const user = this.db.getUserByUidOrId(userId);
    const acctRow = this.db.getActiveAccount(userId);
    if (
      !user ||
      user.subscription_status !== 'active' ||
      user.gateway_disabled ||
      user.lead_capture_paused ||
      !acctRow ||
      acctRow.status === 'reauth_required'
    ) {
      this.stopXmppForUser(userId);
      return;
    }

    const cookies = this.db.decryptCookies(acctRow.cookies_enc);
    const imIss = extractImIssCookieValue(cookies);
    if (!imIss || !acctRow.glid) return;

    const existing = this.xmppByUser.get(userId);
    if (existing && existing.hasSameCredentials(acctRow.glid, imIss)) {
      return;
    }
    existing?.stop();

    const expectedAccountId = acctRow.id;
    const client = new IndiaMartXmppClient({
      glid: acctRow.glid,
      imIssValue: imIss,
      onConnected: () => {
        this.sockets.emitToUser(userId, 'autopick-telemetry', {
          running: true,
          syncing: false,
          log: `IndiaMART XMPP real-time push connected (GLID ${acctRow.glid})`,
          ts: new Date().toISOString(),
        });
      },
      onLeads: (leads) => {
        void this.ingestLiveLeadsForUser(userId, leads, 'xmpp', expectedAccountId).catch((err) => {
          console.warn('[im-coordinator] XMPP ingest error', {
            userId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      },
      onError: (reason) => {
        this.sockets.emitToUser(userId, 'autopick-telemetry', {
          running: false,
          syncing: false,
          log: `XMPP stream notice: ${reason}`,
          ts: new Date().toISOString(),
        });
      },
    });
    this.xmppByUser.set(userId, client);
    client.start();
  }

  private async ingestLiveLeadsForUser(
    userId: string,
    leads: IndiaMartLead[],
    source: 'xmpp' | 'background' | 'manual',
    expectedAccountId?: string
  ): Promise<{ freshCount: number }> {
    const acctRow = this.db.getActiveAccount(userId);
    if (!acctRow || (expectedAccountId && acctRow.id !== expectedAccountId) || leads.length === 0) {
      return { freshCount: 0 };
    }

    const effectiveSettings = this.db.getEffectiveUserSettings(userId);
    const foreignOnly = isForeignOnlySettings(effectiveSettings);
    const scopedLeads = foreignOnly
      ? leads.filter((lead) => !isExplicitDomesticIndiaLead(lead))
      : leads;
    if (scopedLeads.length === 0) {
      return { freshCount: 0 };
    }

    const candidateIds = Array.from(new Set(scopedLeads.map((l) => l.ETO_OFR_ID).filter(Boolean)));
    const placeholders = candidateIds.map(() => '?').join(',');
    const existingRows =
      candidateIds.length > 0
        ? (this.db.db
            .prepare(
              `SELECT ofr_id FROM leads WHERE user_id = ? AND account_id = ? AND ofr_id IN (${placeholders})`
            )
            .all(userId, acctRow.id, ...candidateIds) as Array<{ ofr_id: string }>)
        : [];
    const existingIds = new Set(existingRows.map((r) => r.ofr_id));

    const freshLeads = scopedLeads.filter((lead) => !existingIds.has(lead.ETO_OFR_ID));
    const behavior = acctRow.behavior_json ? JSON.parse(acctRow.behavior_json) : {};
    const autoAcquire = Boolean(behavior?.autopilotRunning && behavior?.mode === 'auto');

    if (autoAcquire) {
      const prioritizedLeads = [...freshLeads].sort((a, b) => {
        const aForeign = isForeignCountryLead(a) ? 0 : 1;
        const bForeign = isForeignCountryLead(b) ? 0 : 1;
        return aForeign - bForeign;
      });
      await Promise.all(
        prioritizedLeads.map((lead) =>
          this.dispatchLeadForUser(userId, lead, {
            forceDryRun: this.safeDryRun,
            source,
          })
        )
      );
    } else {
      for (const lead of freshLeads) {
        const enriched = enrichLeadBuyMetadata(lead, { source });
        const saved = this.db.upsertLead({
          userId,
          accountId: acctRow.id,
          lead: enriched,
          status: 'incoming',
        });
        this.sockets.emitToUser(userId, 'monitor-lead', saved);
      }
    }

    if (freshLeads.length > 0) {
      const label =
        source === 'xmpp'
          ? 'XMPP real-time'
          : source === 'background'
            ? 'Auto-monitor'
            : 'Live fetch';
      this.sockets.emitToUser(userId, 'autopick-telemetry', {
        running: autoAcquire,
        syncing: false,
        log: `${label}: ${freshLeads.length} fresh lead(s) arrived`,
        ts: new Date().toISOString(),
      });
    }

    return { freshCount: freshLeads.length };
  }

  private async pollAllActiveUsers(): Promise<void> {
    if (this.shuttingDown) return;
    if (this.enableXmpp) {
      this.ensureXmppForAllActiveUsers();
    }
    const isCommercial = this.isCommercialModeActive();
    const users = this.db.db
      .prepare(
        `SELECT u.id, a.glid
           FROM users u
           JOIN indiamart_accounts a ON a.id = u.im_account_id
          WHERE u.subscription_status = 'active'
            AND u.gateway_disabled = 0
            AND u.lead_capture_paused = 0
          ORDER BY a.updated_at DESC`
      )
      .all() as Array<{ id: string; glid: string }>;

    const seenGlids = new Set<string>();
    for (const u of users) {
      if (this.shuttingDown) break;
      if (isCommercial && u.id === 'usr-student-1') continue;
      if (u.glid && seenGlids.has(u.glid)) continue;
      if (u.glid) seenGlids.add(u.glid);
      await this.pollLiveIndiaMartForUser(u.id, { background: true }).catch(() => {});
    }
  }

  /**
   * Fetches `https://seller.indiamart.com/bltxn/?pref=...` using the user's encrypted cookies,
   * honors Cloud Armor 429 cooldowns (`rateLimit.retryAfterSeconds`), refreshes live balance,
   * extracts `ETO_OFR_*` offers from `window.__BL_DATA__`, and dispatches unseen leads.
   */
  async pollLiveIndiaMartForUser(
    userId: string,
    opts?: { background?: boolean }
  ): Promise<{
    ok: boolean;
    fetchedCount: number;
    newCount?: number;
    rateLimitedSeconds?: number;
    balance?: IndiaMartBalanceDetails | null;
    message: string;
  }> {
    if (this.pollingUsers.has(userId)) {
      return { ok: true, fetchedCount: 0, newCount: 0, message: 'Live sync already in progress' };
    }
    this.pollingUsers.add(userId);
    try {
      if (this.isCommercialModeActive() && userId === 'usr-student-1') {
        this.stopXmppForUser(userId);
        return {
          ok: false,
          fetchedCount: 0,
          newCount: 0,
          balance: null,
          message: 'Legacy demo account is disabled in commercial mode.',
        };
      }
      const allowance = this.evaluateUserLeadAllowance(userId);
      if (!allowance.allowed && opts?.background) {
        return {
          ok: false,
          fetchedCount: 0,
          newCount: 0,
          balance: null,
          message: allowance.reason ?? 'Lead polling skipped (subscription inactive or paused)',
        };
      }
      const acctRow = this.db.getActiveAccount(userId);
      if (!acctRow) {
        return { ok: false, fetchedCount: 0, newCount: 0, message: 'Connect an IndiaMART account first' };
      }
      if (opts?.background && acctRow.status === 'reauth_required') {
        return {
          ok: false,
          fetchedCount: 0,
          newCount: 0,
          balance: null,
          message: 'IndiaMART seller session expired — please sign in again.',
        };
      }

      if (this.enableXmpp) {
        this.ensureXmppForUser(userId);
      }

      const rateLimitKey = acctRow.glid || acctRow.id;
      const activeCooldown = this.rateLimitByAccount.get(rateLimitKey);
      if (activeCooldown) {
        const remainingMs = activeCooldown.untilMs - Date.now();
        if (remainingMs > 0) {
          const waitSec = Math.ceil(remainingMs / 1000);
          return {
            ok: false,
            fetchedCount: 0,
            newCount: 0,
            rateLimitedSeconds: waitSec,
            balance: null,
            message: `IndiaMART Cloud Armor rate-limit active — automatic retry in ${waitSec}s (real-time XMPP push stays active).`,
          };
        }
        this.rateLimitByAccount.delete(rateLimitKey);
      }

      if (opts?.background && this.usesRealIndiaMartHttp) {
        const blockedUntil = this.cloudArmorBlockByAccount.get(rateLimitKey) ?? 0;
        if (blockedUntil > Date.now() && !this.hasConnectedGateway(userId)) {
          return {
            ok: false,
            fetchedCount: 0,
            newCount: 0,
            balance: null,
            message:
              'seller.indiamart.com blocked this cloud server IP (HTTP 403). Click "Consent & Connect" in Gateway Connector so IndiaMART requests route through your PC; real-time XMPP push stays active.',
          };
        }
        const adaptive = this.adaptivePollByAccount.get(rateLimitKey);
        if (adaptive && Date.now() < adaptive.nextAllowedAtMs) {
          return {
            ok: true,
            fetchedCount: 0,
            newCount: 0,
            balance: null,
            message: 'Waiting for adaptive Cloud Armor backoff window',
          };
        }
      }

      const cookies = this.usesRealIndiaMartHttp
        ? await this.ensureAccountCookiesFresh(userId, acctRow)
        : this.db.decryptCookies(acctRow.cookies_enc);
      let effectiveCookies = cookies;
      let cookieHeader = effectiveCookies.map((c) => `${c.name}=${c.value}`).join('; ');
      if (!cookieHeader) {
        return { ok: false, fetchedCount: 0, newCount: 0, message: 'Stored IndiaMART cookies are empty' };
      }

      // Background polls use lightweight POST /blreact/getBLDisplayData JSON API (`FOREIGN` Export Recent,
      // `RECOMMENDED` Recent, `RECOMMENDED` Relevant), sending 1 gentle JSON request per ~18s cycle
      // so fast-selling Export leads are checked every 18-36s without Cloud Armor SSR 429 bursts.
      // When autopilot is paused and live XMPP push is already connected, throttle background
      // HTTP polls to every ~3 minutes unless IM_POLL_IDLE_MS overrides it.
      const xmppOnline = Boolean(this.xmppByUser.get(userId)?.isOnline());
      let autoAcquireEnabled = true;
      try {
        const b = JSON.parse(acctRow.behavior_json || '{}') as { autopilotRunning?: boolean };
        if (typeof b.autopilotRunning === 'boolean') autoAcquireEnabled = b.autopilotRunning;
      } catch {
        // Keep true default if behavior_json is unreadable
      }
      if (!opts?.background && this.usesRealIndiaMartHttp) {
        const lastManualAt = this.lastManualPollByAccount.get(rateLimitKey) ?? 0;
        const sinceManualMs = Date.now() - lastManualAt;
        if (sinceManualMs < 20_000) {
          const waitSec = Math.ceil((20_000 - sinceManualMs) / 1000);
          return {
            ok: true,
            fetchedCount: 0,
            newCount: 0,
            balance: null,
            message: `Manual sync throttled for ${waitSec}s to avoid triggering IndiaMART Cloud Armor 429 limits.`,
          };
        }
        this.lastManualPollByAccount.set(rateLimitKey, Date.now());
      }

      if (opts?.background && this.usesRealIndiaMartHttp && xmppOnline) {
        const backupMinMs = autoAcquireEnabled
          ? Math.max(8_500, Number(process.env.IM_POLL_XMPP_BACKUP_MS || 15_000))
          : Math.max(8_000, Number(process.env.IM_POLL_IDLE_MS || 15_000));
        const lastIdlePoll = (this as unknown as { lastIdlePollByAcct?: Map<string, number> })
          .lastIdlePollByAcct ??= new Map<string, number>();
        const prev = lastIdlePoll.get(acctRow.id) ?? 0;
        if (Date.now() - prev < backupMinMs) {
          return {
            ok: true,
            fetchedCount: 0,
            newCount: 0,
            balance: null,
            message: autoAcquireEnabled
              ? 'XMPP real-time push active; backup HTTP poll paced to avoid 429'
              : 'Autopilot paused; XMPP push active and background HTTP poll throttled',
          };
        }
        lastIdlePoll.set(acctRow.id, Date.now());
      }

      const tick = this.pollTick++;
      const acctTick = this.accountPollTickById.get(acctRow.id) ?? 0;
      this.accountPollTickById.set(acctRow.id, acctTick + 1);
      const accountLocPref = extractLocPrefFromCookieHeader(cookieHeader);
      const effectiveSettings = this.db.getEffectiveUserSettings(userId);
      const recentFeedMode: 'all' | 'recommended' =
        effectiveSettings.recent_feed_mode === 'recommended' ? 'recommended' : 'all';
      const catalogViewEnabled = effectiveSettings.catalog_view !== false;
      const includeIndia = settingsIncludeIndia(effectiveSettings.countries);
      const foreignOnly = isForeignOnlySettings(effectiveSettings);
      const realBackgroundSchedule = buildBackgroundPollSchedule(accountLocPref, {
        recentFeedMode,
        catalogView: catalogViewEnabled,
        skipForeign: effectiveSettings.skip_foreign,
        skipDomestic: effectiveSettings.skip_domestic,
        includeIndia,
      });
      const emptyCatalogStreak = this.emptyCatalogStreakByAccount.get(acctRow.id) ?? 0;
      const realManualSchedule: PollTaskSpec[] = foreignOnly
        ? [
            { pref: 'foreign' as const, fetchOpts: { start: 1, end: 20, inbox: '' as const, recentFeedMode } },
            { pref: 'foreign' as const, fetchOpts: { start: 1, end: 20, inbox: 'P' as const, recentFeedMode } },
            ...(catalogViewEnabled && emptyCatalogStreak < 1
              ? [
                  {
                    pref: 'catalog' as const,
                    fetchOpts: { start: 1, end: 20, inbox: '' as const, recentFeedMode, locPref: '3' },
                  },
                ]
              : []),
          ]
        : [
            { pref: 'recent', fetchOpts: { start: 1, end: 20, inbox: '' as const, recentFeedMode } },
            ...(effectiveSettings.skip_foreign
              ? [{ pref: 'relevant' as const, fetchOpts: { start: 1, end: 20, inbox: 'P' as const, recentFeedMode } }]
              : [{ pref: 'foreign' as const, fetchOpts: { start: 1, end: 20, inbox: '' as const, recentFeedMode } }]),
            ...(catalogViewEnabled && emptyCatalogStreak < 1
              ? [
                  {
                    pref: 'catalog' as const,
                    fetchOpts: { start: 1, end: 20, inbox: '' as const, recentFeedMode },
                  },
                ]
              : []),
          ];
      const isInitialConnectBackground =
        Boolean(opts?.background) &&
        this.usesRealIndiaMartHttp &&
        !this.initialPollDoneByAccount.has(acctRow.id);

      const pendingRecentPage = foreignOnly
        ? undefined
        : this.pendingCatchupPageByAccountFeed.get(`${acctRow.id}:recent`);
      const pendingForeignPage = this.pendingCatchupPageByAccountFeed.get(`${acctRow.id}:foreign`);
      let scheduledBgTask = realBackgroundSchedule[acctTick % realBackgroundSchedule.length];
      if (scheduledBgTask?.pref === 'catalog') {
        const emptyStreak = this.emptyCatalogStreakByAccount.get(acctRow.id) ?? 0;
        const lastCatTick = this.lastCatalogPollTickByAccount.get(acctRow.id) ?? -99;
        if (emptyStreak >= 2 && acctTick - lastCatTick < 12) {
          const fallbackPref: IndiaMartFeedPref =
            foreignOnly || (!effectiveSettings.skip_foreign && accountLocPref.trim() === '3')
              ? 'foreign'
              : 'recent';
          scheduledBgTask = {
            pref: fallbackPref,
            fetchOpts: { start: 1, end: 20, inbox: '', recentFeedMode },
          };
        }
      } else if (scheduledBgTask?.pref === 'foreign' && scheduledBgTask.fetchOpts?.inbox === 'P') {
        const emptyRelStreak = this.emptyForeignRelevantStreakByAccount.get(acctRow.id) ?? 0;
        const lastRelTick = this.lastForeignRelevantPollTickByAccount.get(acctRow.id) ?? -99;
        if (emptyRelStreak >= 1 && acctTick - lastRelTick < 12) {
          scheduledBgTask = {
            pref: 'foreign',
            fetchOpts: { start: 1, end: 20, inbox: '', recentFeedMode },
          };
        }
      }

      if (opts?.background && this.usesRealIndiaMartHttp) {
        if (pendingRecentPage && pendingRecentPage >= 2) {
          const start = (pendingRecentPage - 1) * 20 + 1;
          scheduledBgTask = {
            pref: 'recent',
            fetchOpts: { start, end: start + 19, inbox: '', recentFeedMode },
          };
        } else if (pendingForeignPage && pendingForeignPage >= 2) {
          const start = (pendingForeignPage - 1) * 20 + 1;
          scheduledBgTask = {
            pref: 'foreign',
            fetchOpts: { start, end: start + 19, inbox: '', recentFeedMode },
          };
        } else if (
          !foreignOnly &&
          xmppOnline &&
          scheduledBgTask?.pref === 'foreign' &&
          Date.now() - (this.lastForeignPollAtByAccount.get(acctRow.id) ?? 0) < 45_000
        ) {
          // XMPP pushes live export leads immediately; shift redundant HTTP foreign ticks to
          // `recent` (ALL_LOCATION, which covers both domestic and export) so items never churn past #20.
          scheduledBgTask = {
            pref: 'recent',
            fetchOpts: { start: 1, end: 20, inbox: '', recentFeedMode },
          };
        }
      }

      const initialBgTasks: PollTaskSpec[] = [
        {
          pref: foreignOnly
            ? 'foreign'
            : xmppOnline ||
                effectiveSettings.skip_foreign ||
                (includeIndia && accountLocPref.trim() !== '3')
              ? 'recent'
              : 'foreign',
          fetchOpts: { start: 1, end: 20, inbox: '', recentFeedMode },
        },
      ];

      const tasks: PollTaskSpec[] = this.usesRealIndiaMartHttp
        ? opts?.background
          ? isInitialConnectBackground
            ? initialBgTasks
            : [scheduledBgTask]
          : realManualSchedule
        : (opts?.background
            ? tick % 2 === 0
              ? (['recent', 'foreign', 'relevant'] as const)
              : (['recent', 'foreign'] as const)
            : (['recent', 'relevant', 'foreign'] as const)
          ).map((pref) => ({ pref }));

      const dedup = new Map<string, IndiaMartLead>();
      const diagTasks: Array<{
        pref: string;
        inbox?: string;
        start?: number;
        end?: number;
        locPref?: string;
        status?: number;
        count?: number;
      }> = [];
      const pacingMs = this.usesRealIndiaMartHttp ? 2_500 : 0;

      for (let i = 0; i < tasks.length; i++) {
        const { pref, fetchOpts } = tasks[i];
        if (i > 0 && pacingMs > 0) {
          await new Promise((r) => setTimeout(r, pacingMs));
        }

        let resp: Awaited<ReturnType<LiveHtmlFetcher>>;
        try {
          resp =
            this.liveHtmlFetcher === defaultIndiaMartFetcher
              ? await defaultIndiaMartFetcher(pref, cookieHeader, fetchOpts, (url, init) =>
                  this.fetchIndiaMartForUser(userId, url, init)
                )
              : await this.liveHtmlFetcher(pref, cookieHeader, fetchOpts);
        } catch (err) {
          const msg = `Transient IndiaMART network error: ${err instanceof Error ? err.message : String(err)}`;
          this.lastPollDiagByUser.set(userId, {
            ts: new Date().toISOString(),
            background: Boolean(opts?.background),
            tasks: [...diagTasks, { pref, inbox: fetchOpts?.inbox, start: fetchOpts?.start, end: fetchOpts?.end, locPref: fetchOpts?.locPref }],
            ok: false,
            fetchedCount: dedup.size,
            newCount: 0,
            message: msg,
          });
          return {
            ok: false,
            fetchedCount: dedup.size,
            newCount: 0,
            balance: null,
            message: msg,
          };
        }
        if (resp.setCookies?.length) {
          const parsedUpdates = parseSetCookieStrings(resp.setCookies);
          if (parsedUpdates.length > 0) {
            const persisted = await this.persistUpdatedCookies(userId, acctRow.id, parsedUpdates);
            if (persisted.changed) {
              effectiveCookies = persisted.cookies;
              cookieHeader = effectiveCookies.map((c) => `${c.name}=${c.value}`).join('; ');
            }
          }
        }
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.location ?? '';
          return this.markAccountReauthRequired(
            userId,
            acctRow.id,
            acctRow.glid,
            `IndiaMART session redirected (${resp.status} -> ${loc}). Please sign in to IndiaMART Seller again.`
          );
        }

        const authErr = extractIndiaMartAuthError(resp.html, resp.status);
        if (authErr) {
          return this.markAccountReauthRequired(
            userId,
            acctRow.id,
            acctRow.glid,
            `IndiaMART seller session expired (${authErr}). Please click Re-Login / Sign in to IndiaMART again.`
          );
        }

        const rl = extractIndiaMartRateLimit(resp.html, resp.status, resp.retryAfterHeader);
        if (rl.limited) {
          const prevAdaptive = this.adaptivePollByAccount.get(rateLimitKey) ?? {
            extraDelayMs: 0,
            nextAllowedAtMs: 0,
            consecutive429: 0,
            successStreak: 0,
          };
          const nextConsecutive429 = prevAdaptive.consecutive429 + 1;
          const hasExplicitRetry =
            Boolean(resp.retryAfterHeader && Number(resp.retryAfterHeader) > 0) ||
            /"retryAfterSeconds"\s*:\s*\d+/i.test(resp.html);
          const progressiveFallbackSec =
            nextConsecutive429 === 1 ? 90 : nextConsecutive429 === 2 ? 180 : 300;
          const waitSec =
            this.usesRealIndiaMartHttp && !hasExplicitRetry
              ? progressiveFallbackSec
              : rl.retryAfterSeconds;
          const now = Date.now();
          this.adaptivePollByAccount.set(rateLimitKey, {
            extraDelayMs: Math.min(18_000, prevAdaptive.extraDelayMs + 4_500),
            nextAllowedAtMs: now + (waitSec + 2) * 1000,
            consecutive429: nextConsecutive429,
            successStreak: 0,
          });
          const prevRateLimit = this.rateLimitByAccount.get(rateLimitKey);
          const shouldEmitTelemetry =
            !opts?.background ||
            !prevRateLimit?.lastNotifiedAt ||
            now - prevRateLimit.lastNotifiedAt >= 60_000;
          this.rateLimitByAccount.set(rateLimitKey, {
            untilMs: now + (waitSec + 2) * 1000,
            retryAfterSeconds: waitSec,
            lastNotifiedAt: shouldEmitTelemetry ? now : prevRateLimit?.lastNotifiedAt,
          });
          if (dedup.size > 0) {
            await this.ingestLiveLeadsForUser(
              userId,
              Array.from(dedup.values()),
              opts?.background ? 'background' : 'manual',
              acctRow.id
            );
          }
          const msg = `IndiaMART 429 rate-limit (${waitSec}s cooldown) — pausing HTTP fetches so Cloud Armor clears automatically; XMPP real-time stream stays active.`;
          this.lastPollDiagByUser.set(userId, {
            ts: new Date().toISOString(),
            background: Boolean(opts?.background),
            tasks: [...diagTasks, { pref, inbox: fetchOpts?.inbox, start: fetchOpts?.start, end: fetchOpts?.end, locPref: fetchOpts?.locPref, status: 429 }],
            ok: false,
            fetchedCount: dedup.size,
            newCount: 0,
            message: msg,
          });
          if (shouldEmitTelemetry) {
            this.sockets.emitToUser(userId, 'autopick-telemetry', {
              running: Boolean(this.xmppByUser.get(userId)?.isOnline()),
              syncing: false,
              log: msg,
              ts: new Date().toISOString(),
            });
          }
          return {
            ok: false,
            fetchedCount: dedup.size,
            newCount: 0,
            rateLimitedSeconds: waitSec,
            balance: null,
            message: msg,
          };
        }

        if (resp.status < 200 || resp.status >= 300) {
          if (resp.status === 403 && !this.hasConnectedGateway(userId)) {
            this.cloudArmorBlockByAccount.set(rateLimitKey, Date.now() + 2 * 60_000);
            const msg =
              'seller.indiamart.com blocked this cloud server IP (HTTP 403). Click "Consent & Connect" in Gateway Connector so IndiaMART requests route through your PC; real-time XMPP push stays active.';
            if (opts?.background) {
              this.sockets.emitToUser(userId, 'autopick-telemetry', {
                running: Boolean(this.xmppByUser.get(userId)?.isOnline()),
                syncing: false,
                log: msg,
                ts: new Date().toISOString(),
              });
            }
            return {
              ok: false,
              fetchedCount: dedup.size,
              newCount: 0,
              balance: null,
              message: msg,
            };
          }
          const msg = `seller.indiamart.com returned HTTP ${resp.status}`;
          this.lastPollDiagByUser.set(userId, {
            ts: new Date().toISOString(),
            background: Boolean(opts?.background),
            tasks: [...diagTasks, { pref, inbox: fetchOpts?.inbox, start: fetchOpts?.start, end: fetchOpts?.end, locPref: fetchOpts?.locPref, status: resp.status }],
            ok: false,
            fetchedCount: dedup.size,
            newCount: 0,
            message: msg,
          });
          return {
            ok: false,
            fetchedCount: dedup.size,
            newCount: 0,
            balance: null,
            message: msg,
          };
        }

        const extractedList = extractIndiaMartLeadsFromHtml(resp.html);
        diagTasks.push({
          pref,
          inbox: fetchOpts?.inbox,
          start: fetchOpts?.start,
          end: fetchOpts?.end,
          locPref: fetchOpts?.locPref,
          status: resp.status,
          count: extractedList.length,
        });
        if (pref === 'foreign' && (fetchOpts?.start ?? 1) === 1) {
          this.lastForeignPollAtByAccount.set(acctRow.id, Date.now());
        }
        if (pref === 'recent' || pref === 'foreign') {
          const pageStart = Math.max(1, Math.trunc(fetchOpts?.start ?? 1));
          const currentPage = Math.floor((pageStart - 1) / 20) + 1;
          const catchupKey = `${acctRow.id}:${pref}`;
          if (extractedList.length >= 20 && currentPage < 4) {
            const pageIds = Array.from(
              new Set(extractedList.map((l) => l.ETO_OFR_ID).filter(Boolean))
            );
            const placeholders = pageIds.map(() => '?').join(',');
            const knownRows =
              pageIds.length > 0
                ? (this.db.db
                    .prepare(
                      `SELECT ofr_id FROM leads WHERE user_id = ? AND account_id = ? AND ofr_id IN (${placeholders})`
                    )
                    .all(userId, acctRow.id, ...pageIds) as Array<{ ofr_id: string }>)
                : [];
            const knownSet = new Set(knownRows.map((r) => r.ofr_id));
            const unseenCount = pageIds.filter((id) => !knownSet.has(id)).length;
            if (unseenCount >= 16) {
              this.pendingCatchupPageByAccountFeed.set(catchupKey, currentPage + 1);
            } else {
              this.pendingCatchupPageByAccountFeed.delete(catchupKey);
            }
          } else {
            this.pendingCatchupPageByAccountFeed.delete(catchupKey);
          }
        }
        if (pref === 'foreign' && fetchOpts?.inbox === 'P') {
          this.lastForeignRelevantPollTickByAccount.set(acctRow.id, acctTick);
          if (extractedList.length === 0) {
            this.emptyForeignRelevantStreakByAccount.set(
              acctRow.id,
              (this.emptyForeignRelevantStreakByAccount.get(acctRow.id) ?? 0) + 1
            );
          } else {
            this.emptyForeignRelevantStreakByAccount.set(acctRow.id, 0);
          }
        }
        if (pref === 'catalog') {
          this.lastCatalogPollTickByAccount.set(acctRow.id, acctTick);
          if (extractedList.length === 0) {
            this.emptyCatalogStreakByAccount.set(
              acctRow.id,
              (this.emptyCatalogStreakByAccount.get(acctRow.id) ?? 0) + 1
            );
          } else {
            this.emptyCatalogStreakByAccount.set(acctRow.id, 0);
          }
        }
        for (const lead of extractedList) {
          if (!dedup.has(lead.ETO_OFR_ID)) {
            dedup.set(
              lead.ETO_OFR_ID,
              lead.PREF ? lead : enrichLeadBuyMetadata(lead, { pref })
            );
          }
        }
        if (this.usesRealIndiaMartHttp) {
          this.initialPollDoneByAccount.add(acctRow.id);
          const prevAdaptive = this.adaptivePollByAccount.get(rateLimitKey);
          if (prevAdaptive && prevAdaptive.extraDelayMs > 0) {
            const nextSuccess = prevAdaptive.successStreak + 1;
            const shouldDecay = nextSuccess >= 10;
            const decayedExtra = shouldDecay
              ? Math.max(0, prevAdaptive.extraDelayMs - 500)
              : prevAdaptive.extraDelayMs;
            if (decayedExtra > 0) {
              this.adaptivePollByAccount.set(rateLimitKey, {
                extraDelayMs: decayedExtra,
                nextAllowedAtMs: Date.now() + this.autoPollIntervalMs + decayedExtra,
                consecutive429: 0,
                successStreak: shouldDecay ? 0 : nextSuccess,
              });
            } else {
              this.adaptivePollByAccount.delete(rateLimitKey);
            }
          } else if (prevAdaptive) {
            this.adaptivePollByAccount.delete(rateLimitKey);
          }
        }
      }

      const latestActive = this.db.getActiveAccount(userId);
      if (!latestActive || latestActive.id !== acctRow.id) {
        return {
          ok: true,
          fetchedCount: 0,
          newCount: 0,
          balance: null,
          message: 'Active IndiaMART account changed during poll; discarded stale leads',
        };
      }

      if (acctRow.status === 'reauth_required') {
        this.db.db
          .prepare("UPDATE indiamart_accounts SET status = 'connected', updated_at = ? WHERE id = ?")
          .run(new Date().toISOString(), acctRow.id);
        this.sockets.emitToUser(userId, 'account-update', {
          accountId: acctRow.id,
          glid: acctRow.glid,
          status: 'connected',
        });
      }

      const extracted = Array.from(dedup.values());
      const { freshCount } = await this.ingestLiveLeadsForUser(
        userId,
        extracted,
        opts?.background ? 'background' : 'manual',
        acctRow.id
      );

      let balance: IndiaMartBalanceDetails | null = null;
      const lastBalAt = this.lastBalanceSyncByUser.get(userId) ?? 0;
      const balMinIntervalMs = opts?.background ? 1_800_000 : 120_000;
      const isAdaptiveCooling = this.adaptivePollByAccount.has(rateLimitKey);
      const shouldRefreshBalance =
        (!opts?.background || (!isAdaptiveCooling && Date.now() - lastBalAt > balMinIntervalMs)) &&
        Date.now() - lastBalAt > 60_000;

      if (shouldRefreshBalance && process.env.VERIFY_INDIAMART_LIVE === '1') {
        try {
          balance = await this.refreshBalanceForUser(userId);
          this.lastBalanceSyncByUser.set(userId, Date.now());
        } catch {
          // Continue lead delivery even if balance refresh temporarily fails
        }
      }

      const finalMsg =
        extracted.length > 0
          ? freshCount > 0
            ? `Fetched ${freshCount} new lead(s) (${extracted.length} total) & synced balance`
            : `No brand-new offers yet (${extracted.length} current leads already in monitor)`
          : 'Authenticated with seller.indiamart.com, but no ETO_OFR_* offers were found.';
      this.lastPollDiagByUser.set(userId, {
        ts: new Date().toISOString(),
        background: Boolean(opts?.background),
        tasks: diagTasks,
        ok: true,
        fetchedCount: extracted.length,
        newCount: freshCount,
        message: finalMsg,
      });
      return {
        ok: true,
        fetchedCount: extracted.length,
        newCount: freshCount,
        balance,
        message: finalMsg,
      };
    } finally {
      this.pollingUsers.delete(userId);
    }
  }

  private markAccountReauthRequired(
    userId: string,
    accountId: string,
    glid: string,
    message: string
  ): {
    ok: false;
    fetchedCount: 0;
    newCount: 0;
    balance: null;
    message: string;
  } {
    this.db.db
      .prepare("UPDATE indiamart_accounts SET status = 'reauth_required', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), accountId);
    this.xmppByUser.get(userId)?.stop();
    this.xmppByUser.delete(userId);
    void this.notifyReauth(userId, glid, message).catch(() => {});
    this.sockets.emitToUser(userId, 'account-update', {
      accountId,
      glid,
      status: 'reauth_required',
    });
    this.sockets.emitToUser(userId, 'autopick-telemetry', {
      running: false,
      syncing: false,
      log: message,
      ts: new Date().toISOString(),
    });
    return {
      ok: false,
      fetchedCount: 0,
      newCount: 0,
      balance: null,
      message,
    };
  }

  private emitDeviceList(userId: string): void {
    this.sockets.emitToUser(userId, 'live:devices', {
      devices: this.getConnectedDevices(userId),
      ts: new Date().toISOString(),
    });
  }

  generateDemoLead(): IndiaMartLead {
    const samples = [
      {
        title: 'Industrial Hydraulic Piston Pump 250 Bar',
        desc: 'Need 12 units of heavy-duty hydraulic axial piston pump for CNC press line.',
        mcat: 'Hydraulic Pumps',
        mcatId: '10421',
        country: 'India',
      },
      {
        title: 'Stainless Steel 316 Ball Valve 2 Inch',
        desc: 'Urgent bulk inquiry for 150 pcs flanged ball valves with test certificate.',
        mcat: 'Industrial Valves',
        mcatId: '20815',
        country: 'United Arab Emirates',
      },
      {
        title: 'CNC Vertical Machining Center Spindle Motor',
        desc: 'Requirement for 5 units 11kW CNC spindle assembly for manufacturing plant.',
        mcat: 'CNC Machine Parts',
        mcatId: '30910',
        country: 'India',
      },
    ];
    const pick = samples[Math.floor(Math.random() * samples.length)];
    const ofrId = `IM-${Date.now()}-${crypto.randomInt(100, 999)}`;
    return {
      ETO_OFR_ID: ofrId,
      ETO_OFR_TITLE: pick.title,
      ETO_OFR_DESC: pick.desc,
      ETO_OFR_GLCAT_MCAT_NAME: pick.mcat,
      FK_GLCAT_MCAT_ID: pick.mcatId,
      ETO_OFR_ADDITIONAL_DETAILS: { Quantity: '15 Units', 'Probable Order Value': 'Rs 2.5 Lakh' },
      ETO_OFR_BUYER_IS_MOB_VERF: 1,
      ETO_OFR_EMAIL_VERIFIED: 1,
      BY_LEAD_TYPE: 'B',
      is_whatsapp_active: 1,
      GLUSR_COUNTRY: pick.country,
      BLDATETIME: new Date().toISOString(),
      BUYER_AGE_MONTHS: 28,
      IS_CATALOG_VIEW: false,
    };
  }
}

function getSetCookieList(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetSetCookie.getSetCookie === 'function') {
    return withGetSetCookie.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

export function parseSetCookieStrings(setCookies: string[]): PortalCookie[] {
  const out: PortalCookie[] = [];
  for (const rawHeader of setCookies) {
    const parts = rawHeader.split(';').map((p) => p.trim());
    const nameVal = parts[0] ?? '';
    const eq = nameVal.indexOf('=');
    if (eq <= 0) continue;
    const name = nameVal.slice(0, eq).trim();
    const value = nameVal.slice(eq + 1).trim();
    if (!name || !value) continue;

    let domain = '.indiamart.com';
    let path = '/';
    let http_only = false;
    let secure = true;

    for (const attr of parts.slice(1)) {
      const lc = attr.toLowerCase();
      if (lc.startsWith('domain=')) {
        const d = attr.slice(7).trim();
        if (d) domain = d;
      } else if (lc.startsWith('path=')) {
        const p = attr.slice(5).trim();
        if (p) path = p;
      } else if (lc === 'httponly') {
        http_only = true;
      } else if (lc === 'secure') {
        secure = true;
      }
    }

    out.push({ name, value, domain, path, http_only, secure });
  }
  return out;
}

export function mergePortalCookies(
  existing: PortalCookie[],
  updates: PortalCookie[]
): { cookies: PortalCookie[]; changed: boolean } {
  const prevByName = new Map<string, PortalCookie>();
  const map = new Map<string, PortalCookie>();
  for (const c of existing) {
    const name = c.name.trim();
    if (!name) continue;
    const normalized = { ...c, name };
    prevByName.set(name, normalized);
    map.set(name, normalized);
  }
  for (const u of updates) {
    const name = u.name.trim();
    if (!name || !u.value) continue;
    map.set(name, { ...u, name });
  }
  const cookies = Array.from(map.values());
  let changed = cookies.length !== existing.length;
  if (!changed) {
    for (const c of cookies) {
      const prev = prevByName.get(c.name);
      if (!prev || prev.value !== c.value) {
        changed = true;
        break;
      }
    }
  }
  return { cookies, changed };
}

export function hasUserDetCookie(cookies: PortalCookie[]): boolean {
  return cookies.some((c) => c.name.trim() === 'userDet' && c.value.trim().length > 0);
}

export function isImIssExpiringSoon(
  cookies: PortalCookie[],
  nowMs = Date.now(),
  skewMs = 15 * 60_000
): boolean {
  const imIss = cookies.find((c) => c.name.trim() === 'im_iss')?.value;
  if (!imIss) return false;
  let decoded = imIss.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // keep raw token if percent-decoding fails
  }
  const jwt = decoded.replace(/^t=/i, '').trim();
  const parts = jwt.split('.');
  if (parts.length < 2) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      exp?: unknown;
    };
    const expSec = Number(payload.exp);
    if (!Number.isFinite(expSec) || expSec <= 0) return false;
    return nowMs >= expSec * 1000 - skewMs;
  } catch {
    return false;
  }
}

function extractVisitorParam(cookies: PortalCookie[], paramName: string): string {
  const raw = cookies.find((c) => c.name.trim() === 'ImeshVisitor')?.value ?? '';
  if (!raw) return '';
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // keep raw string
  }
  for (const part of decoded.split('|')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === paramName) {
      return part.slice(eq + 1).trim();
    }
  }
  return '';
}

function extractGlidFromCookieHeader(cookieHeader: string): string {
  for (const chunk of cookieHeader.split(';')) {
    const eq = chunk.indexOf('=');
    if (eq <= 0) continue;
    const name = chunk.slice(0, eq).trim();
    if (name !== 'ImeshVisitor' && name !== 'userDet') continue;
    let val = chunk.slice(eq + 1).trim();
    try {
      val = decodeURIComponent(val);
    } catch {
      // keep raw
    }
    const m = val.match(/(?:^|\|)glid=(\d+)/i);
    if (m?.[1]) return m[1];
  }
  return '';
}

export function extractLocPrefFromCookieHeader(cookieHeader: string): string {
  for (const chunk of cookieHeader.split(';')) {
    const eq = chunk.indexOf('=');
    if (eq <= 0) continue;
    if (chunk.slice(0, eq).trim() !== 'userDet') continue;
    let val = chunk.slice(eq + 1).trim();
    try {
      val = decodeURIComponent(val);
    } catch {
      // keep raw
    }
    const m = val.match(/(?:^|\|)loc_pref=([0-9A-Za-z_-]+)/i);
    if (m?.[1]) return m[1];
  }
  return '';
}

function mergeCookieHeaderWithSetCookies(cookieHeader: string, setCookies: string[]): string {
  const map = new Map<string, string>();
  for (const chunk of cookieHeader.split(';')) {
    const eq = chunk.indexOf('=');
    if (eq > 0) {
      const k = chunk.slice(0, eq).trim();
      const v = chunk.slice(eq + 1).trim();
      if (k) map.set(k, v);
    }
  }
  for (const u of parseSetCookieStrings(setCookies)) {
    map.set(u.name, u.value);
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function fetchUserDetCookies(
  glid: string,
  cookies: PortalCookie[],
  httpFetch: IndiaMartHttpFetch = (u, init) =>
    fetch(u, init).then((r) => normalizeFetchResponse(r, false))
): Promise<PortalCookie[]> {
  const cmid = extractVisitorParam(cookies, 'cmid') || '48';
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const url = `https://seller.indiamart.com/miscreact/ajaxrequest/seller/sellerGlobal/CreateCookieUserDet?recreateUserDetCookie=0&userDetGlusrid=undefined&imeshGlusrid=${encodeURIComponent(
    glid
  )}&updateFlag=0&glidMismatch=1&userDetServiceID=undefined&userDetPSCStatus=undefined&cmid=${encodeURIComponent(
    cmid
  )}&userDetLocPref=undefined&readyflag=0`;

  const resp = await httpFetch(url, {
    method: 'POST',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Accept: '*/*',
      Origin: 'https://seller.indiamart.com',
      Referer: 'https://seller.indiamart.com/',
      Cookie: cookieHeader,
    },
    body: new URLSearchParams({
      glid,
      readyflag: '0',
      CallIsEnterprise: 'false',
      empDet: '',
      gst_disposition_value: '0',
      gst_disposition_disp_date: '0',
      updateFlag: '0',
    }).toString(),
    signal: AbortSignal.timeout(10_000),
  });

  const out = parseSetCookieStrings(getSetCookieList(resp.headers));
  if (!resp.ok) return out;
  try {
    const data = (await resp.json()) as { cookie_name?: string; cookie_val?: string };
    if (data?.cookie_val && String(data.cookie_val).trim()) {
      out.push({
        name: String(data.cookie_name || 'userDet').trim() || 'userDet',
        value: String(data.cookie_val).trim(),
        domain: '.indiamart.com',
        path: '/',
        http_only: false,
        secure: true,
      });
    }
  } catch {
    // Ignore non-JSON body and return any Set-Cookie updates
  }
  return out;
}

function settingsIncludeIndia(countries: string[]): boolean {
  return (
    countries.length === 0 ||
    countries.some((c) => {
      const lc = c.trim().toLowerCase();
      return lc === 'india' || lc === 'in';
    })
  );
}

export function isForeignOnlySettings(settings: Pick<FilterSettings, 'countries' | 'skip_domestic' | 'skip_foreign'>): boolean {
  return !settings.skip_foreign && (Boolean(settings.skip_domestic) || !settingsIncludeIndia(settings.countries));
}

export function isExplicitDomesticIndiaLead(lead: IndiaMartLead): boolean {
  const rec = lead as unknown as Record<string, unknown>;
  const iso = String(rec.FK_GL_COUNTRY_ISO ?? rec.COUNTRYISO ?? rec.country_iso ?? '').trim().toUpperCase();
  if (iso) return iso === 'IN';
  const country = String(lead.GLUSR_COUNTRY ?? '').trim().toLowerCase();
  return country === 'india' || country === 'in';
}

function isForeignCountryLead(lead: IndiaMartLead): boolean {
  const rec = lead as unknown as Record<string, unknown>;
  const iso = String(rec.FK_GL_COUNTRY_ISO ?? rec.COUNTRYISO ?? rec.country_iso ?? '').trim();
  if (iso) return iso.toUpperCase() !== 'IN';
  const country = String(lead.GLUSR_COUNTRY ?? '').trim().toLowerCase();
  return country !== '' && country !== 'india' && country !== 'in';
}

export function enrichLeadBuyMetadata(
  lead: IndiaMartLead,
  opts?: { pref?: IndiaMartFeedPref; source?: 'xmpp' | 'background' | 'manual' }
): IndiaMartLead {
  const rec = lead as unknown as Record<string, unknown>;
  const existingPref = String(lead.PREF ?? '').trim().toLowerCase();
  const isCatalog =
    opts?.pref === 'catalog' ||
    existingPref === 'catalog' ||
    existingPref.includes('catalogviews') ||
    Boolean(lead.IS_CATALOG_VIEW) ||
    String(rec.is_catalog ?? '') === '1';
  const isForeign =
    opts?.pref === 'foreign' ||
    existingPref === 'foreign' ||
    existingPref.includes('pref=foreign') ||
    isForeignCountryLead(lead);

  const resolvedPref: IndiaMartFeedPref =
    opts?.pref ??
    (isCatalog
      ? 'catalog'
      : existingPref.includes('recent')
        ? 'recent'
        : isForeign
          ? 'foreign'
          : 'relevant');

  const landingPage =
    String(rec.landingPage ?? '').trim() ||
    (resolvedPref === 'catalog'
      ? 'Catalog'
      : resolvedPref === 'foreign'
        ? 'Export'
        : resolvedPref === 'recent'
          ? 'Recent'
          : 'Relevant');

  const tsearchText =
    String(rec.tsearch_text ?? '').trim() ||
    (resolvedPref === 'catalog'
      ? 'catalog_views'
      : resolvedPref === 'foreign'
        ? opts?.source === 'xmpp'
          ? 'export_leads_recent'
          : 'export_leads_relevant'
        : resolvedPref === 'recent'
          ? 'all_buyleads'
          : opts?.source === 'xmpp'
            ? 'latestbl_Inc'
            : 'latestbl_relevant');

  const blPageLocation =
    String(rec.bl_page_location ?? '').trim() ||
    (resolvedPref === 'catalog'
      ? 'page=catalogviews#city=#mcatid=#locpref=1'
      : resolvedPref === 'foreign'
        ? 'page=recent#city=#mcatid=#locpref=3'
        : resolvedPref === 'recent'
          ? 'page=recent#city=#mcatid=#locpref=1'
          : 'page=relevant#city=#mcatid=#locpref=1');

  return {
    ...lead,
    PREF: lead.PREF ?? resolvedPref,
    ...(isCatalog ? { IS_CATALOG_VIEW: true } : {}),
    ...(opts?.source && !rec.SOURCE ? { SOURCE: opts.source } : {}),
    ...(rec.tsearch_text ? {} : { tsearch_text: tsearchText }),
    ...(rec.landingPage ? {} : { landingPage }),
    ...(rec.bl_page_location ? {} : { bl_page_location: blPageLocation }),
  };
}

/**
 * Builds the `POST /blreact/getBLDisplayData` payload matching IndiaMART's seller React app
 * (`ALL_LOCATION` `pref_city_lead: 1` for recent/catalog, `RECOMMENDED` `pref_city_lead: 0` when
 * explicitly requested or for relevant, and `FOREIGN` `LocPref: '3'` for export).
 */
export function buildBLDisplayDataPayload(
  glid: string,
  pref: IndiaMartFeedPref,
  opts?: LiveFetchOptions
) {
  const start = Math.max(1, Math.trunc(opts?.start ?? 1));
  const end = Math.max(start, Math.trunc(opts?.end ?? 20));
  const inbox = opts?.inbox ?? (pref === 'relevant' ? 'P' : '');
  const useRecommendedRecent = pref === 'recent' && opts?.recentFeedMode === 'recommended';
  const locPref =
    pref === 'foreign'
      ? '3'
      : pref === 'catalog'
        ? opts?.locPref?.trim() || '1'
        : pref === 'recent' && !useRecommendedRecent
          ? '1'
          : opts?.locPref?.trim() || '1';
  const prefCityLead =
    pref === 'foreign' || pref === 'catalog' || (pref === 'recent' && !useRecommendedRecent)
      ? 1
      : 0;
  return {
    LocPref: locPref,
    stateid: '',
    city: '',
    iso: '',
    pref_city_lead: prefCityLead,
    glusrid: glid,
    inbox,
    offer: '',
    offer_type: 'B',
    start,
    end,
    UsageTyp: '',
    quantity: '',
    is_email: '',
    is_gst: '',
    is_catalog: pref === 'catalog' ? '1' : '',
    is_mobnum: '',
    is_busname: '',
    mcatid: '',
    sov: '',
    eov: null,
    enqType: '',
    expired: '',
  };
}

/**
 * Queries `POST /blreact/getBLDisplayData` before SSR HTML on all feeds (`recent`,
 * `foreign`, `catalog`, `relevant`) so explicit `ALL_LOCATION` / `EXPORT_RECENT` /
 * `CATALOG` / `RECOMMENDED` payloads avoid heavy SSR Cloud Armor 429 cooldowns.
 */
export function shouldUseDisplayDataFastPathFirst(
  _pref: IndiaMartFeedPref
): boolean {
  return true;
}

async function defaultIndiaMartFetcher(
  pref: IndiaMartFeedPref,
  cookieHeader: string,
  fetchOpts?: LiveFetchOptions,
  httpFetch: IndiaMartHttpFetch = (u, init) =>
    fetch(u, init).then((r) => normalizeFetchResponse(r, false))
): Promise<{
  status: number;
  location?: string;
  retryAfterHeader?: string | null;
  setCookies?: string[];
  html: string;
}> {
  const collectedSetCookies: string[] = [];
  const glid = extractGlidFromCookieHeader(cookieHeader);
  const locPref = extractLocPrefFromCookieHeader(cookieHeader);
  const payload = glid
    ? buildBLDisplayDataPayload(glid, pref, {
        ...(fetchOpts ?? {}),
        locPref: pref === 'recent' && fetchOpts?.recentFeedMode !== 'recommended'
          ? '1'
          : fetchOpts?.locPref ?? locPref,
      })
    : null;
  const refererPref = pref === 'catalog' ? 'catalogviews' : pref;

  const fetchDisplayData = async (
    activeCookieHeader: string
  ): Promise<{
    status: number;
    retryAfterHeader: string | null;
    htmlChunk: string;
    authErrorHtml?: string;
  } | null> => {
    if (!glid || !payload) return null;
    try {
      const displayResp = await httpFetch('https://seller.indiamart.com/blreact/getBLDisplayData', {
        method: 'POST',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Content-Type': 'application/json',
          Accept: '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
          Origin: 'https://seller.indiamart.com',
          Referer: `https://seller.indiamart.com/bltxn/?pref=${refererPref}`,
          'sec-fetch-dest': 'empty',
          'sec-fetch-mode': 'cors',
          'sec-fetch-site': 'same-origin',
          Cookie: activeCookieHeader,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      collectedSetCookies.push(...getSetCookieList(displayResp.headers));
      const retryHdr = displayResp.headers.get('retry-after');
      if (displayResp.status === 429) {
        return { status: 429, retryAfterHeader: retryHdr, htmlChunk: '' };
      }
      if (displayResp.status === 401 || displayResp.status === 402) {
        return { status: displayResp.status, retryAfterHeader: retryHdr, htmlChunk: '' };
      }
      if (displayResp.status === 403 && !displayResp.viaGateway) {
        const preview = await displayResp.text().catch(() => '');
        if (isCloudArmor403(displayResp.status, displayResp.headers, preview)) {
          return { status: 403, retryAfterHeader: retryHdr, htmlChunk: preview };
        }
      }
      if (!displayResp.ok) return null;

      const dispJson = (await displayResp.json()) as {
        CODE?: number | string;
        MESSAGE?: string;
        DisplayList?: unknown[];
        bl_page_location?: string;
        rateLimit?: { isActive?: boolean; retryAfterSeconds?: number | string };
      };
      const dispCode = Number(dispJson?.CODE);
      if (dispCode === 401 || dispCode === 402) {
        return {
          status: 200,
          retryAfterHeader: retryHdr,
          htmlChunk: '',
          authErrorHtml: `<script>window.__BL_DATA__=${JSON.stringify({ response: { CODE: dispJson.CODE, MESSAGE: dispJson.MESSAGE } })}</script>`,
        };
      }
      if (dispCode === 429 || dispJson?.rateLimit?.isActive) {
        const bodyRetry = Number(dispJson?.rateLimit?.retryAfterSeconds);
        const effectiveRetryHdr =
          Number.isFinite(bodyRetry) && bodyRetry > 0
            ? String(Math.ceil(bodyRetry))
            : retryHdr;
        return {
          status: 429,
          retryAfterHeader: effectiveRetryHdr,
          htmlChunk: `<script>window.__BL_DATA__=${JSON.stringify({
            response: { CODE: 429, MESSAGE: dispJson?.MESSAGE || 'Too Many Requests' },
            rateLimit: {
              isActive: true,
              retryAfterSeconds: Number.isFinite(bodyRetry) && bodyRetry > 0 ? bodyRetry : undefined,
            },
          })}</script>`,
        };
      }
      if (dispCode === 204 || Array.isArray(dispJson?.DisplayList)) {
        const blLoc = String(dispJson.bl_page_location ?? '').trim();
        const landingPage =
          pref === 'catalog'
            ? 'Catalog'
            : pref === 'foreign'
              ? 'Export'
              : pref === 'recent'
                ? 'Recent'
                : 'Relevant';
        const tsearchText =
          pref === 'catalog'
            ? 'catalog_views'
            : pref === 'foreign'
              ? payload.inbox === 'P'
                ? 'export_leads_relevant'
                : 'export_leads_recent'
              : pref === 'recent'
                ? 'all_buyleads'
                : 'latestbl_relevant';
        return {
          status: 200,
          retryAfterHeader: retryHdr,
          htmlChunk: `<script id="__BL_DISPLAY_DATA__" type="application/json">${JSON.stringify({
            PREF: pref,
            IS_CATALOG_VIEW: pref === 'catalog',
            landingPage,
            tsearch_text: tsearchText,
            bl_page_location: blLoc,
            DisplayList: Array.isArray(dispJson?.DisplayList) ? dispJson.DisplayList : [],
          })}</script>`,
        };
      }
    } catch {
      // Ignore transient getBLDisplayData errors so HTML fallback still runs cleanly
    }
    return null;
  };

  // Query getBLDisplayData JSON API first across all feeds so explicit ALL_LOCATION / EXPORT_RECENT /
  // RECOMMENDED filters bypass saved SSR filters and avoid Cloud Armor SSR 429 throttling.
  if (glid && shouldUseDisplayDataFastPathFirst(pref)) {
    const fast = await fetchDisplayData(cookieHeader);
    if (fast) {
      if (
        fast.status === 429 ||
        fast.status === 401 ||
        fast.status === 402 ||
        fast.status === 403 ||
        fast.authErrorHtml
      ) {
        return {
          status: fast.status,
          retryAfterHeader: fast.retryAfterHeader,
          setCookies: collectedSetCookies,
          html: fast.authErrorHtml ?? fast.htmlChunk ?? '',
        };
      }
      if (fast.htmlChunk) {
        return {
          status: 200,
          retryAfterHeader: fast.retryAfterHeader,
          setCookies: collectedSetCookies,
          html: fast.htmlChunk,
        };
      }
    }
  }

  const resp = await httpFetch(`https://seller.indiamart.com/bltxn/?pref=${refererPref}`, {
    headers: {
      Cookie: cookieHeader,
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      Referer: 'https://seller.indiamart.com/bltxn/?pref=recent',
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  collectedSetCookies.push(...getSetCookieList(resp.headers));
  let html = resp.ok || resp.status === 429 || resp.status === 403 ? await resp.text() : '';
  let effectiveStatus = resp.status;
  let retryAfterHeader = resp.headers.get('retry-after');

  if (
    resp.ok &&
    !html.includes('ETO_OFR_ID') &&
    !extractIndiaMartAuthError(html, resp.status) &&
    !extractIndiaMartRateLimit(html, resp.status, retryAfterHeader).limited &&
    glid
  ) {
    const mergedCookieHeader =
      collectedSetCookies.length > 0
        ? mergeCookieHeaderWithSetCookies(cookieHeader, collectedSetCookies)
        : cookieHeader;
    const fallback = await fetchDisplayData(mergedCookieHeader);
    if (fallback) {
      if (fallback.status === 429 || fallback.status === 401 || fallback.status === 402) {
        effectiveStatus = fallback.status;
        retryAfterHeader = fallback.retryAfterHeader ?? retryAfterHeader;
      } else if (fallback.authErrorHtml) {
        html = fallback.authErrorHtml;
      } else if (fallback.htmlChunk) {
        html += fallback.htmlChunk;
      }
    }
  }

  return {
    status: effectiveStatus,
    location: resp.headers.get('location') ?? undefined,
    retryAfterHeader,
    setCookies: collectedSetCookies,
    html,
  };
}

interface BlDataPayload {
  rateLimit?: { isActive?: boolean; retryAfterSeconds?: number | string };
  response?: { CODE?: number | string; MESSAGE?: string; STATUS?: string };
}

function extractBlData(html: string): BlDataPayload | null {
  const blIdx = html.indexOf('window.__BL_DATA__');
  if (blIdx < 0) return null;
  const braceIdx = html.indexOf('{', blIdx);
  if (braceIdx < 0) return null;
  const parsed = extractBalancedJson(html, braceIdx);
  return parsed && typeof parsed === 'object' ? (parsed as BlDataPayload) : null;
}

/**
 * Detects IndiaMART session expiry (`401`/`402` or embedded `window.__BL_DATA__.response.CODE === 401`
 * `"Authentication Failed"`) even when `/bltxn/` returns HTTP 200 SSR HTML.
 */
export function extractIndiaMartAuthError(html: string, status: number): string | null {
  if (status === 401 || status === 402) {
    return `HTTP ${status} Authentication Failed`;
  }
  const parsed = extractBlData(html);
  if (!parsed?.response) return null;
  const code = Number(parsed.response.CODE);
  const msg = String(parsed.response.MESSAGE ?? '').trim();
  const msgLc = msg.toLowerCase();
  if (
    code === 401 ||
    code === 402 ||
    msgLc.includes('authentication failed') ||
    msgLc.includes('session expired')
  ) {
    return `${Number.isFinite(code) && code > 0 ? code : 401} ${msg || 'Authentication Failed'}`.trim();
  }
  return null;
}

/**
 * Detects IndiaMART Cloud Armor / `window.__BL_DATA__` 429 rate-limit responses and
 * returns a bounded retry cooldown in seconds.
 */
export function extractIndiaMartRateLimit(
  html: string,
  status: number,
  retryAfterHeader?: string | null
): { limited: boolean; retryAfterSeconds: number } {
  const headerRetry = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  const clampRetry = (raw: number) => Math.min(900, Math.max(15, Math.ceil(raw)));

  if (status === 429) {
    return {
      limited: true,
      retryAfterSeconds: Number.isFinite(headerRetry) && headerRetry > 0 ? clampRetry(headerRetry) : 180,
    };
  }

  const parsed = extractBlData(html);
  if (parsed) {
    const code = Number(parsed.response?.CODE);
    const rlActive = Boolean(parsed.rateLimit?.isActive);
    if (rlActive || code === 429) {
      const bodyRetry = Number(parsed.rateLimit?.retryAfterSeconds);
      const rawRetry =
        Number.isFinite(bodyRetry) && bodyRetry > 0
          ? bodyRetry
          : Number.isFinite(headerRetry) && headerRetry > 0
            ? headerRetry
            : 180;
      return { limited: true, retryAfterSeconds: clampRetry(rawRetry) };
    }
  }

  return { limited: false, retryAfterSeconds: 0 };
}

function extractBalancedJson(text: string, openIdx: number): unknown | null {
  const openCh = text[openIdx];
  const closeCh = openCh === '{' ? '}' : openCh === '[' ? ']' : '';
  if (!closeCh) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(openIdx, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function extractIndiaMartLeadsFromHtml(html: string): IndiaMartLead[] {
  const leads = new Map<string, IndiaMartLead>();

  const scriptRe = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  const walk = (node: unknown, ctx?: Record<string, unknown>) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, ctx);
      return;
    }
    const obj = node as Record<string, unknown>;
    const nextCtx: Record<string, unknown> = {
      ...(ctx ?? {}),
      ...(typeof obj.bl_page_location === 'string' && obj.bl_page_location.trim()
        ? { bl_page_location: obj.bl_page_location }
        : {}),
      ...(typeof obj.landingPage === 'string' && obj.landingPage.trim()
        ? { landingPage: obj.landingPage }
        : {}),
      ...(typeof obj.tsearch_text === 'string' && obj.tsearch_text.trim()
        ? { tsearch_text: obj.tsearch_text }
        : {}),
      ...(typeof obj.PREF === 'string' && obj.PREF.trim() ? { PREF: obj.PREF } : {}),
      ...(typeof obj.IS_CATALOG_VIEW === 'boolean'
        ? { IS_CATALOG_VIEW: obj.IS_CATALOG_VIEW }
        : String(obj.is_catalog ?? '') === '1'
          ? { IS_CATALOG_VIEW: true }
          : {}),
    };
    if (typeof obj.ETO_OFR_ID === 'string' || typeof obj.ETO_OFR_ID === 'number') {
      const id = String(obj.ETO_OFR_ID).trim();
      if (id && !leads.has(id)) {
        const addDetails = Array.isArray(obj.ETO_OFR_ADDITIONAL_DETAILS)
          ? (obj.ETO_OFR_ADDITIONAL_DETAILS[0] as Record<string, unknown> | undefined)
          : (obj.ETO_OFR_ADDITIONAL_DETAILS as Record<string, unknown> | undefined);
        const resolvedCatalogView =
          Boolean(obj.IS_CATALOG_VIEW ?? nextCtx.IS_CATALOG_VIEW ?? false) ||
          String(obj.is_catalog ?? '') === '1';
        leads.set(id, {
          ...nextCtx,
          ...obj,
          ...(resolvedCatalogView ? { IS_CATALOG_VIEW: true } : {}),
          ETO_OFR_ID: id,
          ETO_OFR_TITLE: String(obj.ETO_OFR_TITLE ?? 'IndiaMART Lead'),
          ETO_OFR_DESC: String(obj.ETO_OFR_DESC ?? ''),
          ETO_OFR_GLCAT_MCAT_NAME: String(obj.ETO_OFR_GLCAT_MCAT_NAME ?? ''),
          FK_GLCAT_MCAT_ID: String(obj.FK_GLCAT_MCAT_ID ?? ''),
          ETO_OFR_ADDITIONAL_DETAILS: obj.ETO_OFR_ADDITIONAL_DETAILS ?? {},
          ETO_OFR_BUYER_IS_MOB_VERF: obj.ETO_OFR_BUYER_IS_MOB_VERF ?? 0,
          ETO_OFR_EMAIL_VERIFIED: obj.ETO_OFR_EMAIL_VERIFIED ?? 0,
          BY_LEAD_TYPE: String(obj.BY_LEAD_TYPE ?? 'B'),
          is_whatsapp_active:
            obj.is_whatsapp_active ??
            addDetails?.is_whatsapp_active ??
            addDetails?.IS_WHATSAPP_ACTIVE ??
            0,
          GLUSR_COUNTRY: String(obj.GLUSR_COUNTRY ?? ''),
          BLDATETIME: String(obj.BLDATETIME ?? new Date().toISOString()),
        });
      }
      return;
    }
    for (const v of Object.values(obj)) walk(v, nextCtx);
  };

  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(html)) !== null) {
    const body = match[1];
    if (!body.includes('ETO_OFR_ID')) continue;

    // 1. Prefer window.__BL_DATA__ = {...} if present
    const blIdx = body.indexOf('window.__BL_DATA__');
    if (blIdx >= 0) {
      const braceIdx = body.indexOf('{', blIdx);
      if (braceIdx >= 0) {
        const parsed = extractBalancedJson(body, braceIdx);
        if (parsed) walk(parsed);
      }
      continue;
    }

    // 2. Fallback: parse Next.js __NEXT_DATA__ or raw JSON script blocks
    const jsonStart = body.indexOf('{');
    const arrStart = body.indexOf('[');
    const start =
      jsonStart >= 0 && arrStart >= 0 ? Math.min(jsonStart, arrStart) : Math.max(jsonStart, arrStart);
    if (start >= 0) {
      const parsed = extractBalancedJson(body, start);
      if (parsed) walk(parsed);
    }
  }

  return Array.from(leads.values());
}
