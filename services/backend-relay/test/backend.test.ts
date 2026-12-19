import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWebSocketStream, WebSocket } from 'ws';
import { generateLocalTlsMaterials } from '../../../scripts/gen-local-tls.mjs';
import { createLeadBridgeServer } from '../src/app.js';
import {
  buildBackgroundPollSchedule,
  buildBLDisplayDataPayload,
  enrichLeadBuyMetadata,
  extractIndiaMartAuthError,
  extractIndiaMartLeadsFromHtml,
  extractIndiaMartRateLimit,
  extractLocPrefFromCookieHeader,
  hasUserDetCookie,
  isImIssExpiringSoon,
  mergePortalCookies,
  parseSetCookieStrings,
  shouldUseDisplayDataFastPathFirst,
} from '../src/relay/im-coordinator.js';
import {
  buildXmppIqResponse,
  buildXmppPlainAuth,
  buildXmppPostBindStanzas,
  parseBuyLeadStanza,
} from '../src/relay/im-xmpp.js';
import { extractIndiaMartGlid, isImIssJwtExpired, parseCookieInput } from '../src/routes/autopick.js';
import { isCloudArmor403, parseHttp1Response } from '../src/relay/tunnel-http.js';
import { resolveGatewayBaseUrl } from '../src/routes/gateway.js';
import {
  FrameReader,
  type FromDevice,
  type OpenFrame,
  type ToDevice,
  writeFrame,
} from '../src/yamux/frames.js';
import { YamuxSession } from '../src/yamux/session.js';

function startTestServer(opts?: Parameters<typeof createLeadBridgeServer>[0]) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadbridge-test-'));
  const bundle = createLeadBridgeServer({
    dataDir: tmpDir,
    safeDryRun: true,
    pingIntervalMs: 5000,
    ...opts,
  });
  return new Promise<typeof bundle & { baseUrl: string; wsUrl: string; tmpDir: string }>((resolve) => {
    bundle.server.listen(0, '127.0.0.1', () => {
      const addr = bundle.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const scheme = opts?.enableLocalTls ? 'https' : 'http';
      const wsScheme = opts?.enableLocalTls ? 'wss' : 'ws';
      resolve({
        ...bundle,
        baseUrl: `${scheme}://127.0.0.1:${port}`,
        wsUrl: `${wsScheme}://127.0.0.1:${port}/gateway/connect`,
        tmpDir,
      });
    });
  });
}

test('cookie parser extracts glid and validates im_iss', () => {
  const cookies = parseCookieInput({
    cookieHeader: 'Cookie: im_iss=secret-iss-1; ImeshVisitor=fn%3DRahul%7Cglid%3D99887766; other=1',
  });
  const info = extractIndiaMartGlid(cookies);
  assert.equal(info.hasImIss, true);
  assert.equal(info.glid, '99887766');
  assert.equal(info.ownerName, 'Rahul');
});

test('extractIndiaMartLeadsFromHtml parses __NEXT_DATA__ and window.__BL_DATA__ with trailing JS', () => {
  const htmlNext = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        leads: [
          {
            ETO_OFR_ID: '987654321',
            ETO_OFR_TITLE: 'CNC Rotary Table',
            ETO_OFR_DESC: 'Need 2 pcs',
            ETO_OFR_GLCAT_MCAT_NAME: 'CNC Parts',
            FK_GLCAT_MCAT_ID: '1234',
            ETO_OFR_BUYER_IS_MOB_VERF: 1,
            GLUSR_COUNTRY: 'India',
          },
        ],
      },
    },
  })}</script></body></html>`;
  const parsed = extractIndiaMartLeadsFromHtml(htmlNext);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].ETO_OFR_ID, '987654321');
  assert.equal(parsed[0].ETO_OFR_TITLE, 'CNC Rotary Table');

  const htmlBlData = `<html><body><script>window.__BL_DATA__={"response":{"DisplayList":[{"ETO_OFR_ID":"155295388585","ETO_OFR_TITLE":"Tretinoin Cream","GLUSR_COUNTRY":"Switzerland","ETO_OFR_BUYER_IS_MOB_VERF":0,"ETO_OFR_EMAIL_VERIFIED":1}]}}; window._NEED_UPDATE = false;</script></body></html>`;
  const parsedBl = extractIndiaMartLeadsFromHtml(htmlBlData);
  assert.equal(parsedBl.length, 1);
  assert.equal(parsedBl[0].ETO_OFR_ID, '155295388585');
  assert.equal(parsedBl[0].GLUSR_COUNTRY, 'Switzerland');
});

test('auth, subscription 403 guard, cookie sealing, and dual-cursor live leads pagination', async () => {
  const srv = await startTestServer();
  try {
    // 1. Unauthenticated /api/auth/me returns 401
    const unauth = await fetch(`${srv.baseUrl}/api/auth/me`);
    assert.equal(unauth.status, 401);

    // 2. Demo user login
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = (await loginRes.json()) as { sessionToken: string };
    assert.ok(loginData.sessionToken);

    const headers = {
      'Content-Type': 'application/json',
      'x-session-token': loginData.sessionToken,
    };

    // 3. Cookie upload missing im_iss returns verify_failed
    const badCookies = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'foo=bar' }),
    });
    assert.equal(badCookies.status, 400);
    assert.equal(((await badCookies.json()) as { code: string }).code, 'verify_failed');

    // 4. Valid IndiaMART cookies connect & encrypt at rest
    const okCookies = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        cookieHeader: 'im_iss=demo-iss-token; userDet=glid=55667788; ImeshVisitor=nm=Asha+Pumps',
      }),
    });
    assert.equal(okCookies.status, 200);
    const okJson = (await okCookies.json()) as { verified: boolean; glid: string; imAccountId: string };
    assert.equal(okJson.verified, true);
    assert.equal(okJson.glid, '55667788');

    // 5. Simulate two leads and test dual-cursor live-leads sync
    await fetch(`${srv.baseUrl}/api/dev/simulate-lead`, { method: 'POST', headers, body: '{}' });
    await fetch(`${srv.baseUrl}/api/dev/simulate-lead`, { method: 'POST', headers, body: '{}' });

    const page1 = await fetch(`${srv.baseUrl}/api/autopick/live-leads?lastCursorA=0&lastCursorB=0`, {
      headers,
    });
    const p1Json = (await page1.json()) as {
      leads: Array<{ cursor_a: number }>;
      lastCursorA: number;
      lastCursorB: number;
    };
    assert.equal(p1Json.leads.length, 2);
    assert.ok(p1Json.lastCursorA >= 2);

    const page2 = await fetch(
      `${srv.baseUrl}/api/autopick/live-leads?lastCursorA=${p1Json.lastCursorA}&lastCursorB=${p1Json.lastCursorB}`,
      { headers }
    );
    const p2Json = (await page2.json()) as { leads: unknown[] };
    assert.equal(p2Json.leads.length, 0);

    // 6. Toggle inactive subscription -> 403 SUBSCRIPTION_INACTIVE
    await fetch(`${srv.baseUrl}/api/dev/subscription-state`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ status: 'inactive' }),
    });
    const gated = await fetch(`${srv.baseUrl}/api/autopick/live-leads?lastCursorA=0&lastCursorB=0`, {
      headers,
    });
    assert.equal(gated.status, 403);
    assert.equal(((await gated.json()) as { code: string }).code, 'SUBSCRIPTION_INACTIVE');
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('Yamux gateway pairing, WS upgrade, Proc frame exchange, and Ping RTT', async () => {
  const srv = await startTestServer();
  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    const { sessionToken } = (await loginRes.json()) as { sessionToken: string };
    const headers = { 'Content-Type': 'application/json', 'x-session-token': sessionToken };

    await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=test-iss; userDet=glid=11223344' }),
    });

    const codeRes = await fetch(`${srv.baseUrl}/api/device/gateway/pair-code`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    const { code, sid } = (await codeRes.json()) as { code: string; sid: string };

    const pairRes = await fetch(`${srv.baseUrl}/api/device/gateway/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, platform: 'windows', app_version: '1.0.0' }),
    });
    const pairData = (await pairRes.json()) as { success: boolean; token: string; allow_hosts: string[] };
    assert.equal(pairData.success, true);
    assert.ok(pairData.allow_hosts.includes('seller.indiamart.com'));

    // Connect WebSocket client acting as leadbridge-gateway Yamux client
    const ws = new WebSocket(srv.wsUrl, {
      headers: { Authorization: `Bearer ${pairData.token}` },
    });
    const wsStream = createWebSocketStream(ws);
    const clientYamux = new YamuxSession(wsStream, { isServer: false });

    // Register stream handler immediately so initial OpenFrame::Proc stream is never missed
    const outcomeSeen = new Promise<void>((resolve, reject) => {
      clientYamux.on('stream', (stream) => {
        stream.on('error', () => { });
        const reader = new FrameReader();
        let opened = false;
        stream.on('data', async (chunk: Buffer) => {
          try {
            const frames = reader.push(chunk);
            for (const f of frames) {
              if (!opened) {
                opened = true;
                const open = f as OpenFrame;
                if (open.type === 'reauth') {
                  stream.destroy();
                  continue;
                }
                assert.equal(open.type, 'proc');
                await writeFrame(stream, { type: 'hello', ver: '1.0.0', pv: 1 } satisfies FromDevice);
                continue;
              }
              const toDev = f as ToDevice;
              if (toDev.type === 'buy') {
                await writeFrame(stream, {
                  type: 'ev',
                  s: 'ev-test-1',
                  d: 'dry_run',
                  acct: toDev.acct,
                  epoch: toDev.epoch,
                  ofr_id: toDev.lead.ETO_OFR_ID,
                  outcome: 'dry_run',
                  reason: 'SAFE_DRY_RUN active',
                  proc_ms: 2,
                  net_ms: 0,
                } satisfies FromDevice);
                resolve();
              }
            }
          } catch (err) {
            reject(err);
          }
        });
      });
    });

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    // Wait briefly for initial Settings/Cookies/Counts frames, then dispatch simulated lead
    await new Promise((r) => setTimeout(r, 150));
    const rtt = await clientYamux.ping();
    assert.ok(rtt >= 1);

    const simRes = await fetch(`${srv.baseUrl}/api/dev/simulate-lead`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    const simJson = (await simRes.json()) as { pushedToGateway: boolean; lead: { ETO_OFR_ID: string } };
    assert.equal(simJson.pushedToGateway, true);

    await outcomeSeen;
    await new Promise((r) => setTimeout(r, 100));

    // Sending notifyReauth when client resets the reauth stream must not crash the relay
    await srv.coordinator.notifyReauth('usr-student-1', '11223344', '401 expired');
    await new Promise((r) => setTimeout(r, 120));

    const inspector = await fetch(`${srv.baseUrl}/api/gateway/inspector`, { headers });
    const inspJson = (await inspector.json()) as {
      connectedDevices: Array<{ sid: string }>;
      events: Array<{ frame_type: string }>;
    };
    assert.equal(inspJson.connectedDevices[0]?.sid, sid);
    assert.ok(inspJson.events.some((e) => e.frame_type === 'FromDevice::ev'));

    clientYamux.goAway();
    ws.close();
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('local TLS certificate generator enables pinned HTTPS server', async () => {
  const tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadbridge-tls-'));
  const mats = generateLocalTlsMaterials(tlsDir);
  const srv = await startTestServer({
    enableLocalTls: true,
    tlsCertPath: mats.files.serverCert,
    tlsKeyPath: mats.files.serverKey,
  });

  try {
    const caPem = fs.readFileSync(mats.files.caCert);
    const body = await new Promise<string>((resolve, reject) => {
      const req = https.get(`${srv.baseUrl}/api/health`, { ca: caPem }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      });
      req.on('error', reject);
    });
    const parsed = JSON.parse(body) as { ok: boolean; tlsEnabled: boolean };
    assert.equal(parsed.ok, true);
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
    fs.rmSync(tlsDir, { recursive: true, force: true });
  }
});

test('cockpit behavior, autopilot, autoreply, preferences reset, sessions, and change-password endpoints work', async () => {
  const srv = await startTestServer();
  try {
    const login1 = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    assert.equal(login1.status, 200);
    const { sessionToken } = (await login1.json()) as { sessionToken: string };
    const headers = { 'x-session-token': sessionToken, 'Content-Type': 'application/json' };

    const login2 = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    assert.equal(login2.status, 200);

    const cookieRes = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        cookieHeader: 'im_iss=test-cockpit-iss; userDet=glid=55667788; ImeshVisitor=nm=Asha+Works|glid=55667788',
      }),
    });
    assert.equal(cookieRes.status, 200);

    const behPut = await fetch(`${srv.baseUrl}/api/autopick/behavior`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ behavior: { dailyLimit: 25, weeklyTarget: 80, skipSunday: true } }),
    });
    assert.equal(behPut.status, 200);
    const behJson = (await behPut.json()) as { behavior: { dailyLimit: number; weeklyTarget: number; skipSunday: boolean } };
    assert.equal(behJson.behavior.dailyLimit, 25);
    assert.equal(behJson.behavior.weeklyTarget, 80);
    assert.equal(behJson.behavior.skipSunday, true);

    const autoPost = await fetch(`${srv.baseUrl}/api/autopick/autopilot`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ running: true, mode: 'manual' }),
    });
    assert.equal(autoPost.status, 200);
    const autoJson = (await autoPost.json()) as { behavior: { autopilotRunning: boolean; mode: string } };
    assert.equal(autoJson.behavior.autopilotRunning, true);
    assert.equal(autoJson.behavior.mode, 'manual');

    const arPut = await fetch(`${srv.baseUrl}/api/autopick/autoreply`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        autoreply: {
          buyLeadsEnabled: true,
          enquiriesEnabled: true,
          repeatEnquiries: true,
          buyLeadMessage: 'Custom BL Reply',
          enquiryMessage: 'Custom Enquiry Reply',
        },
      }),
    });
    assert.equal(arPut.status, 200);
    const arGet = await fetch(`${srv.baseUrl}/api/autopick/autoreply`, { headers: { 'x-session-token': sessionToken } });
    const arJson = (await arGet.json()) as { autoreply: { enquiriesEnabled: boolean; buyLeadMessage: string } };
    assert.equal(arJson.autoreply.enquiriesEnabled, true);
    assert.equal(arJson.autoreply.buyLeadMessage, 'Custom BL Reply');

    await fetch(`${srv.baseUrl}/api/autopick/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ settings: { keywords: ['brass'] } }),
    });
    const resetRes = await fetch(`${srv.baseUrl}/api/autopick/reset-preferences`, {
      method: 'POST',
      headers: { 'x-session-token': sessionToken },
    });
    assert.equal(resetRes.status, 200);
    const resetJson = (await resetRes.json()) as { settings: { keywords: string[] } };
    assert.ok(!resetJson.settings.keywords.includes('brass'));
    assert.ok(resetJson.settings.keywords.length > 0);

    const sessRes = await fetch(`${srv.baseUrl}/api/auth/sessions`, { headers: { 'x-session-token': sessionToken } });
    assert.equal(sessRes.status, 200);
    const sessJson = (await sessRes.json()) as { sessions: Array<{ id: string; isCurrent: boolean }> };
    assert.ok(sessJson.sessions.length >= 2);
    const other = sessJson.sessions.find((s) => !s.isCurrent);
    assert.ok(other);

    const delRes = await fetch(`${srv.baseUrl}/api/auth/sessions/${other.id}`, {
      method: 'DELETE',
      headers: { 'x-session-token': sessionToken },
    });
    assert.equal(delRes.status, 200);

    const pwRes = await fetch(`${srv.baseUrl}/api/auth/change-password`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ currentPassword: 'School@123', newPassword: 'NewPass@123' }),
    });
    assert.equal(pwRes.status, 200);

    const oldLogin = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'NewPass@123' }),
    });
    assert.equal(newLogin.status, 200);
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('re-authenticating with a different IndiaMART account updates active GLID and scopes leads cleanly', async () => {
  const srv = await startTestServer();
  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    const { sessionToken } = (await loginRes.json()) as { sessionToken: string };
    const headers = { 'x-session-token': sessionToken, 'Content-Type': 'application/json' };

    const resA = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-A; userDet=glid=11112222; ImeshVisitor=nm=Seller+A' }),
    });
    assert.equal(resA.status, 200);
    await fetch(`${srv.baseUrl}/api/dev/simulate-lead`, { method: 'POST', headers, body: '{}' });

    const resB = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-B; userDet=glid=33334444; ImeshVisitor=nm=Seller+B' }),
    });
    assert.equal(resB.status, 200);

    const detailsRes = await fetch(`${srv.baseUrl}/api/autopick/account-details`, {
      headers: { 'x-session-token': sessionToken },
    });
    const detailsJson = (await detailsRes.json()) as { account: { glid: string } };
    assert.equal(detailsJson.account.glid, '33334444');

    const liveB = await fetch(`${srv.baseUrl}/api/autopick/live-leads?lastCursorA=0&lastCursorB=0`, {
      headers: { 'x-session-token': sessionToken },
    });
    const liveBJson = (await liveB.json()) as { leads: unknown[] };
    assert.equal(liveBJson.leads.length, 0);

    const resA2 = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-A2; userDet=glid=11112222; ImeshVisitor=nm=Seller+A' }),
    });
    assert.equal(resA2.status, 200);

    const liveA = await fetch(`${srv.baseUrl}/api/autopick/live-leads?lastCursorA=0&lastCursorB=0`, {
      headers: { 'x-session-token': sessionToken },
    });
    const liveAJson = (await liveA.json()) as { leads: unknown[] };
    assert.equal(liveAJson.leads.length, 1);
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('automatic background IndiaMART polling pulls fresh leads once and preserves existing statuses', async () => {
  let pollCalls = 0;
  const fakeHtml = `<html><body><script>window.__BL_DATA__={"response":{"DisplayList":[{"ETO_OFR_ID":"AUTO-77001","ETO_OFR_TITLE":"Automatic Brass Coupling","ETO_OFR_DESC":"Need 50 pcs","ETO_OFR_GLCAT_MCAT_NAME":"Brass Fittings","FK_GLCAT_MCAT_ID":"555","ETO_OFR_BUYER_IS_MOB_VERF":1,"GLUSR_COUNTRY":"India"}]}};</script></body></html>`;
  const srv = await startTestServer({
    autoPollIntervalMs: 50,
    liveHtmlFetcher: async (pref) => {
      if (pref === 'recent') pollCalls += 1;
      return {
        status: 200,
        html: pref === 'recent' ? fakeHtml : '<html></html>',
      };
    },
  });

  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    const { sessionToken } = (await loginRes.json()) as { sessionToken: string };
    const headers = { 'x-session-token': sessionToken, 'Content-Type': 'application/json' };

    await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-auto; userDet=glid=99001122; ImeshVisitor=nm=Auto+Co' }),
    });

    // Wait for automatic background polling ticks (without calling /api/autopick/poll-live)
    await new Promise((r) => setTimeout(r, 220));
    assert.ok(pollCalls >= 2);

    const liveRes = await fetch(`${srv.baseUrl}/api/autopick/live-leads?lastCursorA=0&lastCursorB=0`, {
      headers: { 'x-session-token': sessionToken },
    });
    const liveJson = (await liveRes.json()) as {
      leads: Array<{ id: string; ofr_id: string; status: string }>;
    };
    assert.equal(liveJson.leads.length, 1);
    assert.equal(liveJson.leads[0].ofr_id, 'AUTO-77001');
    assert.equal(liveJson.leads[0].status, 'incoming');

    // Marking the lead as 'interested' must survive subsequent background poll ticks
    await fetch(`${srv.baseUrl}/api/autopick/leads/${encodeURIComponent(liveJson.leads[0].id)}/mark`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ status: 'interested' }),
    });
    await new Promise((r) => setTimeout(r, 140));

    const histRes = await fetch(`${srv.baseUrl}/api/autopick/lead-history`, {
      headers: { 'x-session-token': sessionToken },
    });
    const histJson = (await histRes.json()) as { leads: Array<{ ofr_id: string; status: string }> };
    assert.equal(histJson.leads.length, 1);
    assert.equal(histJson.leads[0].status, 'interested');
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('IndiaMART Cloud Armor 429 cooldown stops hammering and XMPP stanza parser extracts BuyLeads', async () => {
  const sasl = buildXmppPlainAuth('12877582', 't%3DeyJhbGciOiJIUzI1NiJ9.payload.sig');
  assert.equal(
    Buffer.from(sasl, 'base64').toString('utf8'),
    '12877582@chat.indiamart.com\u000012877582\u0000eyJhbGciOiJIUzI1NiJ9.payload.sig'
  );

  const stanzaXml = `<message from="push@chat.indiamart.com/realtime_bl_new" to="12877582@chat.indiamart.com"><body>"{&quot;process_identifier&quot;:1,&quot;LOGO_TYPE&quot;:&quot;{\\"is_logo\\":true}&quot;,&quot;DisplayList&quot;:[{&quot;ETO_OFR_ID&quot;:&quot;1553999001&quot;,&quot;ETO_OFR_TITLE&quot;:&quot;Industrial Air Compressor&quot;,&quot;ETO_OFR_DESC&quot;:&quot;Need 3 units\nUrgent&quot;,&quot;ETO_OFR_GLCAT_MCAT_NAME&quot;:&quot;Compressors&quot;,&quot;FK_GLCAT_MCAT_ID&quot;:&quot;881&quot;,&quot;ETO_OFR_BUYER_IS_MOB_VERF&quot;:1,&quot;GLUSR_COUNTRY&quot;:&quot;India&quot;}]}";</body></message>`;
  const xmppLeads = parseBuyLeadStanza(stanzaXml);
  assert.equal(xmppLeads.length, 1);
  assert.equal(xmppLeads[0].ETO_OFR_ID, '1553999001');
  assert.equal(xmppLeads[0].ETO_OFR_TITLE, 'Industrial Air Compressor');

  const rateHtml = `<html><body><script>window.__BL_DATA__={"rateLimit":{"isActive":true,"retryAfterSeconds":120},"response":{"CODE":429,"MESSAGE":"Too Many Requests"}};</script></body></html>`;
  const rl = extractIndiaMartRateLimit(rateHtml, 200);
  assert.equal(rl.limited, true);
  assert.equal(rl.retryAfterSeconds, 120);

  let fetchCount = 0;
  const srv = await startTestServer({
    enableXmpp: false,
    liveHtmlFetcher: async () => {
      fetchCount += 1;
      return { status: 200, html: rateHtml };
    },
  });

  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    const { sessionToken } = (await loginRes.json()) as { sessionToken: string };
    const headers = { 'x-session-token': sessionToken, 'Content-Type': 'application/json' };

    await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-rl; userDet=glid=44556677' }),
    });
    // First explicit poll hits liveHtmlFetcher once, receives 429 from window.__BL_DATA__,
    // and activates Cloud Armor cooldown without calling remaining feeds.
    const poll1Res = await fetch(`${srv.baseUrl}/api/autopick/poll-live`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(poll1Res.status, 400);
    const poll1Json = (await poll1Res.json()) as { ok: boolean; rateLimitedSeconds?: number };
    assert.equal(poll1Json.ok, false);
    assert.equal(poll1Json.rateLimitedSeconds, 120);
    const callsAfterCooldown = fetchCount;
    assert.ok(callsAfterCooldown >= 1);

    // Subsequent poll while within 120s cooldown must NOT hit seller.indiamart.com again
    const poll2Res = await fetch(`${srv.baseUrl}/api/autopick/poll-live`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(poll2Res.status, 400);
    const poll2Json = (await poll2Res.json()) as { ok: boolean; rateLimitedSeconds?: number };
    assert.equal(poll2Json.ok, false);
    assert.ok((poll2Json.rateLimitedSeconds ?? 0) > 0);
    assert.equal(fetchCount, callsAfterCooldown);
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('IndiaMART HTTP 200 with __BL_DATA__ 401 Authentication Failed marks account reauth_required', async () => {
  const authFailHtml = `<html><body><script>window.__BL_DATA__={"response":{"CODE":401,"MESSAGE":"Authentication Failed"},"rateLimit":{"isActive":false}};</script></body></html>`;
  assert.equal(extractIndiaMartAuthError(authFailHtml, 200), '401 Authentication Failed');

  const srv = await startTestServer({
    enableXmpp: false,
    liveHtmlFetcher: async () => ({ status: 200, html: authFailHtml }),
  });

  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    const { sessionToken } = (await loginRes.json()) as { sessionToken: string };
    const headers = { 'x-session-token': sessionToken, 'Content-Type': 'application/json' };

    await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=expired-iss; userDet=glid=12877582' }),
    });

    const pollRes = await fetch(`${srv.baseUrl}/api/autopick/poll-live`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(pollRes.status, 400);
    const pollJson = (await pollRes.json()) as { ok: boolean; message: string };
    assert.equal(pollJson.ok, false);
    assert.ok(pollJson.message.includes('401 Authentication Failed'));

    const acctRes = await fetch(`${srv.baseUrl}/api/autopick/account-details`, {
      headers: { 'x-session-token': sessionToken },
    });
    const acctJson = (await acctRes.json()) as { account: { status: string } };
    assert.equal(acctJson.account.status, 'reauth_required');
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('custom keywords and countries persist across server restarts and new IndiaMART account links', async () => {
  const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadbridge-persist-'));
  const srv1 = await startTestServer({ dataDir: sharedDir, enableXmpp: false });
  let sessionToken = '';

  try {
    const loginRes = await fetch(`${srv1.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    sessionToken = ((await loginRes.json()) as { sessionToken: string }).sessionToken;
    const headers = { 'x-session-token': sessionToken, 'Content-Type': 'application/json' };

    await fetch(`${srv1.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-p1; userDet=glid=11220011' }),
    });

    const saveRes = await fetch(`${srv1.baseUrl}/api/autopick/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        settings: {
          keywords: ['tadalafil tablets', 'minoxidil 5%'],
          countries: ['United States', 'United Kingdom'],
        },
      }),
    });
    assert.equal(saveRes.status, 200);
  } finally {
    srv1.coordinator.shutdown();
    srv1.sockets.io.close();
    srv1.server.closeAllConnections?.();
    srv1.server.close();
    srv1.db.db.close();
  }

  // Simulate reopening the app against the same dataDir
  const srv2 = await startTestServer({ dataDir: sharedDir, enableXmpp: false });
  try {
    const headers = { 'x-session-token': sessionToken, 'Content-Type': 'application/json' };
    const loadedRes = await fetch(`${srv2.baseUrl}/api/autopick/settings`, {
      headers: { 'x-session-token': sessionToken },
    });
    assert.equal(loadedRes.status, 200);
    const loadedJson = (await loadedRes.json()) as {
      settings: { keywords: string[]; countries: string[] };
    };
    assert.deepEqual(loadedJson.settings.keywords, ['tadalafil tablets', 'minoxidil 5%']);
    assert.deepEqual(loadedJson.settings.countries, ['United States', 'United Kingdom']);

    // Switching to a brand-new IndiaMART seller inherits saved keywords/countries instead of resetting
    const nextAcctRes = await fetch(`${srv2.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-p2; userDet=glid=22330022' }),
    });
    assert.equal(nextAcctRes.status, 200);

    const inheritedRes = await fetch(`${srv2.baseUrl}/api/autopick/settings`, {
      headers: { 'x-session-token': sessionToken },
    });
    const inheritedJson = (await inheritedRes.json()) as {
      settings: { keywords: string[]; countries: string[] };
    };
    assert.deepEqual(inheritedJson.settings.keywords, ['tadalafil tablets', 'minoxidil 5%']);
    assert.deepEqual(inheritedJson.settings.countries, ['United States', 'United Kingdom']);
  } finally {
    srv2.coordinator.shutdown();
    srv2.sockets.io.close();
    srv2.server.closeAllConnections?.();
    srv2.server.close();
    srv2.db.db.close();
    fs.rmSync(sharedDir, { recursive: true, force: true });
  }
});

test('IndiaMART BY_LEAD_TYPE 1 and 3 mark mobile available even when ETO_OFR_BUYER_IS_MOB_VERF is 0', async () => {
  const html = `<html><body><script>window.__BL_DATA__={"response":{"DisplayList":[
    {"ETO_OFR_ID":"MOB-T3","ETO_OFR_TITLE":"Tadalafil 20mg","ETO_OFR_BUYER_IS_MOB_VERF":0,"ETO_OFR_EMAIL_VERIFIED":1,"BY_LEAD_TYPE":"3","GLUSR_COUNTRY":"USA"},
    {"ETO_OFR_ID":"MOB-T1","ETO_OFR_TITLE":"Minoxidil 5%","ETO_OFR_BUYER_IS_MOB_VERF":0,"ETO_OFR_EMAIL_VERIFIED":0,"BY_LEAD_TYPE":"1","GLUSR_COUNTRY":"UK"},
    {"ETO_OFR_ID":"MOB-T2","ETO_OFR_TITLE":"Email Only Buyer","ETO_OFR_BUYER_IS_MOB_VERF":0,"ETO_OFR_EMAIL_VERIFIED":1,"BY_LEAD_TYPE":"2","GLUSR_COUNTRY":"USA"}
  ]}};</script></body></html>`;

  const srv = await startTestServer({
    enableXmpp: false,
    liveHtmlFetcher: async (pref) => ({ status: 200, html: pref === 'recent' ? html : '<html></html>' }),
  });

  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    const { sessionToken } = (await loginRes.json()) as { sessionToken: string };
    const headers = { 'x-session-token': sessionToken, 'Content-Type': 'application/json' };

    await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-mob; userDet=glid=55443322' }),
    });

    const pollRes = await fetch(`${srv.baseUrl}/api/autopick/poll-live`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(pollRes.status, 200);

    const histRes = await fetch(`${srv.baseUrl}/api/autopick/lead-history`, {
      headers: { 'x-session-token': sessionToken },
    });
    const hist = (await histRes.json()) as {
      leads: Array<{ ofr_id: string; mob_verified: number; email_verified: number }>;
    };
    const byId = new Map(hist.leads.map((l) => [l.ofr_id, l]));
    assert.equal(byId.get('MOB-T3')?.mob_verified, 1);
    assert.equal(byId.get('MOB-T3')?.email_verified, 1);
    assert.equal(byId.get('MOB-T1')?.mob_verified, 1);
    assert.equal(byId.get('MOB-T1')?.email_verified, 0);
    assert.equal(byId.get('MOB-T2')?.mob_verified, 0);
    assert.equal(byId.get('MOB-T2')?.email_verified, 1);
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('FromDevice session_expired marks account reauth_required and preserves detailed buy failure reason', async () => {
  const srv = await startTestServer({ safeDryRun: false, enableXmpp: false });
  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    const { sessionToken } = (await loginRes.json()) as { sessionToken: string };
    const headers = { 'x-session-token': sessionToken, 'Content-Type': 'application/json' };

    await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-reauth; userDet=glid=99887766' }),
    });

    const codeRes = await fetch(`${srv.baseUrl}/api/device/gateway/pair-code`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    const { code } = (await codeRes.json()) as { code: string };
    const pairRes = await fetch(`${srv.baseUrl}/api/device/gateway/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, platform: 'windows', app_version: '1.0.0' }),
    });
    const pairData = (await pairRes.json()) as { token: string };

    const ws = new WebSocket(srv.wsUrl, {
      headers: { Authorization: `Bearer ${pairData.token}` },
    });
    const wsStream = createWebSocketStream(ws);
    const clientYamux = new YamuxSession(wsStream, { isServer: false });

    const evDone = new Promise<void>((resolve, reject) => {
      clientYamux.on('stream', (stream) => {
        stream.on('error', () => {});
        const reader = new FrameReader();
        let opened = false;
        stream.on('data', async (chunk: Buffer) => {
          try {
            const frames = reader.push(chunk);
            for (const f of frames) {
              if (!opened) {
                opened = true;
                const open = f as OpenFrame;
                if (open.type !== 'proc') {
                  stream.destroy();
                  continue;
                }
                await writeFrame(stream, { type: 'hello', ver: '1.0.0', pv: 1 } satisfies FromDevice);
                continue;
              }
              const toDev = f as ToDevice;
              if (toDev.type === 'buy') {
                await writeFrame(stream, {
                  type: 'ev',
                  s: 'ev-reauth-1',
                  d: 'session_expired',
                  acct: toDev.acct,
                  epoch: toDev.epoch,
                  ofr_id: toDev.lead.ETO_OFR_ID,
                  outcome: 'session_expired',
                  reason: 'APP_AUTH_FAILURE_CODE=402 (FAILURE)',
                  proc_ms: 1,
                  net_ms: 90,
                } satisfies FromDevice);
                resolve();
              }
            }
          } catch (err) {
            reject(err);
          }
        });
      });
    });

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await new Promise((r) => setTimeout(r, 150));

    await fetch(`${srv.baseUrl}/api/dev/simulate-lead`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    await evDone;
    await new Promise((r) => setTimeout(r, 150));

    const acctRes = await fetch(`${srv.baseUrl}/api/autopick/account-details`, {
      headers: { 'x-session-token': sessionToken },
    });
    const acctJson = (await acctRes.json()) as { account: { status: string } };
    assert.equal(acctJson.account.status, 'reauth_required');

    const histRes = await fetch(`${srv.baseUrl}/api/autopick/lead-history`, {
      headers: { 'x-session-token': sessionToken },
    });
    const hist = (await histRes.json()) as {
      leads: Array<{ status: string; rejection_reason: string | null }>;
    };
    assert.equal(hist.leads[0]?.status, 'failed');
    assert.equal(hist.leads[0]?.rejection_reason, 'APP_AUTH_FAILURE_CODE=402 (FAILURE)');

    clientYamux.goAway();
    ws.close();
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('cookie refresh helpers, lead metadata enrichment, and Set-Cookie persistence work cleanly', async () => {
  const parsedSetCookies = parseSetCookieStrings([
    'im_iss=t%3Drefreshed.jwt; Max-Age=2592000; Domain=.indiamart.com; Path=/; HttpOnly; SameSite=Lax',
    'userDet=glid=12877582|service_ids=271; Domain=.indiamart.com; Path=/; Secure',
  ]);
  assert.equal(parsedSetCookies.length, 2);
  assert.equal(hasUserDetCookie(parsedSetCookies), true);

  const merged = mergePortalCookies(
    [
      {
        name: 'im_iss',
        value: 'old',
        domain: '.indiamart.com',
        path: '/',
        http_only: true,
        secure: true,
      },
    ],
    parsedSetCookies
  );
  assert.equal(merged.changed, true);
  assert.equal(merged.cookies.length, 2);
  assert.equal(merged.cookies.find((c) => c.name === 'im_iss')?.value, 't%3Drefreshed.jwt');

  const buildJwt = (expSec: number) => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
    const pay = Buffer.from(JSON.stringify({ exp: expSec, sub: '12877582' })).toString('base64url');
    return `t%3D${hdr}.${pay}.sig`;
  };
  const nowSec = Math.floor(Date.now() / 1000);
  assert.equal(
    isImIssExpiringSoon([
      { name: 'im_iss', value: buildJwt(nowSec - 60), domain: '.indiamart.com', path: '/', http_only: true, secure: true },
    ]),
    true
  );
  assert.equal(
    isImIssExpiringSoon([
      { name: 'im_iss', value: buildJwt(nowSec + 7200), domain: '.indiamart.com', path: '/', http_only: true, secure: true },
    ]),
    false
  );
  assert.equal(
    isImIssExpiringSoon([
      { name: 'im_iss', value: 'demo-synthetic-token', domain: '.indiamart.com', path: '/', http_only: true, secure: true },
    ]),
    false
  );

  const enrichedForeign = enrichLeadBuyMetadata(
    {
      ETO_OFR_ID: '155641016885',
      ETO_OFR_TITLE: 'Antidepressant Tablets',
      ETO_OFR_DESC: '',
      ETO_OFR_GLCAT_MCAT_NAME: 'Antidepressant Medicine',
      FK_GLCAT_MCAT_ID: '135858',
      ETO_OFR_ADDITIONAL_DETAILS: null,
      ETO_OFR_BUYER_IS_MOB_VERF: 1,
      ETO_OFR_EMAIL_VERIFIED: 0,
      BY_LEAD_TYPE: '3',
      is_whatsapp_active: 1,
      GLUSR_COUNTRY: 'United Kingdom',
      BLDATETIME: '0 sec',
    },
    { source: 'xmpp' }
  ) as unknown as Record<string, unknown>;
  assert.equal(enrichedForeign.PREF, 'foreign');
  assert.equal(enrichedForeign.landingPage, 'Export');
  assert.equal(enrichedForeign.tsearch_text, 'export_leads_recent');
  assert.equal(enrichedForeign.bl_page_location, 'page=recent#city=#mcatid=#locpref=3');

  const blDisplayHtml = `<script id="__BL_DISPLAY_DATA__" type="application/json">${JSON.stringify({
    PREF: 'foreign',
    landingPage: 'Export',
    tsearch_text: 'export_leads_relevant',
    bl_page_location: 'page=relevant#city=#mcatid=#locpref=3',
    DisplayList: [
      {
        ETO_OFR_ID: '155656607352',
        ETO_OFR_TITLE: 'Tretinoin Cream',
        GLUSR_COUNTRY: 'Italy',
        ETO_OFR_BUYER_IS_MOB_VERF: 1,
        ETO_OFR_EMAIL_VERIFIED: 1,
      },
    ],
  })}</script>`;
  const parsedDisplay = extractIndiaMartLeadsFromHtml(blDisplayHtml) as unknown as Array<
    Record<string, unknown>
  >;
  assert.equal(parsedDisplay.length, 1);
  assert.equal(parsedDisplay[0].bl_page_location, 'page=relevant#city=#mcatid=#locpref=3');
  assert.equal(parsedDisplay[0].landingPage, 'Export');
  assert.equal(parsedDisplay[0].tsearch_text, 'export_leads_relevant');

  // Verify liveHtmlFetcher Set-Cookie updates are persisted to SQLite automatically
  let seenSecondCookieHeader = '';
  let callIdx = 0;
  const srv = await startTestServer({
    enableXmpp: false,
    liveHtmlFetcher: async (_pref, cookieHeader) => {
      callIdx += 1;
      if (callIdx === 2) {
        seenSecondCookieHeader = cookieHeader;
      }
      return {
        status: 200,
        setCookies:
          callIdx === 1
            ? ['im_iss=t%3Drotated-iss-token; Domain=.indiamart.com; Path=/; HttpOnly']
            : [],
        html: '<html></html>',
      };
    },
  });

  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    assert.equal(loginRes.status, 200);
    const { sessionToken } = (await loginRes.json()) as { sessionToken: string };
    const headers = { 'content-type': 'application/json', 'x-session-token': sessionToken };

    await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=initial-iss; userDet=glid=12877582' }),
    });

    await fetch(`${srv.baseUrl}/api/autopick/poll-live`, {
      method: 'POST',
      headers,
      body: '{}',
    });

    assert.match(seenSecondCookieHeader, /im_iss=t%3Drotated-iss-token/);
    const updatedAcct = srv.db.getActiveAccount('usr-student-1');
    const decrypted = srv.db.decryptCookies(updatedAcct!.cookies_enc);
    assert.equal(decrypted.find((c) => c.name === 'im_iss')?.value, 't%3Drotated-iss-token');
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('dispatchLeadForUser pushes ToDevice::buy without blocking on valid-token cookie backfill', async () => {
  const srv = await startTestServer({ enableXmpp: false });
  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    assert.equal(loginRes.status, 200);
    const { sessionToken } = (await loginRes.json()) as { sessionToken: string };
    const headers = { 'content-type': 'application/json', 'x-session-token': sessionToken };

    const hdr = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
    const pay = Buffer.from(
      JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sub: '12877582' })
    ).toString('base64url');
    await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        cookieHeader: `im_iss=t%3D${hdr}.${pay}.sig; ImeshVisitor=glid=12877582|cmid=48`,
      }),
    });

    const pairRes = await fetch(`${srv.baseUrl}/api/device/gateway/pair-code`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ acct: '12877582' }),
    });
    const pairJson = (await pairRes.json()) as { code: string };

    const regRes = await fetch(`${srv.baseUrl}/api/device/gateway/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pairJson.code,
        acct: '12877582',
        platform: 'windows',
        app_version: '1.0.0',
        device_name: 'FastTestPC',
      }),
    });
    const regJson = (await regRes.json()) as { token: string };

    const ws = new WebSocket(srv.wsUrl, {
      headers: { Authorization: `Bearer ${regJson.token}` },
    });
    const wsStream = createWebSocketStream(ws);
    const clientYamux = new YamuxSession(wsStream, { isServer: false });

    const seenBuys: string[] = [];
    const twoBuysDone = new Promise<void>((resolve, reject) => {
      clientYamux.on('stream', (stream) => {
        stream.on('error', () => {});
        const reader = new FrameReader();
        let opened = false;
        stream.on('data', async (chunk: Buffer) => {
          try {
            const frames = reader.push(chunk);
            for (const f of frames) {
              if (!opened) {
                opened = true;
                const open = f as OpenFrame;
                if (open.type !== 'proc') {
                  stream.destroy();
                  continue;
                }
                await writeFrame(stream, { type: 'hello', ver: '1.0.0', pv: 1 } satisfies FromDevice);
                continue;
              }
              const typed = f as { type: string; lead?: { ETO_OFR_ID: string; landingPage?: string } };
              if (typed.type === 'buy' && typed.lead?.ETO_OFR_ID) {
                seenBuys.push(`${typed.lead.ETO_OFR_ID}:${typed.lead.landingPage ?? ''}`);
                if (seenBuys.length >= 2) resolve();
              }
            }
          } catch (e) {
            reject(e);
          }
        });
      });
    });

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await new Promise((r) => setTimeout(r, 150));

    const t0 = Date.now();
    await Promise.all([
      srv.coordinator.dispatchLeadForUser('usr-student-1', {
        ETO_OFR_ID: 'FAST-1',
        ETO_OFR_TITLE: 'Tadalafil Tablets',
        ETO_OFR_DESC: '',
        ETO_OFR_GLCAT_MCAT_NAME: 'Tablets',
        FK_GLCAT_MCAT_ID: '100',
        ETO_OFR_ADDITIONAL_DETAILS: null,
        ETO_OFR_BUYER_IS_MOB_VERF: 1,
        ETO_OFR_EMAIL_VERIFIED: 1,
        BY_LEAD_TYPE: '3',
        is_whatsapp_active: 1,
        GLUSR_COUNTRY: 'USA',
        BLDATETIME: '0 sec',
      }),
      srv.coordinator.dispatchLeadForUser('usr-student-1', {
        ETO_OFR_ID: 'FAST-2',
        ETO_OFR_TITLE: 'Ivermectin Tablets',
        ETO_OFR_DESC: '',
        ETO_OFR_GLCAT_MCAT_NAME: 'Tablets',
        FK_GLCAT_MCAT_ID: '100',
        ETO_OFR_ADDITIONAL_DETAILS: null,
        ETO_OFR_BUYER_IS_MOB_VERF: 1,
        ETO_OFR_EMAIL_VERIFIED: 0,
        BY_LEAD_TYPE: '1',
        is_whatsapp_active: 1,
        GLUSR_COUNTRY: 'United Kingdom',
        BLDATETIME: '0 sec',
      }),
    ]);

    await twoBuysDone;
    const elapsedMs = Date.now() - t0;
    assert.equal(seenBuys.length, 2);
    assert.ok(seenBuys.includes('FAST-1:Export'));
    assert.ok(seenBuys.includes('FAST-2:Export'));
    assert.ok(elapsedMs < 2000, `expected fast dispatch, got ${elapsedMs}ms`);

    clientYamux.goAway();
    ws.close();
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('extractIndiaMartRateLimit honors full Cloud Armor retryAfterSeconds from getBLDisplayData payload', () => {
  const rateHtml = `<script>window.__BL_DATA__={"response":{"CODE":429,"MESSAGE":"Too Many Requests"},"rateLimit":{"isActive":true,"retryAfterSeconds":662}};</script>`;
  const rl = extractIndiaMartRateLimit(rateHtml, 429, null);
  assert.equal(rl.limited, true);
  assert.equal(rl.retryAfterSeconds, 180);

  const embedded = extractIndiaMartRateLimit(rateHtml, 200, null);
  assert.equal(embedded.limited, true);
  assert.equal(embedded.retryAfterSeconds, 662);

  const hdrOnly = extractIndiaMartRateLimit('', 429, '662');
  assert.equal(hdrOnly.limited, true);
  assert.equal(hdrOnly.retryAfterSeconds, 662);
});

test('poll-live preserves earlier feed leads on mid-loop 429 and shares GLID cooldown across users', async () => {
  let fetchCalls = 0;
  const recentHtml = `<html><body><script>window.__BL_DATA__={"response":{"DisplayList":[{"ETO_OFR_ID":"PARTIAL-1","ETO_OFR_TITLE":"Partial Feed Brass Valve","ETO_OFR_DESC":"Need 25 valves","ETO_OFR_GLCAT_MCAT_NAME":"Valves","FK_GLCAT_MCAT_ID":"222","ETO_OFR_BUYER_IS_MOB_VERF":1,"GLUSR_COUNTRY":"India"}]}};</script></body></html>`;
  const rateLimitHtml = `<html><body><script>window.__BL_DATA__={"response":{"CODE":429,"MESSAGE":"Too Many Requests"},"rateLimit":{"isActive":true,"retryAfterSeconds":120}};</script></body></html>`;

  const srv = await startTestServer({
    enableXmpp: false,
    liveHtmlFetcher: async (pref) => {
      fetchCalls += 1;
      if (pref === 'recent') {
        return { status: 200, html: recentHtml };
      }
      return { status: 429, html: rateLimitHtml, retryAfterHeader: '120' };
    },
  });

  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    assert.equal(loginRes.status, 200);
    const { sessionToken } = (await loginRes.json()) as { sessionToken: string };
    const headers1 = { 'x-session-token': sessionToken, 'Content-Type': 'application/json' };

    const cookie1Res = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers: headers1,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-u1; userDet=glid=77889900; ImeshVisitor=nm=User+One' }),
    });
    assert.equal(cookie1Res.status, 200);

    await fetch(`${srv.baseUrl}/api/autopick/poll-live`, {
      method: 'POST',
      headers: headers1,
      body: '{}',
    });

    // Partial lead fetched from 'recent' before subsequent feed hit 429 must still be saved
    const live1Res = await fetch(`${srv.baseUrl}/api/autopick/live-leads?lastCursorA=0&lastCursorB=0`, {
      headers: { 'x-session-token': sessionToken },
    });
    assert.equal(live1Res.status, 200);
    const live1Json = (await live1Res.json()) as { leads: Array<{ ofr_id: string }> };
    assert.equal(live1Json.leads.some((l) => l.ofr_id === 'PARTIAL-1'), true);

    // Second user sharing the same GLID must respect the active GLID cooldown without fetching again
    srv.db.upsertFirebaseUser({
      uid: 'usr-glid-2',
      email: 'glid2@example.com',
      name: 'GLID Two',
      subscription_status: 'active',
      plan: 'commercial',
      syncSubscription: true,
    });
    const token2 = srv.db.createSession('usr-glid-2');
    const headers2 = { 'x-session-token': token2, 'Content-Type': 'application/json' };

    const cookie2Res = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers: headers2,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-u2; userDet=glid=77889900; ImeshVisitor=nm=User+Two' }),
    });
    assert.equal(cookie2Res.status, 200);

    const callsBeforeUser2 = fetchCalls;
    await fetch(`${srv.baseUrl}/api/autopick/poll-live`, {
      method: 'POST',
      headers: headers2,
      body: '{}',
    });
    assert.equal(fetchCalls, callsBeforeUser2);
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('switching IndiaMART accounts marks prior account disconnected and discards in-flight leads from prior account', async () => {
  let resolveFetchGate!: () => void;
  const fetchGate = new Promise<void>((r) => {
    resolveFetchGate = r;
  });
  let notifyFirstFetchStarted!: () => void;
  const firstFetchStarted = new Promise<void>((r) => {
    notifyFirstFetchStarted = r;
  });
  let firstCall = true;
  const staleHtml = `<html><body><script>window.__BL_DATA__={"response":{"DisplayList":[{"ETO_OFR_ID":"STALE-A-1","ETO_OFR_TITLE":"Stale Account A Valve","ETO_OFR_DESC":"Old account lead","ETO_OFR_GLCAT_MCAT_NAME":"Valves","FK_GLCAT_MCAT_ID":"222","ETO_OFR_BUYER_IS_MOB_VERF":1,"GLUSR_COUNTRY":"India"}]}};</script></body></html>`;

  const srv = await startTestServer({
    enableXmpp: false,
    liveHtmlFetcher: async (pref) => {
      if (firstCall && pref === 'recent') {
        firstCall = false;
        notifyFirstFetchStarted();
        await fetchGate;
        return { status: 200, html: staleHtml };
      }
      return { status: 200, html: '<html></html>' };
    },
  });

  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/email/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@leadbridge.local', password: 'School@123' }),
    });
    assert.equal(loginRes.status, 200);
    const { sessionToken } = (await loginRes.json()) as { sessionToken: string };
    const headers = { 'x-session-token': sessionToken, 'Content-Type': 'application/json' };

    const resA = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-A; userDet=glid=11112222; ImeshVisitor=nm=Seller+A' }),
    });
    assert.equal(resA.status, 200);

    // Start in-flight poll on Account A and pause inside liveHtmlFetcher
    const inFlightPoll = fetch(`${srv.baseUrl}/api/autopick/poll-live`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    await firstFetchStarted;

    // Switch user to Account B while Account A poll is still awaiting HTTP
    const resB = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookieHeader: 'im_iss=iss-B; userDet=glid=33334444; ImeshVisitor=nm=Seller+B' }),
    });
    assert.equal(resB.status, 200);

    const rowA = srv.db.db
      .prepare("SELECT status FROM indiamart_accounts WHERE user_id = 'usr-student-1' AND glid = '11112222'")
      .get() as { status: string } | undefined;
    const rowB = srv.db.db
      .prepare("SELECT status FROM indiamart_accounts WHERE user_id = 'usr-student-1' AND glid = '33334444'")
      .get() as { status: string } | undefined;
    assert.equal(rowA?.status, 'disconnected');
    assert.equal(rowB?.status, 'connected');

    // Release Account A's HTTP fetch and verify its stale lead does NOT land under Account B
    resolveFetchGate();
    const pollResp = await inFlightPoll;
    assert.equal(pollResp.status, 200);

    const liveBRes = await fetch(`${srv.baseUrl}/api/autopick/live-leads?lastCursorA=0&lastCursorB=0`, {
      headers: { 'x-session-token': sessionToken },
    });
    const liveBJson = (await liveBRes.json()) as { leads: Array<{ ofr_id: string }> };
    assert.equal(liveBJson.leads.length, 0);
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('getBLDisplayData payloads use explicit filter specs, pagination, and fast path across all feeds', () => {
  const recent = buildBLDisplayDataPayload('262499649', 'recent');
  assert.equal(recent.glusrid, '262499649');
  assert.equal(recent.LocPref, '1');
  assert.equal(recent.pref_city_lead, 1);
  assert.equal(recent.inbox, '');
  assert.equal(recent.is_catalog, '');
  assert.equal(recent.start, 1);
  assert.equal(recent.end, 20);

  const recentExportPref = buildBLDisplayDataPayload('276798683', 'recent', {
    locPref: extractLocPrefFromCookieHeader('im_iss=t=1; userDet=glid%3D276798683%7Cloc_pref%3D3'),
  });
  assert.equal(recentExportPref.LocPref, '1');
  assert.equal(recentExportPref.pref_city_lead, 1);
  assert.equal(recentExportPref.inbox, '');

  const recentRecommendedPref = buildBLDisplayDataPayload('276798683', 'recent', {
    locPref: extractLocPrefFromCookieHeader('im_iss=t=1; userDet=glid%3D276798683%7Cloc_pref%3D3'),
    recentFeedMode: 'recommended',
  });
  assert.equal(recentRecommendedPref.LocPref, '3');
  assert.equal(recentRecommendedPref.pref_city_lead, 0);

  const catalog = buildBLDisplayDataPayload('262499649', 'catalog');
  assert.equal(catalog.LocPref, '1');
  assert.equal(catalog.pref_city_lead, 1);
  assert.equal(catalog.is_catalog, '1');
  assert.equal(catalog.inbox, '');

  const foreignRecent = buildBLDisplayDataPayload('262499649', 'foreign');
  assert.equal(foreignRecent.LocPref, '3');
  assert.equal(foreignRecent.pref_city_lead, 1);
  assert.equal(foreignRecent.inbox, '');
  assert.equal(foreignRecent.start, 1);
  assert.equal(foreignRecent.end, 20);

  const foreignRelevantPage2 = buildBLDisplayDataPayload('262499649', 'foreign', {
    start: 21,
    end: 40,
    inbox: 'P',
  });
  assert.equal(foreignRelevantPage2.LocPref, '3');
  assert.equal(foreignRelevantPage2.pref_city_lead, 1);
  assert.equal(foreignRelevantPage2.inbox, 'P');
  assert.equal(foreignRelevantPage2.start, 21);
  assert.equal(foreignRelevantPage2.end, 40);

  const relevant = buildBLDisplayDataPayload('262499649', 'relevant');
  assert.equal(relevant.LocPref, '1');
  assert.equal(relevant.pref_city_lead, 0);
  assert.equal(relevant.inbox, 'P');

  assert.equal(shouldUseDisplayDataFastPathFirst('recent'), true);
  assert.equal(shouldUseDisplayDataFastPathFirst('foreign'), true);
  assert.equal(shouldUseDisplayDataFastPathFirst('catalog'), true);
  assert.equal(shouldUseDisplayDataFastPathFirst('relevant'), true);

  const catalogParsed = extractIndiaMartLeadsFromHtml(
    '<script id="__BL_DISPLAY_DATA__" type="application/json">{"PREF":"catalog","IS_CATALOG_VIEW":true,"DisplayList":[{"ETO_OFR_ID":"CAT-1","ETO_OFR_TITLE":"Catalog Lead"}]}</script>'
  );
  assert.equal(catalogParsed.length, 1);
  assert.equal(catalogParsed[0].IS_CATALOG_VIEW, true);

  const emptyParsed = extractIndiaMartLeadsFromHtml(
    '<script id="__BL_DISPLAY_DATA__" type="application/json">{"DisplayList":[]}</script>'
  );
  assert.equal(emptyParsed.length, 0);
});

test('parseBuyLeadStanza extracts all offers across multi-message and multi-body XMPP frames', () => {
  const firstOffer = JSON.stringify({
    ETO_OFR_ID: '156118102434',
    ETO_OFR_TITLE: '140mg Sildalist Strong Sildenafil Tadalafil Tablets',
    GLUSR_COUNTRY: 'USA',
  });
  const secondOffer = JSON.stringify({
    ETO_OFR_ID: '156118109999',
    ETO_OFR_TITLE: 'Tadalafil 20mg Tablets',
    GLUSR_COUNTRY: 'United Kingdom',
  });
  const duplicateFirst = JSON.stringify({
    ETO_OFR_ID: '156118102434',
    ETO_OFR_TITLE: '140mg Sildalist Strong Sildenafil Tadalafil Tablets',
    GLUSR_COUNTRY: 'USA',
  });

  const frame =
    `<message from='bot@chat.indiamart.com/realtime_bl'><body>${firstOffer}</body><body>${duplicateFirst}</body></message>` +
    `<message from='bot@chat.indiamart.com/realtime_bl'><body>${secondOffer}</body></message>`;

  const parsed = parseBuyLeadStanza(frame);
  assert.equal(parsed.length, 2);
  assert.deepEqual(
    parsed.map((l) => l.ETO_OFR_ID),
    ['156118102434', '156118109999']
  );
  assert.equal(parsed[0].GLUSR_COUNTRY, 'USA');
  assert.equal(parsed[1].ETO_OFR_TITLE, 'Tadalafil 20mg Tablets');

  // XEP-0280 Message Carbons wrapped <received><forwarded><message ...>
  const ivermectinOffer = JSON.stringify({
    ETO_OFR_ID: '156206552967',
    ETO_OFR_TITLE: 'Ivermectin Tablets',
    GLUSR_COUNTRY: 'Australia',
  });
  const carbonFrame =
    `<message xmlns='jabber:client' from='276798683@chat.indiamart.com' to='276798683@chat.indiamart.com/SELLERMY-1'>` +
    `<received xmlns='urn:xmpp:carbons:2'><forwarded xmlns='urn:xmpp:forward:0'>` +
    `<message from='bot@chat.indiamart.com/realtime_bl'><body>${ivermectinOffer}</body></message>` +
    `</forwarded></received></message>`;
  const carbonParsed = parseBuyLeadStanza(carbonFrame);
  assert.equal(carbonParsed.length, 1);
  assert.equal(carbonParsed[0].ETO_OFR_ID, '156206552967');
  assert.equal(carbonParsed[0].GLUSR_COUNTRY, 'Australia');

  const initStanzas = buildXmppPostBindStanzas();
  assert.ok(initStanzas.some((s) => s.includes('<priority>127</priority>')));
  assert.ok(initStanzas.some((s) => s.includes('urn:xmpp:carbons:2')));
  assert.ok(initStanzas.some((s) => s.includes('jabber:iq:roster')));
  assert.equal(
    buildXmppIqResponse("<iq id='p1' from='chat.indiamart.com' type='get'><ping xmlns='urn:xmpp:ping'/></iq>"),
    '<iq id="p1" to="chat.indiamart.com" type="result" xmlns="jabber:client"/>'
  );
  const verReply = buildXmppIqResponse("<iq id='v1' from='chat.indiamart.com' type='get'><query xmlns='jabber:iq:version'/></iq>");
  assert.ok(verReply && verReply.includes('jabber:iq:version') && verReply.includes('type="result"'));

  const exportOnlySchedule = buildBackgroundPollSchedule('3', { includeIndia: false });
  assert.ok(exportOnlySchedule.filter((s) => s.pref === 'foreign').length >= 3);
  assert.ok(!exportOnlySchedule.some((s) => s.pref === 'recent'));
  assert.ok(exportOnlySchedule.some((s) => s.pref === 'catalog' && s.fetchOpts?.locPref === '3'));

  const exportOnlySkipDom = buildBackgroundPollSchedule('1', { skipDomestic: true });
  assert.ok(!exportOnlySkipDom.some((s) => s.pref === 'recent'));
  assert.ok(exportOnlySkipDom.filter((s) => s.pref === 'foreign').length >= 3);

  const mixedExportPref = buildBackgroundPollSchedule('3', { includeIndia: true });
  assert.ok(mixedExportPref.filter((s) => s.pref === 'foreign').length >= 3);
  assert.ok(mixedExportPref.some((s) => s.pref === 'recent'));
  assert.ok(mixedExportPref.some((s) => s.pref === 'catalog'));

  const recSchedule = buildBackgroundPollSchedule('3', { recentFeedMode: 'recommended' });
  assert.ok(recSchedule.some((s) => s.pref === 'relevant'));
  assert.ok(recSchedule.some((s) => s.pref === 'catalog'));

  const domesticSchedule = buildBackgroundPollSchedule('1');
  assert.ok(domesticSchedule.filter((s) => s.pref === 'recent').length >= 3);
  assert.ok(domesticSchedule.filter((s) => s.pref === 'foreign').length >= 2);
  assert.ok(domesticSchedule.some((s) => s.pref === 'catalog'));
});

test('LocalDatabase normalizes phone_filter and recent_feed_mode backward-compatibly', async () => {
  const { LocalDatabase, DEFAULT_FILTER_SETTINGS } = await import('../src/db.js');
  const db = new LocalDatabase(':memory:', ':memory:');
  db.upsertIndiaMartAccount({
    userId: 'usr-student-1',
    glid: '99887766',
    accountName: 'IndiaMART Seller (99887766)',
    ownerName: 'Test Owner',
    cookies: [{ name: 'im_iss', value: 't=1', domain: '.indiamart.com', path: '/', http_only: false, secure: true }],
  });

  const initial = db.getEffectiveUserSettings('usr-student-1');
  assert.equal(initial.recent_feed_mode, 'all');
  assert.equal(initial.phone_filter, 'available');

  const verified = db.updateUserSettings('usr-student-1', {
    ...DEFAULT_FILTER_SETTINGS,
    phone_filter: 'verified',
    recent_feed_mode: 'recommended',
  });
  assert.equal(verified.phone_filter, 'verified');
  assert.equal(verified.mobile_required, true);
  assert.equal(verified.recent_feed_mode, 'recommended');

  const legacyDisabled = db.updateUserSettings('usr-student-1', {
    ...verified,
    mobile_required: false,
  });
  assert.equal(legacyDisabled.phone_filter, 'any');
  assert.equal(legacyDisabled.mobile_required, false);
});

test('YamuxStream emits WindowUpdate across bursts exceeding 256 KiB', async () => {
  const { Duplex } = await import('node:stream');
  const { INITIAL_STREAM_WINDOW, YamuxSession, YamuxType } = await import('../src/yamux/session.js');

  const updates: number[] = [];
  let peerStream: InstanceType<typeof Duplex>;
  const hostStream = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, cb) {
      if (chunk.length >= 12 && chunk.readUInt8(1) === YamuxType.WindowUpdate) {
        const sid = chunk.readUInt32BE(4);
        const delta = chunk.readUInt32BE(8);
        if (sid === 2 && delta > 0) updates.push(delta);
      }
      peerStream.push(chunk);
      cb();
    },
  });
  peerStream = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, cb) {
      hostStream.push(chunk);
      cb();
    },
  });

  const session = new YamuxSession(hostStream, { isServer: true });
  const s = session.openStream();
  let totalRead = 0;
  s.on('data', (chunk: Buffer) => {
    totalRead += chunk.length;
  });

  const payload = Buffer.alloc(1024, 65);
  const frameCount = Math.ceil((INITIAL_STREAM_WINDOW * 1.5) / payload.length);
  const parts: Buffer[] = [];
  for (let i = 0; i < frameCount; i++) {
    const hdr = Buffer.allocUnsafe(12);
    hdr.writeUInt8(0, 0);
    hdr.writeUInt8(YamuxType.Data, 1);
    hdr.writeUInt16BE(0, 2);
    hdr.writeUInt32BE(2, 4);
    hdr.writeUInt32BE(payload.length, 8);
    parts.push(hdr, payload);
  }
  hostStream.push(Buffer.concat(parts));
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(totalRead, frameCount * payload.length);
  const totalUpdated = updates.reduce((a, b) => a + b, 0);
  assert.ok(totalUpdated >= INITIAL_STREAM_WINDOW);
  session.goAway();
});

test('ImCoordinator skips repeated empty catalog ticks and preserves source metadata', async () => {
  const { LocalDatabase } = await import('../src/db.js');
  const { ImCoordinator, enrichLeadBuyMetadata } = await import('../src/relay/im-coordinator.js');
  const db = new LocalDatabase(':memory:', ':memory:');
  db.upsertIndiaMartAccount({
    userId: 'usr-student-1',
    glid: '276798683',
    accountName: 'IndiaMART Seller (276798683)',
    ownerName: 'Test Owner',
    cookies: [
      { name: 'im_iss', value: 't=1', domain: '.indiamart.com', path: '/', http_only: false, secure: true },
      { name: 'userDet', value: 'glid=276798683|loc_pref=3', domain: '.indiamart.com', path: '/', http_only: false, secure: true },
    ],
  });

  const fetchedPrefs: string[] = [];
  const noopSockets = {
    emitToUser: () => {},
    disconnectUserSockets: () => {},
  } as never;

  const coord = new ImCoordinator(db, noopSockets, {
    autoPollIntervalMs: 0,
    enableXmpp: false,
    liveHtmlFetcher: async (pref) => {
      fetchedPrefs.push(pref);
      return { status: 200, html: '<script id="__BL_DISPLAY_DATA__" type="application/json">{"DisplayList":[]}</script>' };
    },
  });

  const priv = coord as unknown as {
    usesRealIndiaMartHttp: boolean;
    accountPollTickById: Map<string, number>;
    emptyCatalogStreakByAccount: Map<string, number>;
    lastCatalogPollTickByAccount: Map<string, number>;
  };
  priv.usesRealIndiaMartHttp = true;

  const acct = db.getActiveAccount('usr-student-1')!;
  priv.emptyCatalogStreakByAccount.set(acct.id, 2);
  priv.lastCatalogPollTickByAccount.set(acct.id, 3);
  priv.accountPollTickById.set(acct.id, 3);
  (coord as unknown as { initialPollDoneByAccount: Set<string> }).initialPollDoneByAccount.add(acct.id);

  // At tick 3 in [foreign, recent, foreign, catalog, foreign, recent], catalog should be skipped
  await coord.pollLiveIndiaMartForUser('usr-student-1', { background: true });
  assert.ok(fetchedPrefs[0] === 'foreign' || fetchedPrefs[0] === 'recent');
  assert.ok(!fetchedPrefs.includes('catalog'));

  const xmppTagged = enrichLeadBuyMetadata(
    {
      ETO_OFR_ID: '991122',
      ETO_OFR_TITLE: 'Tretinoin Cream',
      ETO_OFR_DESC: '',
      ETO_OFR_GLCAT_MCAT_NAME: '',
      FK_GLCAT_MCAT_ID: '',
      ETO_OFR_ADDITIONAL_DETAILS: null,
      ETO_OFR_BUYER_IS_MOB_VERF: 1,
      ETO_OFR_EMAIL_VERIFIED: 0,
      BY_LEAD_TYPE: '1',
      is_whatsapp_active: 0,
      GLUSR_COUNTRY: 'USA',
      BLDATETIME: '0 sec',
    },
    { source: 'xmpp' }
  ) as unknown as Record<string, unknown>;
  assert.equal(xmppTagged.SOURCE, 'xmpp');
  coord.shutdown();
});

test('ImCoordinator applies 90s/180s WAF fallback and retains adaptive delay across <10 clean polls', async () => {
  const { LocalDatabase } = await import('../src/db.js');
  const { ImCoordinator } = await import('../src/relay/im-coordinator.js');
  const db = new LocalDatabase(':memory:', ':memory:');
  db.upsertIndiaMartAccount({
    userId: 'usr-student-1',
    glid: '276798683',
    accountName: 'IndiaMART Seller (276798683)',
    ownerName: 'Test Owner',
    cookies: [{ name: 'im_iss', value: 't=1', domain: '.indiamart.com', path: '/', http_only: false, secure: true }],
  });

  let return429 = true;
  const noopSockets = { emitToUser: () => {}, disconnectUserSockets: () => {} } as never;
  const coord = new ImCoordinator(db, noopSockets, {
    autoPollIntervalMs: 0,
    enableXmpp: false,
    liveHtmlFetcher: async () =>
      return429
        ? { status: 429, html: 'Too Many Requests' }
        : { status: 200, html: '<script id="__BL_DISPLAY_DATA__" type="application/json">{"DisplayList":[]}</script>' },
  });

  const priv = coord as unknown as {
    usesRealIndiaMartHttp: boolean;
    rateLimitByAccount: Map<string, { untilMs: number; retryAfterSeconds: number }>;
    adaptivePollByAccount: Map<string, { extraDelayMs: number; nextAllowedAtMs: number; consecutive429: number; successStreak: number }>;
  };
  priv.usesRealIndiaMartHttp = true;

  const first429 = await coord.pollLiveIndiaMartForUser('usr-student-1', { background: true });
  assert.equal(first429.rateLimitedSeconds, 90);
  assert.equal(priv.adaptivePollByAccount.get('276798683')?.extraDelayMs, 4_500);

  // Simulate cooldown elapsed and verify adaptive extraDelayMs holds across 5 clean responses before 10-poll decay
  priv.rateLimitByAccount.delete('276798683');
  priv.adaptivePollByAccount.set('276798683', {
    extraDelayMs: 4_500,
    nextAllowedAtMs: 0,
    consecutive429: 0,
    successStreak: 0,
  });
  return429 = false;
  for (let i = 0; i < 5; i++) {
    const entry = priv.adaptivePollByAccount.get('276798683');
    if (entry) entry.nextAllowedAtMs = 0;
    await coord.pollLiveIndiaMartForUser('usr-student-1', { background: true });
  }
  const mid = priv.adaptivePollByAccount.get('276798683');
  assert.equal(mid?.extraDelayMs, 4_500);
  assert.equal(mid?.successStreak, 5);

  // Reaching 10 clean responses decays extraDelayMs once by 500ms
  for (let i = 0; i < 5; i++) {
    const entry = priv.adaptivePollByAccount.get('276798683');
    if (entry) entry.nextAllowedAtMs = 0;
    await coord.pollLiveIndiaMartForUser('usr-student-1', { background: true });
  }
  const after10 = priv.adaptivePollByAccount.get('276798683');
  assert.equal(after10?.extraDelayMs, 4_000);
  assert.equal(after10?.successStreak, 0);
  coord.shutdown();
});

test('ImCoordinator drops domestic India leads on ingestion when countries exclude India', async () => {
  const { LocalDatabase, DEFAULT_FILTER_SETTINGS } = await import('../src/db.js');
  const { ImCoordinator } = await import('../src/relay/im-coordinator.js');
  const db = new LocalDatabase(':memory:', ':memory:');
  db.upsertIndiaMartAccount({
    userId: 'usr-student-1',
    glid: '276798683',
    accountName: 'Export Seller',
    ownerName: 'Seller',
    cookies: [{ name: 'im_iss', value: 't=tok', domain: '.indiamart.com', path: '/', http_only: true, secure: true }],
  });
  db.updateUserSettings('usr-student-1', {
    ...DEFAULT_FILTER_SETTINGS,
    countries: ['United States', 'Australia'],
    skip_domestic: false,
    skip_foreign: false,
  });

  const emitted: Array<{ event: string; payload: unknown }> = [];
  const sockets = {
    emitToUser: (_u: string, event: string, payload: unknown) => {
      emitted.push({ event, payload });
    },
    disconnectUserSockets: () => {},
  } as never;

  const coord = new ImCoordinator(db, sockets, {
    autoPollIntervalMs: 0,
    enableXmpp: false,
    liveHtmlFetcher: async (pref) => ({
      status: 200,
      html:
        pref === 'foreign'
          ? '<script id="__BL_DISPLAY_DATA__" type="application/json">{"DisplayList":[{"ETO_OFR_ID":"IN-1","ETO_OFR_TITLE":"Ivermectin","GLUSR_COUNTRY":"India","FK_GL_COUNTRY_ISO":"IN","ETO_OFR_BUYER_IS_MOB_VERF":1},{"ETO_OFR_ID":"US-1","ETO_OFR_TITLE":"Ivermectin","GLUSR_COUNTRY":"United States","FK_GL_COUNTRY_ISO":"US","ETO_OFR_BUYER_IS_MOB_VERF":1}]}</script>'
          : '<script id="__BL_DISPLAY_DATA__" type="application/json">{"DisplayList":[]}</script>',
    }),
  });

  await coord.pollLiveIndiaMartForUser('usr-student-1');
  const savedIds = (db.db.prepare('SELECT ofr_id FROM leads WHERE user_id = ?').all('usr-student-1') as Array<{ ofr_id: string }>).map(
    (r) => r.ofr_id
  );
  assert.deepEqual(savedIds, ['US-1']);
  coord.shutdown();
  db.db.close();
});

test('GET /api/autopick/live-leads hides pre-existing domestic India rows for export-only accounts', async () => {
  const srv = await startTestServer({ autoPollIntervalMs: 0, enableXmpp: false });
  try {
    srv.db.upsertFirebaseUser({
      uid: 'usr-exp-only',
      email: 'exponly@test.local',
      name: 'Export Only',
      subscription_status: 'active',
      plan: 'commercial',
      syncSubscription: true,
    });
    const acct = srv.db.upsertIndiaMartAccount({
      userId: 'usr-exp-only',
      glid: '99887700',
      accountName: 'Export Co',
      ownerName: 'Owner',
      cookies: [{ name: 'im_iss', value: 't=tok', domain: '.indiamart.com', path: '/', http_only: true, secure: true }],
    });
    srv.db.upsertLead({
      userId: 'usr-exp-only',
      accountId: acct.id,
      lead: {
        ETO_OFR_ID: 'OLD-IN-1',
        ETO_OFR_TITLE: 'India Lead',
        ETO_OFR_DESC: '',
        ETO_OFR_GLCAT_MCAT_NAME: '',
        FK_GLCAT_MCAT_ID: '',
        ETO_OFR_ADDITIONAL_DETAILS: null,
        ETO_OFR_BUYER_IS_MOB_VERF: 1,
        ETO_OFR_EMAIL_VERIFIED: 0,
        BY_LEAD_TYPE: '1',
        is_whatsapp_active: 0,
        GLUSR_COUNTRY: 'India',
        BLDATETIME: '0 sec',
      },
      status: 'rejected',
      rejectionReason: 'country_excluded:India',
    });
    srv.db.upsertLead({
      userId: 'usr-exp-only',
      accountId: acct.id,
      lead: {
        ETO_OFR_ID: 'EXP-US-1',
        ETO_OFR_TITLE: 'Export Lead',
        ETO_OFR_DESC: '',
        ETO_OFR_GLCAT_MCAT_NAME: '',
        FK_GLCAT_MCAT_ID: '',
        ETO_OFR_ADDITIONAL_DETAILS: null,
        ETO_OFR_BUYER_IS_MOB_VERF: 1,
        ETO_OFR_EMAIL_VERIFIED: 0,
        BY_LEAD_TYPE: '1',
        is_whatsapp_active: 0,
        GLUSR_COUNTRY: 'USA',
        BLDATETIME: '0 sec',
      },
      status: 'incoming',
    });
    srv.db.updateUserSettings('usr-exp-only', {
      ...((await import('../src/db.js')).DEFAULT_FILTER_SETTINGS),
      countries: ['USA', 'United States'],
      skip_domestic: false,
      skip_foreign: false,
    });
    const token = srv.db.createSession('usr-exp-only');
    const resp = await fetch(`${srv.baseUrl}/api/autopick/live-leads?lastCursorA=0&lastCursorB=0`, {
      headers: { 'x-session-token': token },
    });
    assert.equal(resp.status, 200);
    const json = (await resp.json()) as { leads: Array<{ ofr_id: string }> };
    assert.deepEqual(
      json.leads.map((l) => l.ofr_id),
      ['EXP-US-1']
    );
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
  }
});

test('ImCoordinator queues bounded page-2 catch-up after a full unseen page and resets once caught up', async () => {
  const { LocalDatabase } = await import('../src/db.js');
  const { ImCoordinator } = await import('../src/relay/im-coordinator.js');
  const db = new LocalDatabase(':memory:', ':memory:');
  db.upsertIndiaMartAccount({
    userId: 'usr-student-1',
    glid: '276798683',
    accountName: 'IndiaMART Seller (276798683)',
    ownerName: 'Test Owner',
    cookies: [{ name: 'im_iss', value: 't=1', domain: '.indiamart.com', path: '/', http_only: false, secure: true }],
  });

  const makeOffer = (id: number) => ({
    ETO_OFR_ID: String(id),
    ETO_OFR_TITLE: `Offer ${id}`,
    ETO_OFR_GLCAT_MCAT_NAME: 'Pharma',
    FK_GLCAT_MCAT_ID: '100',
    GLUSR_COUNTRY: 'India',
    BY_LEAD_TYPE: '1',
    ETO_OFR_BUYER_IS_MOB_VERF: 1,
    BLDATETIME: '0 sec',
  });

  const seenRequests: Array<{ pref: string; start?: number; end?: number }> = [];
  const noopSockets = { emitToUser: () => {}, disconnectUserSockets: () => {} } as never;
  const coord = new ImCoordinator(db, noopSockets, {
    autoPollIntervalMs: 0,
    enableXmpp: false,
    liveHtmlFetcher: async (pref, _cookie, opts) => {
      seenRequests.push({ pref, start: opts?.start, end: opts?.end });
      const start = opts?.start ?? 1;
      const items =
        start === 1
          ? Array.from({ length: 20 }, (_, i) => makeOffer(1000 + i))
          : Array.from({ length: 11 }, (_, i) => makeOffer(2000 + i));
      return {
        status: 200,
        html: `<script id="__BL_DISPLAY_DATA__" type="application/json">${JSON.stringify({ DisplayList: items })}</script>`,
      };
    },
  });

  const priv = coord as unknown as {
    usesRealIndiaMartHttp: boolean;
    pendingCatchupPageByAccountFeed: Map<string, number>;
  };
  priv.usesRealIndiaMartHttp = true;

  // Tick 1: initial background poll fetches recent 1..20 (all 20 unseen) -> queues page 2
  const r1 = await coord.pollLiveIndiaMartForUser('usr-student-1', { background: true });
  assert.equal(r1.newCount, 20);
  assert.equal(seenRequests[0]?.pref, 'recent');
  assert.equal(seenRequests[0]?.start, 1);
  assert.equal(seenRequests[0]?.end, 20);

  // Tick 2: background poll automatically drains page 2 (21..40), grabs 11 missed leads, resets queue
  const r2 = await coord.pollLiveIndiaMartForUser('usr-student-1', { background: true });
  assert.equal(r2.newCount, 11);
  assert.equal(seenRequests[1]?.pref, 'recent');
  assert.equal(seenRequests[1]?.start, 21);
  assert.equal(seenRequests[1]?.end, 40);
  assert.equal(priv.pendingCatchupPageByAccountFeed.size, 0);

  // Tick 3: back to normal page 1 (start: 1, end: 20)
  await coord.pollLiveIndiaMartForUser('usr-student-1', { background: true });
  assert.equal(seenRequests[2]?.start, 1);
  assert.equal(seenRequests[2]?.end, 20);

  const countRow = db.db
    .prepare('SELECT COUNT(*) AS cnt FROM leads WHERE user_id = ?')
    .get('usr-student-1') as { cnt: number };
  assert.equal(countRow.cnt, 31);
  coord.shutdown();
});

test('installer upload requires admin secret and serves /download page and binary with sha256', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createLeadBridgeServer } = await import('../src/app.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lb-installer-test-'));
  const prevSecret = process.env.LEADBRIDGE_ADMIN_SECRET;
  process.env.LEADBRIDGE_ADMIN_SECRET = 'unit-test-secret';
  const srv = createLeadBridgeServer({
    dataDir: tmpDir,
    dbPath: path.join(tmpDir, 'test.db'),
    autoPollIntervalMs: 0,
    enableXmpp: false,
  });

  await new Promise<void>((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = srv.server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const payload = Buffer.alloc(2048, 0x42);

    const noAuth = await fetch(`${base}/api/admin/installer?filename=LeadBridge_1.0.1.exe&version=1.0.1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: payload,
    });
    assert.equal(noAuth.status, 403);

    const badExt = await fetch(`${base}/api/admin/installer?filename=evil.bat&version=1.0.1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'x-admin-secret': 'unit-test-secret' },
      body: payload,
    });
    assert.equal(badExt.status, 400);

    const okUpload = await fetch(`${base}/api/admin/installer?filename=LeadBridge_1.0.1_x64-setup.exe&version=1.0.1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'x-admin-secret': 'unit-test-secret' },
      body: payload,
    });
    assert.equal(okUpload.status, 200);
    const upJson = (await okUpload.json()) as { ok: boolean; meta: { size: number; sha256: string } };
    assert.equal(upJson.ok, true);
    assert.equal(upJson.meta.size, 2048);

    const pageRes = await fetch(`${base}/download`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.ok(html.includes('LeadBridge_1.0.1_x64-setup.exe'));
    assert.ok(html.includes(upJson.meta.sha256));

    const binRes = await fetch(`${base}/download/latest`);
    assert.equal(binRes.status, 200);
    assert.equal(binRes.headers.get('x-installer-sha256'), upJson.meta.sha256);
    const gotBuf = Buffer.from(await binRes.arrayBuffer());
    assert.equal(gotBuf.length, 2048);
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevSecret === undefined) delete process.env.LEADBRIDGE_ADMIN_SECRET;
    else process.env.LEADBRIDGE_ADMIN_SECRET = prevSecret;
  }
});

test('isCloudArmor403 and isImIssJwtExpired classify Cloud Armor blocks accurately', () => {
  const armorHeaders = new Headers({ 'content-type': 'text/html; charset=UTF-8' });
  const armorBody =
    '<!doctype html><meta charset="utf-8"><meta name=viewport content="width=device-width, initial-scale=1"><title>403</title>403 Forbidden';
  assert.equal(isCloudArmor403(403, armorHeaders, armorBody), true);

  const apacheHeaders = new Headers({
    'content-type': 'text/html; charset=UTF-8',
    server: 'Apache',
  });
  assert.equal(isCloudArmor403(403, apacheHeaders, armorBody), false);
  assert.equal(isCloudArmor403(403, new Headers({ 'content-type': 'application/json' }), armorBody), false);
  assert.equal(isCloudArmor403(401, armorHeaders, armorBody), false);

  const mkJwt = (expSec: number) => {
    const h = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
    const p = Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url');
    return `t=${h}.${p}.sig`;
  };
  const nowSec = Math.floor(Date.now() / 1000);
  assert.equal(
    isImIssJwtExpired([
      { name: 'im_iss', value: mkJwt(nowSec + 3600), domain: '.indiamart.com', path: '/', http_only: true, secure: true },
    ]),
    false
  );
  assert.equal(
    isImIssJwtExpired([
      { name: 'im_iss', value: mkJwt(nowSec - 60), domain: '.indiamart.com', path: '/', http_only: true, secure: true },
    ]),
    true
  );

  // Chunked HTTP/1.1 response with multiple Set-Cookie headers
  const rawChunked = Buffer.from(
    [
      'HTTP/1.1 200 OK',
      'Content-Type: application/json',
      'Transfer-Encoding: chunked',
      'Set-Cookie: a=1; Path=/',
      'Set-Cookie: b=2; Path=/',
      '',
      'a',
      '{"ok":true',
      '1',
      '}',
      '0',
      '',
      '',
    ].join('\r\n'),
    'utf8'
  );
  const parsed = parseHttp1Response(rawChunked);
  assert.equal(parsed.status, 200);
  assert.equal(parsed.body.toString('utf8'), '{"ok":true}');
  const setCookies = (parsed.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  assert.equal(setCookies.length, 2);
});

test('POST /api/autopick/cookies defers verification on Cloud Armor 403 but rejects expired JWT and Apache 403', async () => {
  const prevVerify = process.env.VERIFY_INDIAMART_LIVE;
  process.env.VERIFY_INDIAMART_LIVE = '1';
  const srv = await startTestServer({ autoPollIntervalMs: 0, enableXmpp: false });

  try {
    srv.db.upsertFirebaseUser({
      uid: 'usr-ca403-1',
      email: 'ca403@test.local',
      name: 'CA User',
      subscription_status: 'active',
      plan: 'commercial',
      syncSubscription: true,
    });
    const token = srv.db.createSession('usr-ca403-1');
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const pastExp = Math.floor(Date.now() / 1000) - 60;
    const mkJwt = (exp: number) => {
      const h = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
      const p = Buffer.from(JSON.stringify({ exp })).toString('base64url');
      return `t=${h}.${p}.sig`;
    };

    const armorBody =
      '<!doctype html><meta charset="utf-8"><title>403</title>403 Forbidden';
    let fakeServerHeader: string | null = null;
    let fakeViaGateway = false;
    srv.coordinator.fetchIndiaMartForUser = async () => ({
      status: 403,
      ok: false,
      viaGateway: fakeViaGateway,
      headers: new Headers({
        'content-type': 'text/html; charset=UTF-8',
        ...(fakeServerHeader ? { server: fakeServerHeader } : {}),
      }),
      text: async () => armorBody,
      json: async () => {
        throw new Error('not json');
      },
    });

    // 1. Expired JWT + Cloud Armor 403 => rejected (400)
    const expRes = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        cookies: [
          { name: 'im_iss', value: mkJwt(pastExp) },
          { name: 'ImeshVisitor', value: 'glid=55443322|fn=Test' },
        ],
      }),
    });
    assert.equal(expRes.status, 400);

    // 2. Origin Apache 403 => rejected (400)
    fakeServerHeader = 'Apache';
    const apacheRes = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        cookies: [
          { name: 'im_iss', value: mkJwt(futureExp) },
          { name: 'ImeshVisitor', value: 'glid=55443322|fn=Test' },
        ],
      }),
    });
    assert.equal(apacheRes.status, 400);

    // 3. Gateway-tunneled 403 => rejected (400)
    fakeServerHeader = null;
    fakeViaGateway = true;
    const gwRes = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        cookies: [
          { name: 'im_iss', value: mkJwt(futureExp) },
          { name: 'ImeshVisitor', value: 'glid=55443322|fn=Test' },
        ],
      }),
    });
    assert.equal(gwRes.status, 400);

    // 4. Direct Cloud Armor 403 + valid unexpired JWT => accepted deferred to gateway (200)
    fakeViaGateway = false;
    const okRes = await fetch(`${srv.baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        cookies: [
          { name: 'im_iss', value: mkJwt(futureExp) },
          { name: 'ImeshVisitor', value: 'glid=55443322|fn=Test' },
        ],
      }),
    });
    assert.equal(okRes.status, 200);
    const json = (await okRes.json()) as {
      verified: boolean;
      verificationMode?: string;
      glid: string;
    };
    assert.equal(json.verified, true);
    assert.equal(json.verificationMode, 'deferred_to_gateway');
    assert.equal(json.glid, '55443322');
  } finally {
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(srv.tmpDir, { recursive: true, force: true });
    if (prevVerify === undefined) delete process.env.VERIFY_INDIAMART_LIVE;
    else process.env.VERIFY_INDIAMART_LIVE = prevVerify;
  }
});

test('resolveGatewayBaseUrl emits wss:// behind HTTPS reverse proxy and respects LEADBRIDGE_GATEWAY_URL', () => {
  const prevGw = process.env.LEADBRIDGE_GATEWAY_URL;
  const prevOrigin = process.env.LEADBRIDGE_API_ORIGIN;
  const prevTls = process.env.ENABLE_LOCAL_TLS;
  try {
    delete process.env.LEADBRIDGE_GATEWAY_URL;
    delete process.env.LEADBRIDGE_API_ORIGIN;
    delete process.env.ENABLE_LOCAL_TLS;

    const fakeReq = (headers: Record<string, string>, protocol = 'http') =>
      ({
        protocol,
        headers,
        get: (name: string) => headers[name.toLowerCase()],
      }) as never;

    assert.equal(
      resolveGatewayBaseUrl(fakeReq({ host: '127.0.0.1:4000' })),
      'ws://127.0.0.1:4000'
    );
    assert.equal(
      resolveGatewayBaseUrl(
        fakeReq({
          host: 'backend-relay-production.up.railway.app',
          'x-forwarded-proto': 'https',
        })
      ),
      'wss://backend-relay-production.up.railway.app'
    );
    process.env.LEADBRIDGE_API_ORIGIN = 'https://api.example.com';
    assert.equal(
      resolveGatewayBaseUrl(fakeReq({ host: 'api.example.com' })),
      'wss://api.example.com'
    );
    process.env.LEADBRIDGE_GATEWAY_URL = 'wss://gw.example.com/';
    assert.equal(
      resolveGatewayBaseUrl(fakeReq({ host: 'internal:4000' })),
      'wss://gw.example.com'
    );
  } finally {
    if (prevGw === undefined) delete process.env.LEADBRIDGE_GATEWAY_URL;
    else process.env.LEADBRIDGE_GATEWAY_URL = prevGw;
    if (prevOrigin === undefined) delete process.env.LEADBRIDGE_API_ORIGIN;
    else process.env.LEADBRIDGE_API_ORIGIN = prevOrigin;
    if (prevTls === undefined) delete process.env.ENABLE_LOCAL_TLS;
    else process.env.ENABLE_LOCAL_TLS = prevTls;
  }
});
