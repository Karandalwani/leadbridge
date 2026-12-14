/**
 * Local SQLite persistence (`node:sqlite` DatabaseSync), AES-256-GCM cookie vault,
 * scrypt password hashing, and first-boot seed data (`student@leadbridge.local`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FilterSettings, IndiaMartLead, PortalCookie } from './yamux/frames.js';

export const DEFAULT_ALLOW_HOSTS = [
  'seller.indiamart.com',
  'mapi.indiamart.com',
  'indiamart.com',
];

export const DEFAULT_FILTER_SETTINGS: FilterSettings = {
  min_buyer_age_months: null,
  keywords: ['hydraulic', 'pump', 'valve', 'cnc', 'steel'],
  quantity_keywords: [],
  countries: ['India', 'United Arab Emirates', 'United States'],
  countries_rules: [],
  keyword_rules: [],
  negative_keywords: ['used', 'scrap', 'job', 'internship'],
  matching_type: 'any',
  mobile_required: true,
  phone_filter: 'available',
  recent_feed_mode: 'all',
  email_required: false,
  whatsapp_required: false,
  max_lead_age_minutes: 120,
  payment_methods: [],
  catalog_view: true,
  skip_already_seen: true,
  skip_foreign: false,
  skip_domestic: false,
  allow_non_lapsable: true,
  weekly_balance_lapsable: true,
  rejected_leads_capture: true,
  live_buy_enabled: false,
};

export type SubscriptionDuration = '1m' | '3m' | '6m' | '1y' | 'custom';

export interface SubscriptionPlanRow {
  id: string;
  name: string;
  duration: SubscriptionDuration;
  duration_days: number;
  max_leads_subscription: number;
  default_daily_limit: number;
  active: number;
  created_at: string;
  updated_at: string;
}

export interface LeadStatsSummary {
  leads1d: number;
  leads7d: number;
  leads1m: number;
  leadsSubscription: number;
  dryRun1d: number;
  dryRun7d: number;
  dryRun1m: number;
  rejected1d: number;
  failed1d: number;
}

export function normalizeSubscriptionDuration(raw?: string | null): SubscriptionDuration {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '1m' || s === '30d' || s === '1_month' || s === '1 month') return '1m';
  if (s === '3m' || s === '90d' || s === '3_months' || s === '3 months') return '3m';
  if (s === '6m' || s === '180d' || s === '6_months' || s === '6 months') return '6m';
  if (s === '1y' || s === '365d' || s === '12m' || s === '1_year' || s === '1 year') return '1y';
  return 'custom';
}

export function durationToDays(duration: SubscriptionDuration): number {
  switch (duration) {
    case '1m':
      return 30;
    case '3m':
      return 90;
    case '6m':
      return 180;
    case '1y':
      return 365;
    default:
      return 30;
  }
}

export function addSubscriptionDuration(startIso: string, duration: SubscriptionDuration): string {
  const start = new Date(startIso);
  const base = Number.isNaN(start.getTime()) ? new Date() : start;
  const months = duration === '1m' ? 1 : duration === '3m' ? 3 : duration === '6m' ? 6 : duration === '1y' ? 12 : 1;
  const end = new Date(base.getTime());
  end.setUTCMonth(end.getUTCMonth() + months);
  return end.toISOString();
}

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  subscription_status: string;
  gateway_disabled: number;
  im_account_id: string | null;
  firebase_uid?: string | null;
  plan?: string;
  subscription_duration?: SubscriptionDuration | string;
  subscription_started_at?: string | null;
  subscription_expires_at?: string | null;
  subscription_lead_limit?: number;
  daily_lead_limit?: number;
  lead_capture_paused?: number;
  filters_locked?: number;
  default_settings_json?: string | null;
  created_at?: string;
}

export interface IndiaMartBalanceDetails {
  indiaBalance: number;
  yearlyLapsable: number;
  weeklyLapsable: number;
  weeklyAllocated: number;
  weeklyConsumed: number;
  dailyBonus: number;
  dailyAllocated: number;
  weeklyLapseDate: string | null;
  exportBalance: number;
  hostingExpAvailable: number;
  weeklyExpAvailable: number;
  weeklyExpAllotted: number;
  weeklyExpDate: string | null;
  priorityAvailable: number;
  priorityAllocated: number;
  glusrCreditsAv: number;
  updatedAt: string;
}

export interface BehaviorConfig {
  autopilotRunning: boolean;
  mode: 'auto' | 'manual';
  dailyLimit: number;
  weeklyTarget: number;
  allowNonLapsable: boolean;
  skipSunday: boolean;
  skipQuantityFilter: boolean;
  skipKeywordLimit: boolean;
  skipCountryLimit: boolean;
  skipContactFilter: boolean;
}

export interface AutoReplyConfig {
  buyLeadsEnabled: boolean;
  enquiriesEnabled: boolean;
  repeatEnquiries: boolean;
  buyLeadMessage: string;
  enquiryMessage: string;
}

export const DEFAULT_BEHAVIOR_CONFIG: BehaviorConfig = {
  autopilotRunning: false,
  mode: 'auto',
  dailyLimit: 10,
  weeklyTarget: 25,
  allowNonLapsable: true,
  skipSunday: false,
  skipQuantityFilter: false,
  skipKeywordLimit: false,
  skipCountryLimit: false,
  skipContactFilter: false,
};

export const DEFAULT_AUTOREPLY_CONFIG: AutoReplyConfig = {
  buyLeadsEnabled: true,
  enquiriesEnabled: false,
  repeatEnquiries: false,
  buyLeadMessage:
    'Thank you for your requirement on IndiaMART. We are a verified supplier and can share pricing, GST invoice, and dispatch timelines right away.',
  enquiryMessage:
    'Hello! Thanks for reaching out. Please share required quantity and delivery location for our best quote.',
};

export interface IndiaMartAccountRow {
  id: string;
  user_id: string;
  glid: string;
  account_name: string;
  owner_name: string;
  cookies_enc: string;
  status: string;
  settings_json: string;
  clicks_done: number;
  click_limit: number;
  balance: number;
  export_balance: number;
  weekly_balance_lapsable: number;
  balance_details_json: string;
  behavior_json?: string;
  autoreply_json?: string;
  last_verified_at: string;
  updated_at: string;
}

export interface GatewayDeviceRow {
  sid: string;
  user_id: string;
  account_id: string | null;
  device_name: string;
  platform: string;
  app_version: string;
  gateway_token: string;
  allow_hosts_json: string;
  vpn_allowed: number;
  paired: number;
  last_seen_at: string | null;
}

export interface LeadRecordRow {
  id: string;
  user_id: string;
  account_id: string;
  ofr_id: string;
  title: string;
  description: string;
  mcat_name: string;
  mcat_id: string;
  country: string;
  buyer_name: string | null;
  buyer_mobile: string | null;
  buyer_email: string | null;
  mob_verified: number;
  email_verified: number;
  whatsapp_active: number;
  lead_type: string;
  status: string;
  rejection_reason: string | null;
  matched_keyword: string | null;
  raw_json: string;
  cursor_a: number;
  cursor_b: number;
  lead_time: string;
  created_at: string;
}

export { hashPassword };

function hashPassword(password: string, salt = crypto.randomBytes(16).toString('hex')): string {
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hex] = stored.split(':');
  if (!salt || !hex) return false;
  const derived = crypto.scryptSync(password, salt, 32);
  const expected = Buffer.from(hex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export class LocalDatabase {
  readonly db: DatabaseSync;
  private readonly encKey: Buffer;

  constructor(dataDir: string, dbPath?: string) {
    if (!dbPath || dbPath !== ':memory:') {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    const resolvedDb = dbPath ?? path.join(dataDir, 'leadbridge.db');
    this.db = new DatabaseSync(resolvedDb);
    this.encKey = loadOrCreateEncryptionKey(dataDir);
    this.migrate();
    this.seedDefaultPlans();
    this.seedDemoUser();
  }

  private migrate(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        subscription_status TEXT NOT NULL DEFAULT 'active',
        gateway_disabled INTEGER NOT NULL DEFAULT 0,
        im_account_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS socket_tickets (
        ticket TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        account_id TEXT,
        expires_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS indiamart_accounts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        glid TEXT NOT NULL,
        account_name TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        cookies_enc TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'connected',
        settings_json TEXT NOT NULL,
        clicks_done INTEGER NOT NULL DEFAULT 0,
        click_limit INTEGER NOT NULL DEFAULT 0,
        balance INTEGER NOT NULL DEFAULT 0,
        export_balance INTEGER NOT NULL DEFAULT 0,
        weekly_balance_lapsable INTEGER NOT NULL DEFAULT 0,
        balance_details_json TEXT NOT NULL DEFAULT '{}',
        last_verified_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS gateway_devices (
        sid TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        account_id TEXT,
        device_name TEXT NOT NULL,
        platform TEXT NOT NULL,
        app_version TEXT NOT NULL,
        gateway_token TEXT NOT NULL,
        allow_hosts_json TEXT NOT NULL,
        vpn_allowed INTEGER NOT NULL DEFAULT 0,
        paired INTEGER NOT NULL DEFAULT 1,
        last_seen_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        code TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        account_id TEXT,
        sid TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS leads (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        ofr_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        mcat_name TEXT NOT NULL,
        mcat_id TEXT NOT NULL,
        country TEXT NOT NULL,
        buyer_name TEXT,
        buyer_mobile TEXT,
        buyer_email TEXT,
        mob_verified INTEGER NOT NULL DEFAULT 0,
        email_verified INTEGER NOT NULL DEFAULT 0,
        whatsapp_active INTEGER NOT NULL DEFAULT 0,
        lead_type TEXT NOT NULL DEFAULT 'B',
        status TEXT NOT NULL,
        rejection_reason TEXT,
        matched_keyword TEXT,
        raw_json TEXT NOT NULL,
        cursor_a INTEGER NOT NULL,
        cursor_b INTEGER NOT NULL,
        lead_time TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(user_id, account_id, ofr_id)
      );

      CREATE TABLE IF NOT EXISTS gateway_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        account_id TEXT,
        sid TEXT,
        direction TEXT NOT NULL,
        frame_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        proc_ms INTEGER NOT NULL DEFAULT 0,
        net_ms INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subscription_plans (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        duration TEXT NOT NULL,
        duration_days INTEGER NOT NULL,
        max_leads_subscription INTEGER NOT NULL DEFAULT 0,
        default_daily_limit INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const userCols = this.db
      .prepare('PRAGMA table_info(users)')
      .all() as Array<{ name: string }>;
    const userColNames = new Set(userCols.map((c) => c.name));
    if (!userColNames.has('firebase_uid')) {
      this.db.exec('ALTER TABLE users ADD COLUMN firebase_uid TEXT');
    }
    if (!userColNames.has('plan')) {
      this.db.exec("ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'pending'");
    }
    if (!userColNames.has('subscription_expires_at')) {
      this.db.exec('ALTER TABLE users ADD COLUMN subscription_expires_at TEXT');
    }
    if (!userColNames.has('subscription_duration')) {
      this.db.exec("ALTER TABLE users ADD COLUMN subscription_duration TEXT NOT NULL DEFAULT '1m'");
    }
    if (!userColNames.has('subscription_started_at')) {
      this.db.exec('ALTER TABLE users ADD COLUMN subscription_started_at TEXT');
    }
    if (!userColNames.has('subscription_lead_limit')) {
      this.db.exec('ALTER TABLE users ADD COLUMN subscription_lead_limit INTEGER NOT NULL DEFAULT 0');
    }
    if (!userColNames.has('daily_lead_limit')) {
      this.db.exec('ALTER TABLE users ADD COLUMN daily_lead_limit INTEGER NOT NULL DEFAULT 0');
    }
    if (!userColNames.has('lead_capture_paused')) {
      this.db.exec('ALTER TABLE users ADD COLUMN lead_capture_paused INTEGER NOT NULL DEFAULT 0');
    }
    if (!userColNames.has('filters_locked')) {
      this.db.exec('ALTER TABLE users ADD COLUMN filters_locked INTEGER NOT NULL DEFAULT 0');
    }
    if (!userColNames.has('default_settings_json')) {
      this.db.exec('ALTER TABLE users ADD COLUMN default_settings_json TEXT');
    }

    const cols = this.db
      .prepare('PRAGMA table_info(indiamart_accounts)')
      .all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has('export_balance')) {
      this.db.exec('ALTER TABLE indiamart_accounts ADD COLUMN export_balance INTEGER NOT NULL DEFAULT 0');
    }
    if (!colNames.has('balance_details_json')) {
      this.db.exec(
        "ALTER TABLE indiamart_accounts ADD COLUMN balance_details_json TEXT NOT NULL DEFAULT '{}'"
      );
    }
    if (!colNames.has('behavior_json')) {
      this.db.exec(
        "ALTER TABLE indiamart_accounts ADD COLUMN behavior_json TEXT NOT NULL DEFAULT '{}'"
      );
    }
    if (!colNames.has('autoreply_json')) {
      this.db.exec(
        "ALTER TABLE indiamart_accounts ADD COLUMN autoreply_json TEXT NOT NULL DEFAULT '{}'"
      );
    }
    // Backfill Mobile/Email availability on previously captured IndiaMART leads
    // where BY_LEAD_TYPE '1' (mobile-only) or '3' (mobile + email) had MOB_VERF=0.
    this.db.exec(`
      UPDATE leads SET mob_verified = 1 WHERE mob_verified = 0 AND lead_type IN ('1', '3');
      UPDATE leads SET email_verified = 1 WHERE email_verified = 0 AND lead_type IN ('2', '3');
    `);
  }

  private seedDefaultPlans(): void {
    const cnt = this.db.prepare('SELECT COUNT(*) AS cnt FROM subscription_plans').get() as {
      cnt: number;
    };
    if ((cnt?.cnt ?? 0) > 0) return;

    const now = new Date().toISOString();
    const defaults: Array<{
      id: string;
      name: string;
      duration: SubscriptionDuration;
      days: number;
      maxLeads: number;
      daily: number;
    }> = [
      { id: 'plan-1m', name: 'Monthly Starter (1 Month)', duration: '1m', days: 30, maxLeads: 300, daily: 15 },
      { id: 'plan-3m', name: 'Quarterly Growth (3 Months)', duration: '3m', days: 90, maxLeads: 1000, daily: 20 },
      { id: 'plan-6m', name: 'Half-Yearly Pro (6 Months)', duration: '6m', days: 180, maxLeads: 2500, daily: 25 },
      { id: 'plan-1y', name: 'Annual Enterprise (1 Year)', duration: '1y', days: 365, maxLeads: 0, daily: 0 },
    ];
    const stmt = this.db.prepare(
      `INSERT INTO subscription_plans
       (id, name, duration, duration_days, max_leads_subscription, default_daily_limit, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
    );
    for (const p of defaults) {
      stmt.run(p.id, p.name, p.duration, p.days, p.maxLeads, p.daily, now, now);
    }
  }

  private seedDemoUser(): void {
    const demoDisabled =
      process.env.ALLOW_LOCAL_DEMO === '0' ||
      (Boolean(process.env.FIREBASE_WEB_API_KEY) && process.env.ALLOW_LOCAL_DEMO !== '1');
    if (demoDisabled) {
      return;
    }

    const existing = this.db
      .prepare('SELECT id, password_hash FROM users WHERE email = ?')
      .get('student@leadbridge.local') as { id: string; password_hash: string } | undefined;
    if (existing) {
      // Migrate earlier default demo password (`password123`) to `School@123`
      if (verifyPassword('password123', existing.password_hash)) {
        this.db
          .prepare('UPDATE users SET password_hash = ? WHERE id = ?')
          .run(hashPassword('School@123'), existing.id);
      }
      return;
    }

    const now = new Date().toISOString();
    const userId = 'usr-student-1';
    this.db
      .prepare(
        `INSERT INTO users (id, email, password_hash, name, subscription_status, gateway_disabled, im_account_id, created_at)
         VALUES (?, ?, ?, ?, 'active', 0, NULL, ?)`
      )
      .run(
        userId,
        'student@leadbridge.local',
        hashPassword('School@123'),
        'LeadBridge Student Demo',
        now
      );
  }

  encryptCookies(cookies: PortalCookie[]): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.encKey, iv);
    const plain = Buffer.from(JSON.stringify(cookies), 'utf8');
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: enc.toString('base64'),
    });
  }

  decryptCookies(blob: string): PortalCookie[] {
    const parsed = JSON.parse(blob) as { iv: string; tag: string; data: string };
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      this.encKey,
      Buffer.from(parsed.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(plain.toString('utf8')) as PortalCookie[];
  }

  createSession(userId: string): string {
    const token = crypto.randomBytes(32).toString('hex');
    const now = new Date();
    const expires = new Date(now.getTime() + 7 * 86_400_000).toISOString();
    this.db
      .prepare('INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(token, userId, expires, now.toISOString());
    return token;
  }

  getUserBySession(token: string): UserRow | undefined {
    const row = this.db
      .prepare(
        `SELECT u.* FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token = ? AND s.expires_at > ?`
      )
      .get(token, new Date().toISOString()) as UserRow | undefined;
    return row;
  }

  deleteSession(token: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  }

  revokeUserSessions(userId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    this.db.prepare('DELETE FROM socket_tickets WHERE user_id = ?').run(userId);
  }

  getUserByUidOrId(uidOrId: string): UserRow | undefined {
    return this.db
      .prepare('SELECT * FROM users WHERE id = ? OR firebase_uid = ? LIMIT 1')
      .get(uidOrId, uidOrId) as UserRow | undefined;
  }

  upsertFirebaseUser(params: {
    uid: string;
    email: string;
    name: string;
    subscription_status?: 'active' | 'inactive';
    plan?: string;
    gateway_disabled?: boolean;
    subscription_duration?: SubscriptionDuration | string;
    subscription_started_at?: string | null;
    subscription_expires_at?: string | null;
    subscription_lead_limit?: number;
    daily_lead_limit?: number;
    lead_capture_paused?: boolean;
    filters_locked?: boolean;
    syncSubscription?: boolean;
  }): UserRow {
    const email = params.email.trim().toLowerCase();
    const existing = this.db
      .prepare(
        'SELECT * FROM users WHERE firebase_uid = ? OR id = ? OR LOWER(email) = ? LIMIT 1'
      )
      .get(params.uid, params.uid, email) as UserRow | undefined;

    if (!existing) {
      const now = new Date().toISOString();
      const randomSecret = hashPassword(crypto.randomBytes(24).toString('hex'));
      const subStatus = params.subscription_status ?? 'inactive';
      const plan = params.plan ?? (subStatus === 'active' ? 'commercial' : 'pending');
      const duration = params.subscription_duration
        ? normalizeSubscriptionDuration(params.subscription_duration)
        : '1m';
      this.db
        .prepare(
          `INSERT INTO users (
             id, email, password_hash, name, subscription_status, gateway_disabled,
             im_account_id, firebase_uid, plan, subscription_duration, subscription_started_at,
             subscription_expires_at, subscription_lead_limit, daily_lead_limit,
             lead_capture_paused, filters_locked, created_at
           )
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.uid,
          email,
          randomSecret,
          params.name.trim() || email.split('@')[0] || 'LeadBridge User',
          subStatus,
          params.gateway_disabled ? 1 : 0,
          params.uid,
          plan,
          duration,
          params.subscription_started_at ?? null,
          params.subscription_expires_at ?? null,
          Math.max(0, Number(params.subscription_lead_limit ?? 0) || 0),
          Math.max(0, Number(params.daily_lead_limit ?? 0) || 0),
          params.lead_capture_paused ? 1 : 0,
          params.filters_locked ? 1 : 0,
          now
        );
      return this.getUserByUidOrId(params.uid)!;
    }

    const nextName = params.name.trim() || existing.name;
    if (params.syncSubscription) {
      const subStatus =
        params.subscription_status ??
        (existing.subscription_status === 'active' ? 'active' : 'inactive');
      const plan = params.plan ?? existing.plan ?? (subStatus === 'active' ? 'commercial' : 'pending');
      const duration =
        params.subscription_duration !== undefined
          ? normalizeSubscriptionDuration(params.subscription_duration)
          : (existing.subscription_duration ?? '1m');
      this.db
        .prepare(
          `UPDATE users
             SET firebase_uid = ?, email = ?, name = ?,
                 subscription_status = ?, plan = ?, gateway_disabled = ?,
                 subscription_duration = ?, subscription_started_at = ?, subscription_expires_at = ?,
                 subscription_lead_limit = ?, daily_lead_limit = ?,
                 lead_capture_paused = ?, filters_locked = ?
           WHERE id = ?`
        )
        .run(
          params.uid,
          email,
          nextName,
          subStatus,
          plan,
          params.gateway_disabled !== undefined
            ? params.gateway_disabled
              ? 1
              : 0
            : existing.gateway_disabled,
          duration,
          params.subscription_started_at !== undefined
            ? params.subscription_started_at
            : (existing.subscription_started_at ?? null),
          params.subscription_expires_at !== undefined
            ? params.subscription_expires_at
            : (existing.subscription_expires_at ?? null),
          params.subscription_lead_limit !== undefined
            ? Math.max(0, Number(params.subscription_lead_limit) || 0)
            : (existing.subscription_lead_limit ?? 0),
          params.daily_lead_limit !== undefined
            ? Math.max(0, Number(params.daily_lead_limit) || 0)
            : (existing.daily_lead_limit ?? 0),
          params.lead_capture_paused !== undefined
            ? params.lead_capture_paused
              ? 1
              : 0
            : (existing.lead_capture_paused ?? 0),
          params.filters_locked !== undefined
            ? params.filters_locked
              ? 1
              : 0
            : (existing.filters_locked ?? 0),
          existing.id
        );
    } else {
      this.db
        .prepare('UPDATE users SET firebase_uid = ?, email = ?, name = ? WHERE id = ?')
        .run(params.uid, email, nextName, existing.id);
    }
    return (this.db.prepare('SELECT * FROM users WHERE id = ?').get(existing.id) ??
      undefined) as unknown as UserRow;
  }

  updateUserSubscription(
    uidOrId: string,
    patch: {
      subscription_status: 'active' | 'inactive';
      plan?: string;
      gateway_disabled?: boolean;
      subscription_duration?: SubscriptionDuration | string;
      subscription_started_at?: string | null;
      subscription_expires_at?: string | null;
      subscription_lead_limit?: number;
      daily_lead_limit?: number;
      lead_capture_paused?: boolean;
      filters_locked?: boolean;
    }
  ): UserRow | undefined {
    const existing = this.getUserByUidOrId(uidOrId);
    if (!existing) return undefined;
    const plan = patch.plan ?? (patch.subscription_status === 'active' ? 'commercial' : 'pending');
    const duration =
      patch.subscription_duration !== undefined
        ? normalizeSubscriptionDuration(patch.subscription_duration)
        : (existing.subscription_duration ?? '1m');
    this.db
      .prepare(
        `UPDATE users
            SET subscription_status = ?, plan = ?, gateway_disabled = ?,
                subscription_duration = ?, subscription_started_at = ?, subscription_expires_at = ?,
                subscription_lead_limit = ?, daily_lead_limit = ?,
                lead_capture_paused = ?, filters_locked = ?
          WHERE id = ?`
      )
      .run(
        patch.subscription_status,
        plan,
        patch.gateway_disabled !== undefined
          ? patch.gateway_disabled
            ? 1
            : 0
          : existing.gateway_disabled,
        duration,
        patch.subscription_started_at !== undefined
          ? patch.subscription_started_at
          : (existing.subscription_started_at ?? null),
        patch.subscription_expires_at !== undefined
          ? patch.subscription_expires_at
          : (existing.subscription_expires_at ?? null),
        patch.subscription_lead_limit !== undefined
          ? Math.max(0, Number(patch.subscription_lead_limit) || 0)
          : (existing.subscription_lead_limit ?? 0),
        patch.daily_lead_limit !== undefined
          ? Math.max(0, Number(patch.daily_lead_limit) || 0)
          : (existing.daily_lead_limit ?? 0),
        patch.lead_capture_paused !== undefined
          ? patch.lead_capture_paused
            ? 1
            : 0
          : (existing.lead_capture_paused ?? 0),
        patch.filters_locked !== undefined
          ? patch.filters_locked
            ? 1
            : 0
          : (existing.filters_locked ?? 0),
        existing.id
      );
    return (this.db.prepare('SELECT * FROM users WHERE id = ?').get(existing.id) ??
      undefined) as unknown as UserRow | undefined;
  }

  listPlans(): SubscriptionPlanRow[] {
    return this.db
      .prepare('SELECT * FROM subscription_plans ORDER BY duration_days ASC, created_at ASC')
      .all() as unknown as SubscriptionPlanRow[];
  }

  getPlan(id: string): SubscriptionPlanRow | undefined {
    return this.db
      .prepare('SELECT * FROM subscription_plans WHERE id = ?')
      .get(id) as unknown as SubscriptionPlanRow | undefined;
  }

  upsertPlan(input: {
    id?: string;
    name: string;
    duration: SubscriptionDuration | string;
    max_leads_subscription?: number;
    default_daily_limit?: number;
    active?: boolean;
  }): SubscriptionPlanRow {
    const duration = normalizeSubscriptionDuration(input.duration);
    const id =
      input.id?.trim() ||
      `plan-${duration}-${crypto.randomBytes(3).toString('hex')}`;
    const existing = this.getPlan(id);
    const now = new Date().toISOString();
    const days = durationToDays(duration);
    const maxLeads = Math.max(0, Math.floor(Number(input.max_leads_subscription ?? 0) || 0));
    const daily = Math.max(0, Math.floor(Number(input.default_daily_limit ?? 0) || 0));
    const active = input.active === false ? 0 : 1;

    if (existing) {
      this.db
        .prepare(
          `UPDATE subscription_plans
              SET name = ?, duration = ?, duration_days = ?, max_leads_subscription = ?,
                  default_daily_limit = ?, active = ?, updated_at = ?
            WHERE id = ?`
        )
        .run(input.name.trim(), duration, days, maxLeads, daily, active, now, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO subscription_plans
           (id, name, duration, duration_days, max_leads_subscription, default_daily_limit, active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, input.name.trim(), duration, days, maxLeads, daily, active, now, now);
    }
    return this.getPlan(id)!;
  }

  deletePlan(id: string): boolean {
    const info = this.db.prepare('DELETE FROM subscription_plans WHERE id = ?').run(id);
    return Number(info.changes ?? 0) > 0;
  }

  private normalizeFilterSettings(
    parsed: Partial<FilterSettings> | null | undefined,
    prev?: Partial<FilterSettings>
  ): FilterSettings {
    const merged: FilterSettings = { ...DEFAULT_FILTER_SETTINGS, ...(parsed ?? {}) };
    const explicitPhone =
      parsed?.phone_filter === 'any' ||
      parsed?.phone_filter === 'available' ||
      parsed?.phone_filter === 'verified'
        ? parsed.phone_filter
        : undefined;
    if (explicitPhone && (!prev || explicitPhone !== prev.phone_filter)) {
      merged.phone_filter = explicitPhone;
      merged.mobile_required = explicitPhone !== 'any';
    } else if (
      typeof parsed?.mobile_required === 'boolean' &&
      (!prev || parsed.mobile_required !== prev.mobile_required || !explicitPhone)
    ) {
      merged.phone_filter = merged.mobile_required
        ? explicitPhone === 'verified'
          ? 'verified'
          : 'available'
        : 'any';
    } else if (explicitPhone) {
      merged.phone_filter = explicitPhone;
      merged.mobile_required = explicitPhone !== 'any';
    } else {
      merged.phone_filter = merged.mobile_required ? 'available' : 'any';
    }
    merged.recent_feed_mode =
      parsed?.recent_feed_mode === 'recommended' ? 'recommended' : 'all';
    return merged;
  }

  getEffectiveUserSettings(userId: string): FilterSettings {
    const acct = this.getActiveAccount(userId);
    if (acct?.settings_json) {
      try {
        return this.normalizeFilterSettings(
          JSON.parse(acct.settings_json) as Partial<FilterSettings>
        );
      } catch {
        // fall through to user default_settings_json
      }
    }
    const user = this.db
      .prepare('SELECT default_settings_json FROM users WHERE id = ?')
      .get(userId) as { default_settings_json?: string | null } | undefined;
    if (user?.default_settings_json) {
      try {
        return this.normalizeFilterSettings(
          JSON.parse(user.default_settings_json) as Partial<FilterSettings>
        );
      } catch {
        // ignore invalid json
      }
    }
    return { ...DEFAULT_FILTER_SETTINGS };
  }

  updateUserSettings(userId: string, nextSettings: FilterSettings): FilterSettings {
    const prev = this.getEffectiveUserSettings(userId);
    const merged = this.normalizeFilterSettings(nextSettings, prev);
    const serialized = JSON.stringify(merged);
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE users SET default_settings_json = ? WHERE id = ?')
      .run(serialized, userId);
    this.db
      .prepare('UPDATE indiamart_accounts SET settings_json = ?, updated_at = ? WHERE user_id = ?')
      .run(serialized, now, userId);
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    } catch {
      // ignore checkpoint errors if another reader holds snapshot
    }
    return merged;
  }

  getUserLeadStats(userId: string, subscriptionStartedAt?: string | null): LeadStatsSummary {
    const nowMs = Date.now();
    const d1 = new Date(nowMs - 1 * 86_400_000).toISOString();
    const d7 = new Date(nowMs - 7 * 86_400_000).toISOString();
    const d30 = new Date(nowMs - 30 * 86_400_000).toISOString();
    const subStart = subscriptionStartedAt && subscriptionStartedAt.trim() ? subscriptionStartedAt : '1970-01-01T00:00:00.000Z';

    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'bought' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS leads1d,
           COALESCE(SUM(CASE WHEN status = 'bought' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS leads7d,
           COALESCE(SUM(CASE WHEN status = 'bought' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS leads1m,
           COALESCE(SUM(CASE WHEN status = 'bought' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS leadsSubscription,
           COALESCE(SUM(CASE WHEN status = 'dry_run' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS dryRun1d,
           COALESCE(SUM(CASE WHEN status = 'dry_run' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS dryRun7d,
           COALESCE(SUM(CASE WHEN status = 'dry_run' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS dryRun1m,
           COALESCE(SUM(CASE WHEN status = 'rejected' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS rejected1d,
           COALESCE(SUM(CASE WHEN status = 'failed' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS failed1d
         FROM leads
         WHERE user_id = ?`
      )
      .get(d1, d7, d30, subStart, d1, d7, d30, d1, d1, userId) as Partial<LeadStatsSummary> | undefined;

    return {
      leads1d: Number(row?.leads1d ?? 0),
      leads7d: Number(row?.leads7d ?? 0),
      leads1m: Number(row?.leads1m ?? 0),
      leadsSubscription: Number(row?.leadsSubscription ?? 0),
      dryRun1d: Number(row?.dryRun1d ?? 0),
      dryRun7d: Number(row?.dryRun7d ?? 0),
      dryRun1m: Number(row?.dryRun1m ?? 0),
      rejected1d: Number(row?.rejected1d ?? 0),
      failed1d: Number(row?.failed1d ?? 0),
    };
  }

  getGlobalLeadStats(): {
    leads1d: number;
    leads7d: number;
    leads1m: number;
    dryRun1d: number;
    dryRun7d: number;
    dryRun1m: number;
    rejected1m: number;
    failed1m: number;
    totalUsers: number;
    activeUsers: number;
    unactivatedUsers: number;
    pausedUsers: number;
    days: Array<{ day: string; total: number; bought: number; dry_run: number; rejected: number; failed: number }>;
  } {
    const nowMs = Date.now();
    const d1 = new Date(nowMs - 1 * 86_400_000).toISOString();
    const d7 = new Date(nowMs - 7 * 86_400_000).toISOString();
    const d30 = new Date(nowMs - 30 * 86_400_000).toISOString();

    const leadsRow = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'bought' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS leads1d,
           COALESCE(SUM(CASE WHEN status = 'bought' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS leads7d,
           COALESCE(SUM(CASE WHEN status = 'bought' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS leads1m,
           COALESCE(SUM(CASE WHEN status = 'dry_run' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS dryRun1d,
           COALESCE(SUM(CASE WHEN status = 'dry_run' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS dryRun7d,
           COALESCE(SUM(CASE WHEN status = 'dry_run' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS dryRun1m,
           COALESCE(SUM(CASE WHEN status = 'rejected' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS rejected1m,
           COALESCE(SUM(CASE WHEN status = 'failed' AND created_at >= ? THEN 1 ELSE 0 END), 0) AS failed1m
         FROM leads`
      )
      .get(d1, d7, d30, d1, d7, d30, d30, d30) as Record<string, number> | undefined;

    const usersRow = this.db
      .prepare(
        `SELECT
           COUNT(*) AS totalUsers,
           COALESCE(SUM(CASE WHEN subscription_status = 'active' THEN 1 ELSE 0 END), 0) AS activeUsers,
           COALESCE(SUM(CASE WHEN subscription_status != 'active' THEN 1 ELSE 0 END), 0) AS unactivatedUsers,
           COALESCE(SUM(CASE WHEN lead_capture_paused = 1 THEN 1 ELSE 0 END), 0) AS pausedUsers
         FROM users`
      )
      .get() as Record<string, number> | undefined;

    const days = this.db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day,
                COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN status = 'bought' THEN 1 ELSE 0 END), 0) AS bought,
                COALESCE(SUM(CASE WHEN status = 'dry_run' THEN 1 ELSE 0 END), 0) AS dry_run,
                COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected,
                COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed
         FROM leads
         WHERE created_at >= ?
         GROUP BY day
         ORDER BY day DESC
         LIMIT 30`
      )
      .all(d30) as Array<{
      day: string;
      total: number;
      bought: number;
      dry_run: number;
      rejected: number;
      failed: number;
    }>;

    return {
      leads1d: Number(leadsRow?.leads1d ?? 0),
      leads7d: Number(leadsRow?.leads7d ?? 0),
      leads1m: Number(leadsRow?.leads1m ?? 0),
      dryRun1d: Number(leadsRow?.dryRun1d ?? 0),
      dryRun7d: Number(leadsRow?.dryRun7d ?? 0),
      dryRun1m: Number(leadsRow?.dryRun1m ?? 0),
      rejected1m: Number(leadsRow?.rejected1m ?? 0),
      failed1m: Number(leadsRow?.failed1m ?? 0),
      totalUsers: Number(usersRow?.totalUsers ?? 0),
      activeUsers: Number(usersRow?.activeUsers ?? 0),
      unactivatedUsers: Number(usersRow?.unactivatedUsers ?? 0),
      pausedUsers: Number(usersRow?.pausedUsers ?? 0),
      days,
    };
  }

  listAllUsersWithStats(): Array<
    UserRow & {
      account: IndiaMartAccountRow | null;
      stats: LeadStatsSummary;
      settings: FilterSettings;
      behavior: BehaviorConfig;
    }
  > {
    const users = this.db
      .prepare('SELECT * FROM users ORDER BY created_at DESC, email ASC')
      .all() as unknown as UserRow[];
    return users.map((u) => {
      const account = this.getActiveAccount(u.id) ?? null;
      const stats = this.getUserLeadStats(u.id, u.subscription_started_at ?? null);
      const settings = this.getEffectiveUserSettings(u.id);
      let behavior: BehaviorConfig = { ...DEFAULT_BEHAVIOR_CONFIG };
      if (account?.behavior_json) {
        try {
          behavior = { ...DEFAULT_BEHAVIOR_CONFIG, ...JSON.parse(account.behavior_json) };
        } catch {
          // ignore
        }
      }
      return {
        ...u,
        account,
        stats,
        settings,
        behavior,
      };
    });
  }

  issueSocketTicket(userId: string, accountId: string | null): string {
    const ticket = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 60_000;
    this.db
      .prepare(
        'INSERT INTO socket_tickets (ticket, user_id, account_id, expires_at, used) VALUES (?, ?, ?, ?, 0)'
      )
      .run(ticket, userId, accountId, expiresAt);
    return ticket;
  }

  consumeSocketTicket(ticket: string): { userId: string; accountId: string | null } | null {
    const row = this.db
      .prepare('SELECT ticket, user_id, account_id, expires_at, used FROM socket_tickets WHERE ticket = ?')
      .get(ticket) as
      | { ticket: string; user_id: string; account_id: string | null; expires_at: number; used: number }
      | undefined;
    if (!row || row.used || row.expires_at < Date.now()) {
      return null;
    }
    this.db.prepare('UPDATE socket_tickets SET used = 1 WHERE ticket = ?').run(ticket);
    return { userId: row.user_id, accountId: row.account_id };
  }

  upsertIndiaMartAccount(params: {
    userId: string;
    glid: string;
    accountName: string;
    ownerName: string;
    cookies: PortalCookie[];
  }): IndiaMartAccountRow {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT * FROM indiamart_accounts WHERE user_id = ? AND glid = ? LIMIT 1')
      .get(params.userId, params.glid) as IndiaMartAccountRow | undefined;

    let id = existing?.id ?? `im-${params.glid}`;
    if (!existing) {
      const idTaken = this.db
        .prepare('SELECT 1 FROM indiamart_accounts WHERE id = ? LIMIT 1')
        .get(id);
      if (idTaken) {
        const userSuffix = crypto.createHash('sha256').update(params.userId).digest('hex').slice(0, 8);
        id = `im-${params.glid}-${userSuffix}`;
      }
    }

    const enc = this.encryptCookies(params.cookies);
    if (existing) {
      this.db
        .prepare(
          `UPDATE indiamart_accounts
           SET account_name = ?, owner_name = ?, cookies_enc = ?, status = 'connected',
               last_verified_at = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`
        )
        .run(params.accountName, params.ownerName, enc, now, now, id, params.userId);
    } else {
      const priorAcct = this.getActiveAccount(params.userId);
      const userSettingsRow = this.db
        .prepare('SELECT default_settings_json FROM users WHERE id = ?')
        .get(params.userId) as { default_settings_json?: string | null } | undefined;
      const initialSettingsJson =
        priorAcct?.settings_json ||
        userSettingsRow?.default_settings_json ||
        JSON.stringify(DEFAULT_FILTER_SETTINGS);
      this.db
        .prepare(
          `INSERT INTO indiamart_accounts
           (id, user_id, glid, account_name, owner_name, cookies_enc, status, settings_json, clicks_done, click_limit, balance, export_balance, weekly_balance_lapsable, balance_details_json, last_verified_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'connected', ?, 0, 0, 0, 0, 0, '{}', ?, ?)`
        )
        .run(
          id,
          params.userId,
          params.glid,
          params.accountName,
          params.ownerName,
          enc,
          initialSettingsJson,
          now,
          now
        );
    }

    this.db.prepare('UPDATE users SET im_account_id = ? WHERE id = ?').run(id, params.userId);
    this.db
      .prepare(
        "UPDATE indiamart_accounts SET status = 'disconnected' WHERE user_id = ? AND id != ? AND status = 'connected'"
      )
      .run(params.userId, id);
    return this.db
      .prepare('SELECT * FROM indiamart_accounts WHERE id = ? AND user_id = ?')
      .get(id, params.userId) as unknown as IndiaMartAccountRow;
  }

  updateAccountBalance(accountId: string, details: IndiaMartBalanceDetails): IndiaMartAccountRow | undefined {
    const clickLimit = details.weeklyAllocated > 0
      ? details.weeklyAllocated
      : details.weeklyExpAllotted;
    this.db
      .prepare(
        `UPDATE indiamart_accounts
         SET balance = ?,
             export_balance = ?,
             weekly_balance_lapsable = ?,
             clicks_done = ?,
             click_limit = ?,
             balance_details_json = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        details.indiaBalance,
        details.exportBalance,
        details.weeklyLapsable,
        details.weeklyConsumed,
        clickLimit,
        JSON.stringify(details),
        details.updatedAt,
        accountId
      );
    return this.db
      .prepare('SELECT * FROM indiamart_accounts WHERE id = ?')
      .get(accountId) as unknown as IndiaMartAccountRow | undefined;
  }

  getActiveAccount(userId: string): IndiaMartAccountRow | undefined {
    const user = this.db.prepare('SELECT im_account_id FROM users WHERE id = ?').get(userId) as
      | { im_account_id: string | null }
      | undefined;
    if (user?.im_account_id) {
      const acct = this.db
        .prepare('SELECT * FROM indiamart_accounts WHERE id = ? AND user_id = ?')
        .get(user.im_account_id, userId) as IndiaMartAccountRow | undefined;
      if (acct) return acct;
    }
    return this.db
      .prepare('SELECT * FROM indiamart_accounts WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(userId) as IndiaMartAccountRow | undefined;
  }

  nextLeadCursors(): { cursorA: number; cursorB: number } {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(cursor_a), 0) AS maxA FROM leads')
      .get() as { maxA: number };
    const cursorA = (row?.maxA ?? 0) + 1;
    const cursorB = Date.now();
    return { cursorA, cursorB };
  }

  upsertLead(params: {
    userId: string;
    accountId: string;
    lead: IndiaMartLead;
    status: string;
    rejectionReason?: string | null;
    matchedKeyword?: string | null;
    buyerName?: string | null;
    buyerMobile?: string | null;
    buyerEmail?: string | null;
  }): LeadRecordRow {
    const { cursorA, cursorB } = this.nextLeadCursors();
    const now = new Date().toISOString();
    const id = `${params.accountId}:${params.lead.ETO_OFR_ID}`;

    const { mobAvailable, emailAvailable, whatsappActive } = computeLeadContactFlags(params.lead);

    this.db
      .prepare(
        `INSERT INTO leads (
          id, user_id, account_id, ofr_id, title, description, mcat_name, mcat_id,
          country, buyer_name, buyer_mobile, buyer_email, mob_verified, email_verified,
          whatsapp_active, lead_type, status, rejection_reason, matched_keyword,
          raw_json, cursor_a, cursor_b, lead_time, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, account_id, ofr_id) DO UPDATE SET
          status = excluded.status,
          rejection_reason = excluded.rejection_reason,
          mob_verified = MAX(leads.mob_verified, excluded.mob_verified),
          email_verified = MAX(leads.email_verified, excluded.email_verified),
          whatsapp_active = MAX(leads.whatsapp_active, excluded.whatsapp_active),
          matched_keyword = COALESCE(excluded.matched_keyword, leads.matched_keyword),
          buyer_name = COALESCE(excluded.buyer_name, leads.buyer_name),
          buyer_mobile = COALESCE(excluded.buyer_mobile, leads.buyer_mobile),
          buyer_email = COALESCE(excluded.buyer_email, leads.buyer_email),
          cursor_a = excluded.cursor_a,
          cursor_b = excluded.cursor_b`
      )
      .run(
        id,
        params.userId,
        params.accountId,
        params.lead.ETO_OFR_ID,
        params.lead.ETO_OFR_TITLE,
        params.lead.ETO_OFR_DESC,
        params.lead.ETO_OFR_GLCAT_MCAT_NAME,
        params.lead.FK_GLCAT_MCAT_ID,
        params.lead.GLUSR_COUNTRY,
        params.buyerName ?? null,
        params.buyerMobile ?? null,
        params.buyerEmail ?? null,
        mobAvailable,
        emailAvailable,
        whatsappActive,
        params.lead.BY_LEAD_TYPE || 'B',
        params.status,
        params.rejectionReason ?? null,
        params.matchedKeyword ?? null,
        JSON.stringify(params.lead),
        cursorA,
        cursorB,
        params.lead.BLDATETIME || now,
        now
      );

    return this.db.prepare('SELECT * FROM leads WHERE id = ?').get(id) as unknown as LeadRecordRow;
  }

  recordGatewayEvent(ev: {
    userId: string;
    accountId?: string | null;
    sid?: string | null;
    direction: 'in' | 'out' | 'mux';
    frameType: string;
    summary: string;
    procMs?: number;
    netMs?: number;
    payload: unknown;
  }): void {
    this.db
      .prepare(
        `INSERT INTO gateway_events (user_id, account_id, sid, direction, frame_type, summary, proc_ms, net_ms, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ev.userId,
        ev.accountId ?? null,
        ev.sid ?? null,
        ev.direction,
        ev.frameType,
        ev.summary,
        ev.procMs ?? 0,
        ev.netMs ?? 0,
        JSON.stringify(ev.payload),
        new Date().toISOString()
      );
  }
}

function loadOrCreateEncryptionKey(dataDir: string): Buffer {
  if (dataDir === ':memory:') {
    return crypto.randomBytes(32);
  }
  const secretPath = path.join(dataDir, 'server-secrets.json');
  if (fs.existsSync(secretPath)) {
    const raw = JSON.parse(fs.readFileSync(secretPath, 'utf8')) as { cookieKeyBase64: string };
    return Buffer.from(raw.cookieKeyBase64, 'base64');
  }
  const key = crypto.randomBytes(32);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    secretPath,
    JSON.stringify({ cookieKeyBase64: key.toString('base64') }, null, 2)
  );
  return key;
}

function isTruthyFlag(v: unknown): boolean {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'yes' || s === 'y' || s === 'verified';
  }
  return false;
}

function hasNonEmptyString(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0;
}

export function computeLeadContactFlags(lead: IndiaMartLead): {
  mobAvailable: number;
  emailAvailable: number;
  whatsappActive: number;
} {
  const leadType = String(lead.BY_LEAD_TYPE ?? '').trim();
  const raw = lead as unknown as Record<string, unknown>;
  const addDetails = Array.isArray(lead.ETO_OFR_ADDITIONAL_DETAILS)
    ? (lead.ETO_OFR_ADDITIONAL_DETAILS[0] as Record<string, unknown> | undefined)
    : (lead.ETO_OFR_ADDITIONAL_DETAILS as Record<string, unknown> | undefined);

  const mobAvailable =
    isTruthyFlag(lead.ETO_OFR_BUYER_IS_MOB_VERF) ||
    leadType === '1' ||
    leadType === '3' ||
    hasNonEmptyString(raw.GLUSR_USR_PH_MOBILE) ||
    hasNonEmptyString(raw.GLUSR_USR_PH_NUMBER)
      ? 1
      : 0;

  const emailAvailable =
    isTruthyFlag(lead.ETO_OFR_EMAIL_VERIFIED) ||
    leadType === '2' ||
    leadType === '3' ||
    hasNonEmptyString(raw.GLUSR_USR_EMAIL)
      ? 1
      : 0;

  const whatsappActive =
    isTruthyFlag(lead.is_whatsapp_active) ||
    isTruthyFlag(addDetails?.is_whatsapp_active) ||
    isTruthyFlag(addDetails?.IS_WHATSAPP_ACTIVE)
      ? 1
      : 0;

  return { mobAvailable, emailAvailable, whatsappActive };
}
