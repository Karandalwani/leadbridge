/**
 * Auth, Firebase UID creation/exchange, Firestore subscription sync, and Socket.IO ticket routes.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import { hashPassword, verifyPassword, type LocalDatabase, type UserRow } from '../db.js';
import {
  FirebaseAuthError,
  FirebaseService,
  type FirestoreSubscriptionRecord,
} from '../firebase.js';
import { verifyAdminSecret } from './updates.js';

export interface AuthedRequest extends Request {
  user?: UserRow;
  sessionToken?: string;
}

export function areDevDemoToolsEnabled(firebase?: FirebaseService): boolean {
  if (process.env.ALLOW_DEV_ENDPOINTS === '1') return true;
  if (process.env.NODE_ENV === 'production' || process.env.COMMERCIAL_MODE === '1') return false;
  if (firebase?.isAuthConfigured() && process.env.ALLOW_LOCAL_DEMO !== '1') return false;
  return true;
}

export function isCommercialModeEnabled(firebase?: FirebaseService): boolean {
  return Boolean(firebase?.isAuthConfigured() || process.env.COMMERCIAL_MODE === '1');
}

export async function syncUserFromFirestore(
  db: LocalDatabase,
  firebase: FirebaseService | undefined,
  user: UserRow,
  opts?: { forceRefresh?: boolean }
): Promise<UserRow> {
  const uid = user.firebase_uid?.trim();
  if (!uid || !firebase?.isFirestoreConfigured()) {
    return user;
  }
  const fsState = await firebase.getSubscriptionState(uid, { forceRefresh: opts?.forceRefresh });
  if (!fsState) {
    return user;
  }
  const updated = db.updateUserSubscription(user.id, {
    subscription_status: fsState.subscription_status,
    plan: fsState.plan,
    gateway_disabled: fsState.gateway_disabled,
    subscription_duration: fsState.subscription_duration,
    subscription_started_at: fsState.subscription_started_at,
    subscription_expires_at: fsState.subscription_expires_at,
    subscription_lead_limit: fsState.subscription_lead_limit,
    daily_lead_limit: fsState.daily_lead_limit,
    lead_capture_paused: fsState.lead_capture_paused,
    filters_locked: fsState.filters_locked,
  });
  return updated ?? user;
}

function formatUserPayload(db: LocalDatabase, user: UserRow, imAccountId?: string | null) {
  const subLimit = Number(user.subscription_lead_limit ?? 0) || 0;
  const stats = db.getUserLeadStats(user.id, user.subscription_started_at ?? null);
  return {
    id: user.id,
    uid: user.firebase_uid ?? user.id,
    email: user.email,
    name: user.name,
    imAccountId: imAccountId ?? user.im_account_id,
    subscription_status: user.subscription_status,
    plan: user.plan ?? (user.subscription_status === 'active' ? 'commercial' : 'pending'),
    subscription_duration: user.subscription_duration ?? '1m',
    subscription_started_at: user.subscription_started_at ?? null,
    subscription_expires_at: user.subscription_expires_at ?? null,
    subscription_lead_limit: subLimit,
    daily_lead_limit: Number(user.daily_lead_limit ?? 0) || 0,
    lead_capture_paused: Boolean(user.lead_capture_paused),
    filters_locked: Boolean(user.filters_locked),
    gateway_disabled: Boolean(user.gateway_disabled),
    leadStats: {
      ...stats,
      remainingSubscriptionLeads: subLimit > 0 ? Math.max(0, subLimit - stats.leadsSubscription) : null,
    },
  };
}

function respondFirebaseOrUnknownError(res: Response, err: unknown): void {
  if (err instanceof FirebaseAuthError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
}

export function createAuthMiddleware(db: LocalDatabase, firebase?: FirebaseService) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const token =
      (req.headers['x-session-token'] as string | undefined) ||
      (req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.slice(7).trim()
        : undefined);

    if (!token) {
      res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
      return;
    }

    const initialUser = db.getUserBySession(token);
    if (!initialUser) {
      res.status(401).json({ error: 'Invalid or expired session', code: 'UNAUTHORIZED' });
      return;
    }

    void syncUserFromFirestore(db, firebase, initialUser)
      .catch(() => initialUser)
      .then((freshUser) => {
        if (freshUser.subscription_expires_at) {
          const expMs = Date.parse(freshUser.subscription_expires_at);
          if (Number.isFinite(expMs) && expMs <= Date.now()) {
            const demoted = db.updateUserSubscription(freshUser.id, {
              subscription_status: 'inactive',
              plan: freshUser.plan ?? 'expired',
              gateway_disabled: true,
              subscription_expires_at: freshUser.subscription_expires_at,
            });
            freshUser = demoted ?? { ...freshUser, subscription_status: 'inactive', gateway_disabled: 1 };
          }
        }
        const commercial = isCommercialModeEnabled(firebase);
        if (
          freshUser.subscription_status !== 'active' &&
          (commercial || Boolean(freshUser.gateway_disabled))
        ) {
          db.revokeUserSessions(freshUser.id);
          res.status(401).json({
            error: 'User is unactivated. Contact your administrator to activate your account.',
            code: 'USER_UNACTIVATED',
            uid: freshUser.firebase_uid ?? freshUser.id,
          });
          return;
        }
        req.user = freshUser;
        req.sessionToken = token;
        next();
      });
  };
}

export function requireActiveSubscription(req: AuthedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  if (req.user.subscription_status !== 'active') {
    res.status(403).json({
      error: 'Active LeadBridge subscription required',
      code: 'SUBSCRIPTION_INACTIVE',
    });
    return;
  }
  next();
}

export function createAuthRouter(
  db: LocalDatabase,
  firebase: FirebaseService = new FirebaseService()
) {
  const router = express.Router();
  const requireAuth = createAuthMiddleware(db, firebase);

  const issueFirebaseSessionResponse = async (
    params: {
      uid: string;
      email: string;
      name: string;
    },
    opts?: { allowUnactivatedRecordOnly?: boolean }
  ) => {
    const existingLocal = db.getUserByUidOrId(params.uid);
    const defaultSub: 'active' | 'inactive' =
      existingLocal?.subscription_status === 'active' ? 'active' : 'inactive';
    let fsDoc: FirestoreSubscriptionRecord | null = null;
    if (firebase.isFirestoreConfigured()) {
      fsDoc = await firebase.ensureUserDocument({
        uid: params.uid,
        email: params.email,
        name: params.name,
        defaultSubscriptionStatus: defaultSub,
      });
    }
    const user = db.upsertFirebaseUser({
      uid: params.uid,
      email: params.email,
      name: params.name,
      subscription_status: fsDoc?.subscription_status ?? defaultSub,
      plan: fsDoc?.plan ?? existingLocal?.plan ?? 'pending',
      gateway_disabled: fsDoc?.gateway_disabled ?? Boolean(existingLocal?.gateway_disabled),
      subscription_duration: fsDoc?.subscription_duration ?? existingLocal?.subscription_duration ?? '1m',
      subscription_started_at: fsDoc?.subscription_started_at ?? existingLocal?.subscription_started_at ?? null,
      subscription_expires_at:
        fsDoc?.subscription_expires_at ?? existingLocal?.subscription_expires_at ?? null,
      subscription_lead_limit: fsDoc?.subscription_lead_limit ?? existingLocal?.subscription_lead_limit ?? 0,
      daily_lead_limit: fsDoc?.daily_lead_limit ?? existingLocal?.daily_lead_limit ?? 0,
      lead_capture_paused: fsDoc?.lead_capture_paused ?? Boolean(existingLocal?.lead_capture_paused),
      filters_locked: fsDoc?.filters_locked ?? Boolean(existingLocal?.filters_locked),
      syncSubscription: Boolean(fsDoc),
    });
    if (user.subscription_status !== 'active') {
      return {
        activated: false as const,
        sessionToken: null as string | null,
        code: 'USER_UNACTIVATED',
        message: 'User is unactivated. Contact your administrator to activate your account.',
        user: formatUserPayload(db, user),
      };
    }
    if (opts?.allowUnactivatedRecordOnly) {
      const sessionToken = db.createSession(user.id);
      return { activated: true as const, sessionToken, user: formatUserPayload(db, user) };
    }
    const sessionToken = db.createSession(user.id);
    return { activated: true as const, sessionToken, user: formatUserPayload(db, user) };
  };

  router.get('/health', (_req, res) => {
    const demoToolsEnabled = areDevDemoToolsEnabled(firebase);
    res.json({
      ok: true,
      service: 'leadbridge-backend-relay',
      safeDryRun: process.env.SAFE_DRY_RUN !== '0',
      tlsEnabled: process.env.ENABLE_LOCAL_TLS === '1',
      firebaseAuthEnabled: firebase.isAuthConfigured(),
      firebaseTokenVerifyEnabled: firebase.isTokenVerificationConfigured(),
      firestoreSyncEnabled: firebase.isFirestoreConfigured(),
      commercialMode: !demoToolsEnabled,
      demoToolsEnabled,
      ts: new Date().toISOString(),
    });
  });

  router.get('/notifications/global/logged-out', (_req, res) => {
    const demoToolsEnabled = areDevDemoToolsEnabled(firebase);
    const firebaseReady = firebase.isAuthConfigured();
    const notices: Array<{ id: string; level: string; message: string }> = [];
    if (firebaseReady) {
      notices.push({
        id: 'firebase-commercial',
        level: 'info',
        message: 'Sign in with your LeadBridge account or create a new Firebase User ID to activate your license.',
      });
    } else if (demoToolsEnabled) {
      notices.push({
        id: 'free-local-demo',
        level: 'info',
        message:
          'Running locally with SQLite + SAFE_DRY_RUN. Demo login: student@leadbridge.local / School@123',
      });
    }
    res.json({
      notices,
      firebaseAuthEnabled: firebaseReady,
      demoEnabled: demoToolsEnabled && !firebaseReady,
    });
  });

  router.post('/auth/firebase/signup', async (req, res) => {
    try {
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const password = String(req.body?.password ?? '');
      const name = String(req.body?.name ?? '').trim();
      if (!email || password.length < 6) {
        res.status(400).json({ error: 'Valid email and password (min 6 chars) are required' });
        return;
      }
      if (!firebase.isAuthConfigured()) {
        res.status(503).json({
          error: 'Firebase Authentication is not configured on this server (set FIREBASE_WEB_API_KEY).',
          code: 'FIREBASE_NOT_CONFIGURED',
        });
        return;
      }
      const created = await firebase.signUpWithEmail({ email, password, name });
      const payload = await issueFirebaseSessionResponse(
        {
          uid: created.uid,
          email: created.email,
          name: created.name,
        },
        { allowUnactivatedRecordOnly: true }
      );
      res.status(201).json(payload);
    } catch (err) {
      respondFirebaseOrUnknownError(res, err);
    }
  });

  router.post('/auth/firebase/login', async (req, res) => {
    try {
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const password = String(req.body?.password ?? '');
      if (!email || !password) {
        res.status(400).json({ error: 'Email and password are required' });
        return;
      }
      if (!firebase.isAuthConfigured()) {
        res.status(503).json({
          error: 'Firebase Authentication is not configured on this server.',
          code: 'FIREBASE_NOT_CONFIGURED',
        });
        return;
      }
      const signed = await firebase.signInWithEmail({ email, password });
      const payload = await issueFirebaseSessionResponse({
        uid: signed.uid,
        email: signed.email,
        name: signed.name,
      });
      if (!payload.activated) {
        res.status(403).json({
          error: payload.message,
          code: 'USER_UNACTIVATED',
          uid: payload.user.uid,
          user: payload.user,
        });
        return;
      }
      res.json(payload);
    } catch (err) {
      respondFirebaseOrUnknownError(res, err);
    }
  });

  router.post('/auth/firebase/exchange', async (req, res) => {
    try {
      const idToken = String(req.body?.idToken ?? '').trim();
      if (!idToken) {
        res.status(400).json({ error: 'Firebase idToken is required' });
        return;
      }
      const claims = await firebase.verifyIdToken(idToken);
      const email = claims.email || `${claims.uid}@firebase.local`;
      const payload = await issueFirebaseSessionResponse({
        uid: claims.uid,
        email,
        name: claims.name,
      });
      if (!payload.activated) {
        res.status(403).json({
          error: payload.message,
          code: 'USER_UNACTIVATED',
          uid: payload.user.uid,
          user: payload.user,
        });
        return;
      }
      res.json(payload);
    } catch (err) {
      respondFirebaseOrUnknownError(res, err);
    }
  });

  router.post('/auth/email/login', async (req, res) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const password = String(req.body?.password ?? '');
    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required' });
      return;
    }

    if (firebase.isAuthConfigured()) {
      try {
        const signed = await firebase.signInWithEmail({ email, password });
        const payload = await issueFirebaseSessionResponse({
          uid: signed.uid,
          email: signed.email,
          name: signed.name,
        });
        if (!payload.activated) {
          res.status(403).json({
            error: payload.message,
            code: 'USER_UNACTIVATED',
            uid: payload.user.uid,
            user: payload.user,
          });
          return;
        }
        res.json(payload);
        return;
      } catch (err) {
        if (
          areDevDemoToolsEnabled(firebase) &&
          email === 'student@leadbridge.local'
        ) {
          // Allow explicit dev fallback only when local demo tools are enabled
        } else {
          respondFirebaseOrUnknownError(res, err);
          return;
        }
      }
    }

    const user = db.db
      .prepare('SELECT * FROM users WHERE LOWER(email) = ?')
      .get(email) as UserRow | undefined;

    if (!user || user.firebase_uid || !verifyPassword(password, user.password_hash)) {
      res.status(401).json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });
      return;
    }

    if (
      user.subscription_status !== 'active' &&
      (isCommercialModeEnabled(firebase) || Boolean(user.gateway_disabled))
    ) {
      res.status(403).json({
        error: 'User is unactivated. Contact your administrator to activate your account.',
        code: 'USER_UNACTIVATED',
        uid: user.firebase_uid ?? user.id,
        user: formatUserPayload(db, user),
      });
      return;
    }

    const sessionToken = db.createSession(user.id);
    res.json({
      sessionToken,
      user: formatUserPayload(db, user),
    });
  });

  router.post('/auth/password-reset', async (req, res) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (!email) {
      res.status(400).json({ error: 'Email is required' });
      return;
    }
    if (firebase.isAuthConfigured()) {
      try {
        await firebase.sendPasswordReset(email);
        res.json({
          ok: true,
          message: `Password reset email sent via Firebase to ${email}.`,
        });
        return;
      } catch (err) {
        respondFirebaseOrUnknownError(res, err);
        return;
      }
    }
    res.json({
      ok: true,
      message: `Local demo mode: password reset instructions simulated for ${email}.`,
    });
  });

  router.post('/auth/logout', requireAuth, (req: AuthedRequest, res) => {
    if (req.sessionToken) {
      db.deleteSession(req.sessionToken);
    }
    res.json({ ok: true });
  });

  router.get('/auth/me', requireAuth, (req: AuthedRequest, res) => {
    const user = req.user!;
    const activeAcct = db.getActiveAccount(user.id);
    const demoToolsEnabled = areDevDemoToolsEnabled(firebase);
    const payload = formatUserPayload(db, user, activeAcct?.id ?? user.im_account_id);
    res.json({
      user: {
        id: payload.id,
        uid: payload.uid,
        email: payload.email,
        name: payload.name,
      },
      imAccountId: payload.imAccountId,
      imGlid: activeAcct?.glid ?? null,
      gateway_disabled: payload.gateway_disabled,
      subscription_status: payload.subscription_status,
      plan: payload.plan,
      subscription_duration: payload.subscription_duration,
      subscription_started_at: payload.subscription_started_at,
      subscription_expires_at: payload.subscription_expires_at,
      subscription_lead_limit: payload.subscription_lead_limit,
      daily_lead_limit: payload.daily_lead_limit,
      lead_capture_paused: payload.lead_capture_paused,
      filters_locked: payload.filters_locked,
      leadStats: payload.leadStats,
      firebaseAuthEnabled: firebase.isAuthConfigured(),
      firestoreSyncEnabled: firebase.isFirestoreConfigured(),
      demoToolsEnabled,
    });
  });

  router.post('/auth/refresh-subscription', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      if (user.firebase_uid && firebase.isFirestoreConfigured()) {
        firebase.invalidateSubscriptionCache(user.firebase_uid);
        const refreshed = await syncUserFromFirestore(db, firebase, user, { forceRefresh: true });
        res.json({
          ok: true,
          uid: refreshed.firebase_uid ?? refreshed.id,
          subscription_status: refreshed.subscription_status,
          plan: refreshed.plan ?? 'pending',
          subscription_expires_at: refreshed.subscription_expires_at ?? null,
          gateway_disabled: Boolean(refreshed.gateway_disabled),
        });
        return;
      }
      res.json({
        ok: true,
        uid: user.firebase_uid ?? user.id,
        subscription_status: user.subscription_status,
        plan: user.plan ?? 'pending',
        subscription_expires_at: user.subscription_expires_at ?? null,
        gateway_disabled: Boolean(user.gateway_disabled),
      });
    } catch (err) {
      respondFirebaseOrUnknownError(res, err);
    }
  });

  router.post('/auth/socket-ticket', requireAuth, (req: AuthedRequest, res) => {
    const user = req.user!;
    const activeAcct = db.getActiveAccount(user.id);
    const accountId = String(req.body?.accountId ?? activeAcct?.id ?? '');
    const ticket = db.issueSocketTicket(user.id, accountId || null);
    res.json({
      ticket,
      accountId: accountId || null,
      expiresInSeconds: 60,
    });
  });

  router.post('/auth/change-password', requireAuth, async (req: AuthedRequest, res) => {
    const currentPassword = String(req.body?.currentPassword ?? '');
    const newPassword = String(req.body?.newPassword ?? '');
    if (!currentPassword || newPassword.length < 6) {
      res.status(400).json({ error: 'Current password and new password (min 6 chars) are required' });
      return;
    }

    const user = req.user!;
    if (user.firebase_uid && firebase.isAuthConfigured()) {
      try {
        await firebase.changePasswordWithCurrentPassword({
          email: user.email,
          currentPassword,
          newPassword,
        });
        res.json({ ok: true, message: 'Password updated in Firebase Authentication.' });
        return;
      } catch (err) {
        respondFirebaseOrUnknownError(res, err);
        return;
      }
    }

    if (!verifyPassword(currentPassword, user.password_hash)) {
      res.status(400).json({ error: 'Current password is incorrect' });
      return;
    }
    db.db
      .prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .run(hashPassword(newPassword), user.id);
    res.json({ ok: true, message: 'Password updated cleanly in local SQLite vault' });
  });

  router.get('/auth/sessions', requireAuth, (req: AuthedRequest, res) => {
    const rows = db.db
      .prepare('SELECT token, created_at, expires_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 25')
      .all(req.user!.id) as Array<{ token: string; created_at: string; expires_at: string }>;

    res.json({
      sessions: rows.map((r, idx) => ({
        id: r.token.slice(0, 12),
        device: idx === 0 ? 'LeadBridge Windows Client (Current)' : 'LeadBridge Session',
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        isCurrent: r.token === req.sessionToken,
      })),
    });
  });

  router.delete('/auth/sessions/:prefix', requireAuth, (req: AuthedRequest, res) => {
    const prefix = String(req.params.prefix ?? '').trim();
    if (!prefix || prefix.length < 8) {
      res.status(400).json({ error: 'Invalid session prefix' });
      return;
    }
    db.db
      .prepare('DELETE FROM sessions WHERE user_id = ? AND substr(token, 1, 12) = ? AND token != ?')
      .run(req.user!.id, prefix, req.sessionToken ?? '');
    res.json({ ok: true });
  });

  // Subscription admin routes live in `routes/admin.ts` (`/api/admin/users/:uid/subscription` etc.).

  // Dev helper allowing automated tests or students to verify 403 SUBSCRIPTION_INACTIVE UI behavior
  router.post('/dev/subscription-state', requireAuth, (req: AuthedRequest, res) => {
    if (!areDevDemoToolsEnabled(firebase)) {
      res.status(403).json({
        error: 'Developer subscription toggle is disabled in commercial mode.',
        code: 'DEV_TOOLS_DISABLED',
      });
      return;
    }
    const status = req.body?.status === 'inactive' ? 'inactive' : 'active';
    db.db
      .prepare('UPDATE users SET subscription_status = ? WHERE id = ?')
      .run(status, req.user!.id);
    res.json({ ok: true, subscription_status: status });
  });

  return router;
}
