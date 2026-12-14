import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLeadBridgeServer } from '../src/app.js';
import { FirebaseService } from '../src/firebase.js';

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function createSelfSignedCertAndKey(): { privateKeyPem: string; certPem: string; kid: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { privateKeyPem: privPem, certPem: pubPem, kid: 'test-kid-1' };
}

function signFirebaseJwt(
  privateKeyPem: string,
  kid: string,
  claims: Record<string, unknown>
): string {
  const hdr = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const payload = base64Url(JSON.stringify(claims));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${hdr}.${payload}`);
  signer.end();
  const sig = base64Url(signer.sign(privateKeyPem));
  return `${hdr}.${payload}.${sig}`;
}

test('commercial Firebase UID signup starts inactive, syncs Firestore activation, and gates dev endpoints', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadbridge-firebase-'));
  const rsa = createSelfSignedCertAndKey();
  const firestoreUsers = new Map<string, Record<string, Record<string, unknown>>>();

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    let body: Record<string, any> = {};
    if (init?.body) {
      const rawBody = String(init.body);
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = Object.fromEntries(new URLSearchParams(rawBody));
      }
    }

    if (url.includes('identitytoolkit.googleapis.com/v1/accounts:signUp')) {
      const email = String(body.email).toLowerCase();
      return new Response(
        JSON.stringify({
          localId: 'fb-uid-9001',
          email,
          idToken: 'fake-signup-id-token',
          refreshToken: 'fake-refresh',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('identitytoolkit.googleapis.com/v1/accounts:update')) {
      return new Response(JSON.stringify({ localId: 'fb-uid-9001' }), { status: 200 });
    }

    if (url.includes('identitytoolkit.googleapis.com/v1/accounts:signInWithPassword')) {
      return new Response(
        JSON.stringify({
          localId: 'fb-uid-9001',
          email: String(body.email).toLowerCase(),
          displayName: 'Acme Exports',
          idToken: 'fake-login-id-token',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('identitytoolkit.googleapis.com/v1/accounts:sendOobCode')) {
      return new Response(JSON.stringify({ email: body.email }), { status: 200 });
    }

    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(
        JSON.stringify({ access_token: 'mock-google-access-token', expires_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('firestore.googleapis.com/v1/')) {
      const m = url.match(/\/users(?:\?documentId=([^&]+)|\/([^?]+))/);
      const uid = decodeURIComponent(m?.[1] || m?.[2] || '');
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        const doc = firestoreUsers.get(uid);
        if (!doc) return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
        return new Response(JSON.stringify({ fields: doc }), { status: 200 });
      }
      if (method === 'POST') {
        firestoreUsers.set(uid, body.fields);
        return new Response(JSON.stringify({ fields: body.fields }), { status: 200 });
      }
      if (method === 'PATCH') {
        const merged = { ...(firestoreUsers.get(uid) ?? {}), ...(body.fields ?? {}) };
        firestoreUsers.set(uid, merged);
        return new Response(JSON.stringify({ fields: merged }), { status: 200 });
      }
    }

    throw new Error(`Unexpected mockFetch URL: ${url}`);
  };

  const firebase = new FirebaseService({
    config: {
      webApiKey: 'test-web-api-key',
      projectId: 'leadbridge-prod',
      clientEmail: 'firebase-adminsdk@leadbridge-prod.iam.gserviceaccount.com',
      privateKey: rsa.privateKeyPem,
      usersCollection: 'users',
      sendEmailVerification: false,
    },
    fetchImpl: mockFetch,
    overrideCerts: { [rsa.kid]: rsa.certPem },
  });

  process.env.LEADBRIDGE_ADMIN_SECRET = 'super-admin-secret-123';
  const srv = createLeadBridgeServer({
    dataDir: tmpDir,
    autoPollIntervalMs: 0,
    enableXmpp: false,
    safeDryRun: true,
    firebase,
  });

  await new Promise<void>((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const addr = srv.server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Signup creates Firebase UID in inactive/unactivated state (no active session yet)
    const signupRes = await fetch(`${baseUrl}/api/auth/firebase/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Acme Exports',
        email: 'owner@acme.com',
        password: 'Password@123',
      }),
    });
    assert.equal(signupRes.status, 201);
    const signupJson = (await signupRes.json()) as {
      activated: boolean;
      code: string;
      sessionToken: string | null;
      user: { id: string; uid: string; subscription_status: string; plan: string };
    };
    assert.equal(signupJson.user.uid, 'fb-uid-9001');
    assert.equal(signupJson.user.subscription_status, 'inactive');
    assert.equal(signupJson.activated, false);
    assert.equal(signupJson.code, 'USER_UNACTIVATED');
    assert.equal(signupJson.sessionToken, null);
    assert.ok(firestoreUsers.has('fb-uid-9001'));

    // 2. Unactivated user cannot sign in until admin activates
    const blockedLogin = await fetch(`${baseUrl}/api/auth/firebase/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@acme.com', password: 'Password@123' }),
    });
    assert.equal(blockedLogin.status, 403);
    const blockedBody = (await blockedLogin.json()) as { code: string; error: string };
    assert.equal(blockedBody.code, 'USER_UNACTIVATED');
    assert.match(blockedBody.error, /User is unactivated/i);

    // 3. Unauthorized admin call rejected; valid x-admin-secret activates UID across SQLite + Firestore
    const badAdmin = await fetch(`${baseUrl}/api/admin/users/fb-uid-9001/subscription`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': 'wrong' },
      body: JSON.stringify({ status: 'active' }),
    });
    assert.equal(badAdmin.status, 403);

    const okAdmin = await fetch(`${baseUrl}/api/admin/users/fb-uid-9001/subscription`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': 'super-admin-secret-123',
      },
      body: JSON.stringify({ status: 'active', plan: 'pro-annual', duration: '1y' }),
    });
    assert.equal(okAdmin.status, 200);
    const adminBody = (await okAdmin.json()) as { firestoreSynced: boolean; subscription_status: string };
    assert.equal(adminBody.firestoreSynced, true);
    assert.equal(adminBody.subscription_status, 'active');

    // 4. Activated user signs in cleanly, accesses protected routes, while dev tools remain blocked
    const loginRes = await fetch(`${baseUrl}/api/auth/firebase/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@acme.com', password: 'Password@123' }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = (await loginRes.json()) as { sessionToken: string };
    assert.ok(loginJson.sessionToken);

    const devBlocked = await fetch(`${baseUrl}/api/dev/subscription-state`, {
      method: 'POST',
      headers: { 'x-session-token': loginJson.sessionToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'inactive' }),
    });
    assert.equal(devBlocked.status, 403);

    const refreshRes = await fetch(`${baseUrl}/api/auth/refresh-subscription`, {
      method: 'POST',
      headers: { 'x-session-token': loginJson.sessionToken },
    });
    assert.equal(refreshRes.status, 200);
    const gatedOk = await fetch(`${baseUrl}/api/autopick/live-leads?lastCursorA=0&lastCursorB=0`, {
      headers: { 'x-session-token': loginJson.sessionToken },
    });
    assert.equal(gatedOk.status, 200);

    // 5. RS256 Firebase ID Token exchange verifies signature and keeps active Firestore plan
    const nowSec = Math.floor(Date.now() / 1000);
    const idToken = signFirebaseJwt(rsa.privateKeyPem, rsa.kid, {
      aud: 'leadbridge-prod',
      iss: 'https://securetoken.google.com/leadbridge-prod',
      sub: 'fb-uid-9001',
      email: 'owner@acme.com',
      name: 'Acme Exports',
      email_verified: true,
      iat: nowSec,
      exp: nowSec + 3600,
    });
    const exchRes = await fetch(`${baseUrl}/api/auth/firebase/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
    assert.equal(exchRes.status, 200);
    const exchJson = (await exchRes.json()) as { user: { subscription_status: string; plan: string } };
    assert.equal(exchJson.user.subscription_status, 'active');
    assert.equal(exchJson.user.plan, 'pro-annual');

    // 6. Updater manifest route returns 204 until published, then returns valid JSON
    const emptyManifest = await fetch(`${baseUrl}/api/updates/windows-x86_64/latest.json`);
    assert.equal(emptyManifest.status, 204);

    const publishRes = await fetch(`${baseUrl}/api/admin/updates`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': 'super-admin-secret-123',
      },
      body: JSON.stringify({
        version: '1.0.2',
        notes: 'Commercial release with Firebase Auth',
        platforms: {
          'windows-x86_64': {
            url: 'https://github.com/org/leadbridge/releases/download/v1.0.2/LeadBridge_1.0.2_x64-setup.exe',
            signature: 'dW50cnVzdGVkIGNvbW1lbnQ6...',
          },
        },
      }),
    });
    assert.equal(publishRes.status, 200);

    const manifestRes = await fetch(`${baseUrl}/api/updates/windows-x86_64/latest.json`);
    assert.equal(manifestRes.status, 200);
    const manifestJson = (await manifestRes.json()) as { version: string };
    assert.equal(manifestJson.version, '1.0.2');
  } finally {
    delete process.env.LEADBRIDGE_ADMIN_SECRET;
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
