/**
 * Zero-bloat Firebase Authentication (REST + RS256 ID Token cryptographic verification)
 * and Cloud Firestore user/subscription sync for commercial multi-user deployments.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

export interface FirebaseServiceConfig {
  webApiKey: string;
  projectId: string;
  clientEmail: string;
  privateKey: string;
  usersCollection: string;
  sendEmailVerification: boolean;
}

export interface FirebaseAuthUser {
  uid: string;
  email: string;
  name: string;
  idToken: string;
  refreshToken?: string;
  emailVerified: boolean;
}

export interface FirestoreSubscriptionRecord {
  uid: string;
  email?: string;
  name?: string;
  subscription_status: 'active' | 'inactive';
  plan: string;
  gateway_disabled: boolean;
  subscription_duration?: string;
  subscription_started_at?: string | null;
  subscription_expires_at: string | null;
  subscription_lead_limit?: number;
  daily_lead_limit?: number;
  lead_capture_paused?: boolean;
  filters_locked?: boolean;
  leads_captured_in_subscription?: number;
}

export class FirebaseAuthError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export function loadFirebaseConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): FirebaseServiceConfig {
  const webApiKey = String(env.FIREBASE_WEB_API_KEY || '').trim();
  let projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
  let clientEmail = String(env.FIREBASE_CLIENT_EMAIL || '').trim();
  let privateKey = String(env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();

  const rawJson = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  const jsonPath = String(
    env.FIREBASE_SERVICE_ACCOUNT_PATH || env.GOOGLE_APPLICATION_CREDENTIALS || ''
  ).trim();

  let saRaw = rawJson;
  if (!saRaw && jsonPath && fs.existsSync(jsonPath)) {
    try {
      saRaw = fs.readFileSync(jsonPath, 'utf8');
    } catch {
      // Ignore unreadable credentials file
    }
  }
  if (saRaw) {
    try {
      const parsed = JSON.parse(saRaw) as {
        project_id?: string;
        client_email?: string;
        private_key?: string;
      };
      if (!projectId && parsed.project_id) projectId = String(parsed.project_id).trim();
      if (!clientEmail && parsed.client_email) clientEmail = String(parsed.client_email).trim();
      if (!privateKey && parsed.private_key) {
        privateKey = String(parsed.private_key).replace(/\\n/g, '\n').trim();
      }
    } catch {
      // Ignore malformed service account JSON
    }
  }

  return {
    webApiKey,
    projectId,
    clientEmail,
    privateKey,
    usersCollection: String(env.FIREBASE_USERS_COLLECTION || 'users').trim() || 'users',
    sendEmailVerification: env.FIREBASE_SEND_EMAIL_VERIFICATION === '1',
  };
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

function mapFirebaseRestError(codeRaw: string): { status: number; code: string; message: string } {
  const code = codeRaw.split(':')[0].trim().toUpperCase();
  switch (code) {
    case 'EMAIL_EXISTS':
      return {
        status: 409,
        code: 'EMAIL_EXISTS',
        message: 'An account with this email already exists in Firebase.',
      };
    case 'INVALID_EMAIL':
      return { status: 400, code: 'INVALID_EMAIL', message: 'Please enter a valid email address.' };
    case 'WEAK_PASSWORD':
      return {
        status: 400,
        code: 'WEAK_PASSWORD',
        message: 'Password must be at least 6 characters long.',
      };
    case 'INVALID_LOGIN_CREDENTIALS':
    case 'INVALID_PASSWORD':
    case 'EMAIL_NOT_FOUND':
      return {
        status: 401,
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password.',
      };
    case 'USER_DISABLED':
      return {
        status: 403,
        code: 'USER_DISABLED',
        message: 'This Firebase account has been disabled.',
      };
    case 'TOO_MANY_ATTEMPTS_TRY_LATER':
      return {
        status: 429,
        code: 'TOO_MANY_ATTEMPTS',
        message: 'Too many attempts. Please try again after a few minutes.',
      };
    case 'OPERATION_NOT_ALLOWED':
      return {
        status: 400,
        code: 'OPERATION_NOT_ALLOWED',
        message: 'Email/Password sign-in is not enabled in Firebase Authentication.',
      };
    default:
      return {
        status: 400,
        code: code || 'FIREBASE_AUTH_ERROR',
        message: codeRaw || 'Firebase authentication failed.',
      };
  }
}

function normalizeSubscriptionStatus(
  rawStatus: string | undefined,
  expiresAt: string | null
): 'active' | 'inactive' {
  const status = String(rawStatus ?? '').trim().toLowerCase() === 'active' ? 'active' : 'inactive';
  if (status === 'active' && expiresAt) {
    const expMs = Date.parse(expiresAt);
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      return 'inactive';
    }
  }
  return status;
}

function fromFirestoreFields(fields: Record<string, Record<string, unknown>> | undefined): {
  uid?: string;
  email?: string;
  name?: string;
  subscription_status: 'active' | 'inactive';
  plan: string;
  gateway_disabled: boolean;
  subscription_duration?: string;
  subscription_started_at?: string | null;
  subscription_expires_at: string | null;
  subscription_lead_limit?: number;
  daily_lead_limit?: number;
  lead_capture_paused?: boolean;
  filters_locked?: boolean;
  leads_captured_in_subscription?: number;
} {
  const str = (k: string) => {
    const f = fields?.[k];
    if (!f) return undefined;
    if (typeof f.stringValue === 'string') return f.stringValue;
    if (typeof f.timestampValue === 'string') return f.timestampValue;
    return undefined;
  };
  const num = (k: string) => {
    const f = fields?.[k];
    if (!f) return undefined;
    if (f.integerValue !== undefined) {
      const n = Number(f.integerValue);
      return Number.isFinite(n) ? n : undefined;
    }
    if (typeof f.doubleValue === 'number' && Number.isFinite(f.doubleValue)) {
      return f.doubleValue;
    }
    return undefined;
  };
  const bool = (k: string) => Boolean(fields?.[k]?.booleanValue);

  const expiresAt = str('subscription_expires_at') ?? null;
  const subStatus = normalizeSubscriptionStatus(str('subscription_status'), expiresAt);
  return {
    uid: str('uid'),
    email: str('email'),
    name: str('name'),
    subscription_status: subStatus,
    plan: str('plan') || (subStatus === 'active' ? 'commercial' : 'pending'),
    gateway_disabled: bool('gateway_disabled'),
    subscription_duration: str('subscription_duration'),
    subscription_started_at: str('subscription_started_at') ?? null,
    subscription_expires_at: expiresAt,
    subscription_lead_limit: num('subscription_lead_limit'),
    daily_lead_limit: num('daily_lead_limit'),
    lead_capture_paused: bool('lead_capture_paused'),
    filters_locked: bool('filters_locked'),
    leads_captured_in_subscription: num('leads_captured_in_subscription'),
  };
}

function toFirestoreValue(v: unknown): Record<string, unknown> {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number' && Number.isFinite(v)) {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  return { stringValue: String(v) };
}

export class FirebaseService {
  private readonly cfg: FirebaseServiceConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly overrideCerts?: Record<string, string>;

  private cachedCerts: { certs: Record<string, string>; expiresAtMs: number } | null = null;
  private cachedAccessToken: { token: string; expiresAtMs: number } | null = null;
  private readonly subCache = new Map<
    string,
    { record: FirestoreSubscriptionRecord; expiresAtMs: number }
  >();

  constructor(opts?: {
    config?: Partial<FirebaseServiceConfig>;
    fetchImpl?: typeof fetch;
    overrideCerts?: Record<string, string>;
  }) {
    const base = loadFirebaseConfigFromEnv();
    this.cfg = { ...base, ...(opts?.config ?? {}) };
    this.fetchImpl = opts?.fetchImpl ?? fetch;
    this.overrideCerts = opts?.overrideCerts;
  }

  isAuthConfigured(): boolean {
    return Boolean(this.cfg.webApiKey);
  }

  isTokenVerificationConfigured(): boolean {
    return Boolean(this.cfg.projectId);
  }

  isFirestoreConfigured(): boolean {
    return Boolean(this.cfg.projectId && this.cfg.clientEmail && this.cfg.privateKey);
  }

  getProjectId(): string {
    return this.cfg.projectId;
  }

  invalidateSubscriptionCache(uid: string): void {
    this.subCache.delete(uid);
  }

  async signUpWithEmail(params: {
    email: string;
    password: string;
    name?: string;
  }): Promise<FirebaseAuthUser> {
    if (!this.cfg.webApiKey) {
      throw new FirebaseAuthError(503, 'FIREBASE_NOT_CONFIGURED', 'FIREBASE_WEB_API_KEY is missing.');
    }
    const email = params.email.trim().toLowerCase();
    const res = await this.fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${encodeURIComponent(this.cfg.webApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: params.password, returnSecureToken: true }),
      }
    );
    const json = (await res.json()) as {
      localId?: string;
      email?: string;
      idToken?: string;
      refreshToken?: string;
      displayName?: string;
      error?: { message?: string };
    };
    if (!res.ok || !json.localId || !json.idToken) {
      const mapped = mapFirebaseRestError(json.error?.message || `HTTP_${res.status}`);
      throw new FirebaseAuthError(mapped.status, mapped.code, mapped.message);
    }

    const displayName = params.name?.trim() || json.displayName || email.split('@')[0] || 'User';
    if (params.name?.trim()) {
      await this.fetchImpl(
        `https://identitytoolkit.googleapis.com/v1/accounts:update?key=${encodeURIComponent(this.cfg.webApiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idToken: json.idToken,
            displayName,
            returnSecureToken: false,
          }),
        }
      ).catch(() => {});
    }

    if (this.cfg.sendEmailVerification) {
      await this.fetchImpl(
        `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${encodeURIComponent(this.cfg.webApiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestType: 'VERIFY_EMAIL', idToken: json.idToken }),
        }
      ).catch(() => {});
    }

    return {
      uid: json.localId,
      email: (json.email || email).toLowerCase(),
      name: displayName,
      idToken: json.idToken,
      refreshToken: json.refreshToken,
      emailVerified: false,
    };
  }

  async signInWithEmail(params: {
    email: string;
    password: string;
  }): Promise<FirebaseAuthUser> {
    if (!this.cfg.webApiKey) {
      throw new FirebaseAuthError(503, 'FIREBASE_NOT_CONFIGURED', 'FIREBASE_WEB_API_KEY is missing.');
    }
    const email = params.email.trim().toLowerCase();
    const res = await this.fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(this.cfg.webApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: params.password, returnSecureToken: true }),
      }
    );
    const json = (await res.json()) as {
      localId?: string;
      email?: string;
      idToken?: string;
      refreshToken?: string;
      displayName?: string;
      error?: { message?: string };
    };
    if (!res.ok || !json.localId || !json.idToken) {
      const mapped = mapFirebaseRestError(json.error?.message || `HTTP_${res.status}`);
      throw new FirebaseAuthError(mapped.status, mapped.code, mapped.message);
    }

    return {
      uid: json.localId,
      email: (json.email || email).toLowerCase(),
      name: json.displayName?.trim() || email.split('@')[0] || 'User',
      idToken: json.idToken,
      refreshToken: json.refreshToken,
      emailVerified: true,
    };
  }

  async changePasswordWithCurrentPassword(params: {
    email: string;
    currentPassword: string;
    newPassword: string;
  }): Promise<void> {
    const signed = await this.signInWithEmail({
      email: params.email,
      password: params.currentPassword,
    });
    const res = await this.fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/accounts:update?key=${encodeURIComponent(this.cfg.webApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken: signed.idToken,
          password: params.newPassword,
          returnSecureToken: false,
        }),
      }
    );
    const json = (await res.json()) as { error?: { message?: string } };
    if (!res.ok) {
      const mapped = mapFirebaseRestError(json.error?.message || `HTTP_${res.status}`);
      throw new FirebaseAuthError(mapped.status, mapped.code, mapped.message);
    }
  }

  async sendPasswordReset(email: string): Promise<void> {
    if (!this.cfg.webApiKey) {
      throw new FirebaseAuthError(503, 'FIREBASE_NOT_CONFIGURED', 'FIREBASE_WEB_API_KEY is missing.');
    }
    const res = await this.fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${encodeURIComponent(this.cfg.webApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestType: 'PASSWORD_RESET',
          email: email.trim().toLowerCase(),
        }),
      }
    );
    const json = (await res.json()) as { error?: { message?: string } };
    if (!res.ok) {
      const mapped = mapFirebaseRestError(json.error?.message || `HTTP_${res.status}`);
      throw new FirebaseAuthError(mapped.status, mapped.code, mapped.message);
    }
  }

  private async getSecureTokenCerts(): Promise<Record<string, string>> {
    if (this.overrideCerts) {
      return this.overrideCerts;
    }
    const now = Date.now();
    if (this.cachedCerts && this.cachedCerts.expiresAtMs > now) {
      return this.cachedCerts.certs;
    }
    const resp = await this.fetchImpl(
      'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
    );
    if (!resp.ok) {
      throw new FirebaseAuthError(502, 'CERT_FETCH_FAILED', 'Unable to fetch Firebase verification certificates.');
    }
    const certs = (await resp.json()) as Record<string, string>;
    const cc = resp.headers.get('cache-control') || '';
    const match = cc.match(/max-age=(\d+)/i);
    const ttlSec = match ? Math.max(60, Number(match[1])) : 3600;
    this.cachedCerts = { certs, expiresAtMs: now + ttlSec * 1000 };
    return certs;
  }

  async verifyIdToken(idToken: string): Promise<{
    uid: string;
    email: string;
    name: string;
    emailVerified: boolean;
  }> {
    if (!this.cfg.projectId) {
      throw new FirebaseAuthError(503, 'FIREBASE_NOT_CONFIGURED', 'FIREBASE_PROJECT_ID is missing.');
    }
    const parts = idToken.split('.');
    if (parts.length !== 3) {
      throw new FirebaseAuthError(401, 'INVALID_ID_TOKEN', 'Malformed Firebase ID token.');
    }
    const [hdrB64, payloadB64, sigB64] = parts;
    let header: { alg?: string; kid?: string };
    let claims: {
      aud?: string;
      iss?: string;
      sub?: string;
      exp?: number;
      iat?: number;
      email?: string;
      name?: string;
      email_verified?: boolean;
    };
    try {
      header = JSON.parse(base64UrlDecode(hdrB64).toString('utf8'));
      claims = JSON.parse(base64UrlDecode(payloadB64).toString('utf8'));
    } catch {
      throw new FirebaseAuthError(401, 'INVALID_ID_TOKEN', 'Unreadable Firebase ID token payload.');
    }

    if (header.alg !== 'RS256' || !header.kid) {
      throw new FirebaseAuthError(401, 'INVALID_ID_TOKEN', 'Invalid Firebase ID token header.');
    }
    const certs = await this.getSecureTokenCerts();
    const pem = certs[header.kid];
    if (!pem) {
      throw new FirebaseAuthError(401, 'INVALID_ID_TOKEN', 'Unknown Firebase signing key.');
    }

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${hdrB64}.${payloadB64}`);
    verifier.end();
    const sigOk = verifier.verify(pem, base64UrlDecode(sigB64));
    if (!sigOk) {
      throw new FirebaseAuthError(401, 'INVALID_ID_TOKEN', 'Invalid Firebase ID token signature.');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (claims.aud !== this.cfg.projectId) {
      throw new FirebaseAuthError(401, 'INVALID_ID_TOKEN', 'Firebase ID token audience mismatch.');
    }
    if (claims.iss !== `https://securetoken.google.com/${this.cfg.projectId}`) {
      throw new FirebaseAuthError(401, 'INVALID_ID_TOKEN', 'Firebase ID token issuer mismatch.');
    }
    if (!claims.sub || !claims.exp || claims.exp <= nowSec) {
      throw new FirebaseAuthError(401, 'TOKEN_EXPIRED', 'Firebase ID token expired or missing uid.');
    }

    const email = String(claims.email || '').trim().toLowerCase();
    const name = String(claims.name || email.split('@')[0] || 'LeadBridge User').trim();
    return {
      uid: claims.sub,
      email,
      name,
      emailVerified: Boolean(claims.email_verified),
    };
  }

  private async getServiceAccessToken(): Promise<string> {
    if (!this.isFirestoreConfigured()) {
      throw new FirebaseAuthError(
        503,
        'FIRESTORE_NOT_CONFIGURED',
        'Firebase service account credentials are not configured.'
      );
    }
    const nowMs = Date.now();
    if (this.cachedAccessToken && this.cachedAccessToken.expiresAtMs - 60_000 > nowMs) {
      return this.cachedAccessToken.token;
    }

    const nowSec = Math.floor(nowMs / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = base64UrlEncode(
      JSON.stringify({
        iss: this.cfg.clientEmail,
        scope: 'https://www.googleapis.com/auth/datastore',
        aud: 'https://oauth2.googleapis.com/token',
        iat: nowSec,
        exp: nowSec + 3600,
      })
    );
    const unsigned = `${header}.${claim}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const assertion = `${unsigned}.${base64UrlEncode(signer.sign(this.cfg.privateKey))}`;

    const resp = await this.fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    const json = (await resp.json()) as {
      access_token?: string;
      expires_in?: number;
      error_description?: string;
    };
    if (!resp.ok || !json.access_token) {
      throw new FirebaseAuthError(
        502,
        'GOOGLE_OAUTH_FAILED',
        json.error_description || 'Failed to obtain Google service account OAuth2 token.'
      );
    }

    const ttlSec = Math.max(120, Number(json.expires_in ?? 3600));
    this.cachedAccessToken = {
      token: json.access_token,
      expiresAtMs: nowMs + ttlSec * 1000,
    };
    return json.access_token;
  }

  private firestoreDocUrl(uid: string): string {
    const proj = encodeURIComponent(this.cfg.projectId);
    const col = encodeURIComponent(this.cfg.usersCollection);
    const docId = encodeURIComponent(uid);
    return `https://firestore.googleapis.com/v1/projects/${proj}/databases/(default)/documents/${col}/${docId}`;
  }

  async ensureUserDocument(params: {
    uid: string;
    email: string;
    name: string;
    defaultSubscriptionStatus?: 'active' | 'inactive';
  }): Promise<FirestoreSubscriptionRecord> {
    const existing = await this.getSubscriptionState(params.uid, { forceRefresh: true });
    if (existing) {
      return existing;
    }

    if (!this.isFirestoreConfigured()) {
      return {
        uid: params.uid,
        email: params.email,
        name: params.name,
        subscription_status: params.defaultSubscriptionStatus ?? 'inactive',
        plan: 'pending',
        gateway_disabled: false,
        subscription_expires_at: null,
      };
    }

    const token = await this.getServiceAccessToken();
    const now = new Date().toISOString();
    const subStatus = params.defaultSubscriptionStatus ?? 'inactive';
    const docFields: Record<string, unknown> = {
      uid: params.uid,
      email: params.email,
      name: params.name,
      subscription_status: subStatus,
      plan: subStatus === 'active' ? 'commercial' : 'pending',
      gateway_disabled: false,
      subscription_duration: '1m',
      subscription_started_at: subStatus === 'active' ? now : null,
      subscription_expires_at: null,
      subscription_lead_limit: 0,
      daily_lead_limit: 0,
      lead_capture_paused: false,
      filters_locked: false,
      leads_captured_in_subscription: 0,
      created_at: now,
      updated_at: now,
    };
    const firestoreFields = Object.fromEntries(
      Object.entries(docFields).map(([k, v]) => [k, toFirestoreValue(v)])
    );

    const colUrl =
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.cfg.projectId)}` +
      `/databases/(default)/documents/${encodeURIComponent(this.cfg.usersCollection)}?documentId=${encodeURIComponent(params.uid)}`;
    const resp = await this.fetchImpl(colUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields: firestoreFields }),
    });
    if (!resp.ok && resp.status !== 409) {
      const txt = await resp.text().catch(() => '');
      throw new FirebaseAuthError(
        502,
        'FIRESTORE_WRITE_FAILED',
        `Firestore user creation failed (${resp.status}): ${txt.slice(0, 180)}`
      );
    }

    const record: FirestoreSubscriptionRecord = {
      uid: params.uid,
      email: params.email,
      name: params.name,
      subscription_status: subStatus,
      plan: subStatus === 'active' ? 'commercial' : 'pending',
      gateway_disabled: false,
      subscription_duration: '1m',
      subscription_started_at: subStatus === 'active' ? now : null,
      subscription_expires_at: null,
      subscription_lead_limit: 0,
      daily_lead_limit: 0,
      lead_capture_paused: false,
      filters_locked: false,
      leads_captured_in_subscription: 0,
    };
    this.subCache.set(params.uid, { record, expiresAtMs: Date.now() + 15_000 });
    return record;
  }

  async getSubscriptionState(
    uid: string,
    opts?: { forceRefresh?: boolean }
  ): Promise<FirestoreSubscriptionRecord | null> {
    if (!this.isFirestoreConfigured()) {
      return null;
    }
    const nowMs = Date.now();
    const cached = this.subCache.get(uid);
    if (!opts?.forceRefresh && cached && cached.expiresAtMs > nowMs) {
      return cached.record;
    }

    const token = await this.getServiceAccessToken();
    const resp = await this.fetchImpl(this.firestoreDocUrl(uid), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (resp.status === 404) {
      return null;
    }
    if (!resp.ok) {
      throw new FirebaseAuthError(
        502,
        'FIRESTORE_READ_FAILED',
        `Firestore read failed (${resp.status})`
      );
    }
    const json = (await resp.json()) as { fields?: Record<string, Record<string, unknown>> };
    const parsed = fromFirestoreFields(json.fields);
    const record: FirestoreSubscriptionRecord = {
      uid: parsed.uid || uid,
      email: parsed.email,
      name: parsed.name,
      subscription_status: parsed.subscription_status,
      plan: parsed.plan,
      gateway_disabled: parsed.gateway_disabled,
      subscription_duration: parsed.subscription_duration,
      subscription_started_at: parsed.subscription_started_at ?? null,
      subscription_expires_at: parsed.subscription_expires_at,
      subscription_lead_limit: parsed.subscription_lead_limit,
      daily_lead_limit: parsed.daily_lead_limit,
      lead_capture_paused: parsed.lead_capture_paused,
      filters_locked: parsed.filters_locked,
      leads_captured_in_subscription: parsed.leads_captured_in_subscription,
    };
    this.subCache.set(uid, { record, expiresAtMs: nowMs + 15_000 });
    return record;
  }

  async listAllUserDocuments(pageSize = 100): Promise<FirestoreSubscriptionRecord[]> {
    if (!this.isFirestoreConfigured()) {
      return [];
    }
    const token = await this.getServiceAccessToken();
    const proj = encodeURIComponent(this.cfg.projectId);
    const col = encodeURIComponent(this.cfg.usersCollection);
    const url = `https://firestore.googleapis.com/v1/projects/${proj}/databases/(default)/documents/${col}?pageSize=${Math.min(300, Math.max(1, pageSize))}`;
    const resp = await this.fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      return [];
    }
    const json = (await resp.json()) as {
      documents?: Array<{ name?: string; fields?: Record<string, Record<string, unknown>> }>;
    };
    const out: FirestoreSubscriptionRecord[] = [];
    for (const doc of json.documents ?? []) {
      const uidFromName = doc.name ? decodeURIComponent(doc.name.split('/').pop() || '') : '';
      const parsed = fromFirestoreFields(doc.fields);
      const uid = parsed.uid || uidFromName;
      if (!uid) continue;
      out.push({
        uid,
        email: parsed.email,
        name: parsed.name,
        subscription_status: parsed.subscription_status,
        plan: parsed.plan,
        gateway_disabled: parsed.gateway_disabled,
        subscription_duration: parsed.subscription_duration,
        subscription_started_at: parsed.subscription_started_at ?? null,
        subscription_expires_at: parsed.subscription_expires_at,
        subscription_lead_limit: parsed.subscription_lead_limit,
        daily_lead_limit: parsed.daily_lead_limit,
        lead_capture_paused: parsed.lead_capture_paused,
        filters_locked: parsed.filters_locked,
        leads_captured_in_subscription: parsed.leads_captured_in_subscription,
      });
    }
    return out;
  }

  async updateSubscriptionState(
    uid: string,
    patch: {
      subscription_status: 'active' | 'inactive';
      plan?: string;
      gateway_disabled?: boolean;
      subscription_duration?: string;
      subscription_started_at?: string | null;
      subscription_expires_at?: string | null;
      subscription_lead_limit?: number;
      daily_lead_limit?: number;
      lead_capture_paused?: boolean;
      filters_locked?: boolean;
      leads_captured_in_subscription?: number;
    }
  ): Promise<FirestoreSubscriptionRecord | null> {
    this.subCache.delete(uid);
    if (!this.isFirestoreConfigured()) {
      return null;
    }
    const token = await this.getServiceAccessToken();
    const now = new Date().toISOString();
    const updateData: Record<string, unknown> = {
      uid,
      subscription_status: patch.subscription_status,
      plan: patch.plan ?? (patch.subscription_status === 'active' ? 'commercial' : 'pending'),
      gateway_disabled: Boolean(patch.gateway_disabled),
      subscription_expires_at: patch.subscription_expires_at ?? null,
      updated_at: now,
    };
    if (patch.subscription_duration !== undefined) {
      updateData.subscription_duration = patch.subscription_duration;
    }
    if (patch.subscription_started_at !== undefined) {
      updateData.subscription_started_at = patch.subscription_started_at;
    }
    if (patch.subscription_lead_limit !== undefined) {
      updateData.subscription_lead_limit = Math.max(0, Math.floor(patch.subscription_lead_limit));
    }
    if (patch.daily_lead_limit !== undefined) {
      updateData.daily_lead_limit = Math.max(0, Math.floor(patch.daily_lead_limit));
    }
    if (patch.lead_capture_paused !== undefined) {
      updateData.lead_capture_paused = Boolean(patch.lead_capture_paused);
    }
    if (patch.filters_locked !== undefined) {
      updateData.filters_locked = Boolean(patch.filters_locked);
    }
    if (patch.leads_captured_in_subscription !== undefined) {
      updateData.leads_captured_in_subscription = Math.max(0, Math.floor(patch.leads_captured_in_subscription));
    }
    const qs = Object.keys(updateData)
      .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
      .join('&');
    const fields = Object.fromEntries(
      Object.entries(updateData).map(([k, v]) => [k, toFirestoreValue(v)])
    );
    const resp = await this.fetchImpl(`${this.firestoreDocUrl(uid)}?${qs}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields }),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new FirebaseAuthError(
        502,
        'FIRESTORE_WRITE_FAILED',
        `Firestore subscription update failed (${resp.status}): ${txt.slice(0, 180)}`
      );
    }
    const record: FirestoreSubscriptionRecord = {
      uid,
      subscription_status: patch.subscription_status,
      plan: String(updateData.plan),
      gateway_disabled: Boolean(patch.gateway_disabled),
      subscription_duration: patch.subscription_duration,
      subscription_started_at: patch.subscription_started_at,
      subscription_expires_at: patch.subscription_expires_at ?? null,
      subscription_lead_limit: patch.subscription_lead_limit,
      daily_lead_limit: patch.daily_lead_limit,
      lead_capture_paused: patch.lead_capture_paused,
      filters_locked: patch.filters_locked,
      leads_captured_in_subscription: patch.leads_captured_in_subscription,
    };
    this.subCache.set(uid, { record, expiresAtMs: Date.now() + 15_000 });
    return record;
  }
}
