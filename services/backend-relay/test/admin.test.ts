import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { io as ioClient } from 'socket.io-client';
import * as XLSX from 'xlsx';
import { createLeadBridgeServer } from '../src/app.js';

function seedBoughtLead(
  db: ReturnType<typeof createLeadBridgeServer>['db'],
  userId: string,
  accountId: string,
  ofrId: string,
  daysAgo: number
) {
  const ts = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const { cursorA, cursorB } = db.nextLeadCursors();
  db.db
    .prepare(
      `INSERT INTO leads (
         id, user_id, account_id, ofr_id, title, description, mcat_name, mcat_id,
         country, mob_verified, email_verified, whatsapp_active, lead_type, status,
         raw_json, cursor_a, cursor_b, lead_time, created_at
       ) VALUES (?, ?, ?, ?, ?, '', 'Machinery', '100', 'India', 1, 0, 0, 'B', 'bought', '{}', ?, ?, ?, ?)`
    )
    .run(`${accountId}:${ofrId}`, userId, accountId, ofrId, `Lead ${ofrId}`, cursorA, cursorB, ts, ts);
}

test('admin dashboard API: 1m/3m/6m/1y plans, 1d/7d/1m stats, client keyword add/remove, quota cap, and instant deactivation sign-out', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadbridge-admin-'));
  process.env.LEADBRIDGE_ADMIN_SECRET = 'admin-dashboard-secret-999';
  process.env.COMMERCIAL_MODE = '1';

  const srv = createLeadBridgeServer({
    dataDir: tmpDir,
    autoPollIntervalMs: 0,
    enableXmpp: false,
    safeDryRun: true,
  });

  await new Promise<void>((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const addr = srv.server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Admin HTML page is served at /admin
    const htmlRes = await fetch(`${baseUrl}/admin`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /LeadBridge Commercial Admin/);

    // 2. Admin login validates LEADBRIDGE_ADMIN_SECRET and returns cookie/token
    const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'wrong-secret' }),
    });
    assert.equal(badLogin.status, 403);

    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'admin-dashboard-secret-999' }),
    });
    assert.equal(loginRes.status, 200);
    const { adminToken } = (await loginRes.json()) as { adminToken: string };
    assert.ok(adminToken);
    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    };

    // 3. Seeded plans cover 1m, 3m, 6m, 1y + admin can create/update plans
    const plansRes = await fetch(`${baseUrl}/api/admin/plans`, { headers: adminHeaders });
    assert.equal(plansRes.status, 200);
    const plansJson = (await plansRes.json()) as {
      plans: Array<{ id: string; duration: string; max_leads_subscription: number }>;
    };
    const durations = new Set(plansJson.plans.map((p) => p.duration));
    assert.ok(durations.has('1m'));
    assert.ok(durations.has('3m'));
    assert.ok(durations.has('6m'));
    assert.ok(durations.has('1y'));

    const customPlanRes = await fetch(`${baseUrl}/api/admin/plans`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Custom 3M Tight Quota',
        duration: '3m',
        max_leads_subscription: 2,
        default_daily_limit: 2,
      }),
    });
    assert.equal(customPlanRes.status, 201);
    const { plan: customPlan } = (await customPlanRes.json()) as { plan: { id: string } };

    // 4. Create unactivated user directly in SQLite & verify login blocked until activated
    const user = srv.db.upsertFirebaseUser({
      uid: 'usr-admin-test-1',
      email: 'client1@example.com',
      name: 'Client One',
      subscription_status: 'inactive',
      plan: 'pending',
    });

    // Activate user with 3m plan + max 2 leads in subscription
    const actRes = await fetch(`${baseUrl}/api/admin/users/${user.id}/subscription`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        status: 'active',
        planId: customPlan.id,
        duration: '3m',
        subscription_lead_limit: 2,
        daily_lead_limit: 2,
        resetPeriodStart: true,
      }),
    });
    assert.equal(actRes.status, 200);
    const actJson = (await actRes.json()) as {
      subscription_duration: string;
      subscription_expires_at: string;
      subscription_lead_limit: number;
    };
    assert.equal(actJson.subscription_duration, '3m');
    assert.equal(actJson.subscription_lead_limit, 2);
    assert.ok(Date.parse(actJson.subscription_expires_at) > Date.now() + 60 * 86_400_000);

    // User creates session + connects IndiaMART account & Socket.IO stream
    const sessionToken = srv.db.createSession(user.id);
    const userHeaders = {
      'Content-Type': 'application/json',
      'x-session-token': sessionToken,
    };

    const cookieRes = await fetch(`${baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({ cookieHeader: 'im_iss=tok123; userDet=glid=55667788' }),
    });
    assert.equal(cookieRes.status, 200);
    const acct = srv.db.getActiveAccount(user.id)!;

    // A second commercial user linking the same IndiaMART GLID succeeds with user-scoped account ID
    const user2 = srv.db.upsertFirebaseUser({
      uid: 'usr-admin-test-2',
      email: 'client2@example.com',
      name: 'Client Two',
      subscription_status: 'active',
      plan: 'Monthly Starter (1 Month)',
    });
    const sessionToken2 = srv.db.createSession(user2.id);
    const cookieRes2 = await fetch(`${baseUrl}/api/autopick/cookies`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-session-token': sessionToken2,
      },
      body: JSON.stringify({ cookieHeader: 'im_iss=tok456; userDet=glid=55667788' }),
    });
    assert.equal(cookieRes2.status, 200);
    const acct2 = srv.db.getActiveAccount(user2.id)!;
    assert.notEqual(acct2.id, acct.id);

    // Seed bought leads at 0.5d, 4d, 20d, and 45d ago (period started "now", so also test 1d/7d/1m stats!)
    seedBoughtLead(srv.db, user.id, acct.id, 'OFR-12H', 0.2);
    seedBoughtLead(srv.db, user.id, acct.id, 'OFR-4D', 4);
    seedBoughtLead(srv.db, user.id, acct.id, 'OFR-20D', 20);
    seedBoughtLead(srv.db, user.id, acct.id, 'OFR-45D', 45);

    const overviewRes = await fetch(`${baseUrl}/api/admin/overview`, { headers: adminHeaders });
    const overview = (await overviewRes.json()) as { leads1d: number; leads7d: number; leads1m: number };
    assert.equal(overview.leads1d, 1);
    assert.equal(overview.leads7d, 2);
    assert.equal(overview.leads1m, 3);

    const userLeadsRes = await fetch(`${baseUrl}/api/admin/users/${user.id}/leads?window=1m`, {
      headers: adminHeaders,
    });
    const userLeadsJson = (await userLeadsRes.json()) as {
      stats: { leads1d: number; leads7d: number; leads1m: number };
      leads: unknown[];
    };
    assert.equal(userLeadsJson.stats.leads1d, 1);
    assert.equal(userLeadsJson.stats.leads7d, 2);
    assert.equal(userLeadsJson.stats.leads1m, 3);
    assert.equal(userLeadsJson.leads.length, 3);

    // 5. Connect Socket.IO client & test Admin Add/Remove Client Keywords live + filter lock
    const ticketRes = await fetch(`${baseUrl}/api/auth/socket-ticket`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({ accountId: acct.id }),
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const clientSocket = ioClient(baseUrl, {
      transports: ['websocket'],
      auth: { type: 'user-monitor', accountId: acct.id, ticket },
    });
    await new Promise<void>((resolve, reject) => {
      clientSocket.on('connect', () => resolve());
      clientSocket.on('connect_error', reject);
    });

    const settingsUpdatedPromise = new Promise<{ settings: { keywords: string[] }; action?: string }>((resolve) => {
      clientSocket.once('settings-updated', resolve);
    });

    const addKwRes = await fetch(`${baseUrl}/api/admin/users/${user.id}/keywords`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ list: 'keywords', add: ['solar inverter', 'industrial chiller'] }),
    });
    assert.equal(addKwRes.status, 200);
    const settingsEvent = await settingsUpdatedPromise;
    assert.ok(settingsEvent.settings.keywords.includes('solar inverter'));
    assert.ok(settingsEvent.settings.keywords.includes('industrial chiller'));

    const delKwRes = await fetch(`${baseUrl}/api/admin/users/${user.id}/keywords`, {
      method: 'DELETE',
      headers: adminHeaders,
      body: JSON.stringify({ list: 'keywords', remove: ['solar inverter'] }),
    });
    assert.equal(delKwRes.status, 200);
    const delKwJson = (await delKwRes.json()) as { settings: { keywords: string[] } };
    assert.equal(delKwJson.settings.keywords.includes('solar inverter'), false);
    assert.ok(delKwJson.settings.keywords.includes('industrial chiller'));

    // Admin uploads Excel (.xlsx) workbook with "Keyword" column -> extracts & syncs client keywords
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ['Category', 'Keyword'],
      ['Machinery', 'cnc lathe machine'],
      ['Pumps', 'submersible pump'],
      ['Duplicate', 'industrial chiller'],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'LeadKeywords');
    const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;

    const excelSettingsEvent = new Promise<{ settings: { keywords: string[] } }>((resolve) => {
      clientSocket.once('settings-updated', resolve);
    });
    const excelRes = await fetch(`${baseUrl}/api/admin/users/${user.id}/keywords/excel`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        list: 'keywords',
        fileName: 'buyer-keywords.xlsx',
        fileBase64: xlsxBuf.toString('base64'),
      }),
    });
    assert.equal(excelRes.status, 200);
    const excelJson = (await excelRes.json()) as {
      addedCount: number;
      skippedCount: number;
      headerName: string;
      sheetName: string;
      settings: { keywords: string[] };
    };
    assert.equal(excelJson.headerName, 'Keyword');
    assert.equal(excelJson.sheetName, 'LeadKeywords');
    assert.equal(excelJson.addedCount, 2);
    assert.equal(excelJson.skippedCount, 1);
    assert.ok(excelJson.settings.keywords.includes('cnc lathe machine'));
    assert.ok(excelJson.settings.keywords.includes('submersible pump'));
    const emittedExcelSettings = await excelSettingsEvent;
    assert.ok(emittedExcelSettings.settings.keywords.includes('cnc lathe machine'));

    // Workbook missing "keyword" column rejects cleanly with HTTP 400
    const badWb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(badWb, XLSX.utils.aoa_to_sheet([['Product', 'City'], ['Valve', 'Pune']]), 'Bad');
    const badBuf = XLSX.write(badWb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const badExcelRes = await fetch(`${baseUrl}/api/admin/users/${user.id}/keywords/excel`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        list: 'keywords',
        fileName: 'bad.xlsx',
        fileBase64: badBuf.toString('base64'),
      }),
    });
    assert.equal(badExcelRes.status, 400);
    assert.match(((await badExcelRes.json()) as { error: string }).error, /Could not find a column with heading "keyword"/);

    // Admin locks filters -> client settings edit blocked with 403 FILTERS_LOCKED
    const lockRes = await fetch(`${baseUrl}/api/admin/users/${user.id}/lead-controls`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        filters_locked: true,
        subscription_lead_limit: 1,
        daily_lead_limit: 1,
      }),
    });
    assert.equal(lockRes.status, 200);

    // Update subscription_started_at cleanly behind 1 lead to verify quota enforcement at 1/1
    srv.db.db
      .prepare('UPDATE users SET subscription_started_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 2 * 86_400_000).toISOString(), user.id);

    const lockedPut = await fetch(`${baseUrl}/api/autopick/settings`, {
      method: 'PUT',
      headers: userHeaders,
      body: JSON.stringify({ keywords: ['hack-attempt'] }),
    });
    assert.equal(lockedPut.status, 403);
    assert.equal(((await lockedPut.json()) as { code: string }).code, 'FILTERS_LOCKED');

    // Subscription quota check blocks dispatchLeadForUser cleanly when quota reached
    const dispatchBlocked = await srv.coordinator.dispatchLeadForUser(user.id, {
      ETO_OFR_ID: 'CAP-TEST-99',
      ETO_OFR_TITLE: 'Industrial Chiller Unit',
      ETO_OFR_DESC: 'Test',
      ETO_OFR_GLCAT_MCAT_NAME: 'Chillers',
      FK_GLCAT_MCAT_ID: '12',
      GLUSR_COUNTRY: 'India',
      ETO_OFR_BUYER_IS_MOB_VERF: '1',
      ETO_OFR_EMAIL_VERIFIED: '1',
      BLDATETIME: new Date().toISOString(),
      BY_LEAD_TYPE: '1',
    });
    assert.equal(dispatchBlocked.pushedToGateway, false);
    assert.match(dispatchBlocked.blockedReason || '', /limit reached/i);

    // 6. Admin Deactivates user -> instant Socket.IO "account-deactivated" + session revoked (401 USER_UNACTIVATED)
    const deactivatedEventPromise = new Promise<{ code: string; message: string }>((resolve) => {
      clientSocket.once('account-deactivated', resolve);
    });

    const deactRes = await fetch(`${baseUrl}/api/admin/users/${user.id}/subscription`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ status: 'inactive' }),
    });
    assert.equal(deactRes.status, 200);

    const deactEvent = await deactivatedEventPromise;
    assert.equal(deactEvent.code, 'USER_UNACTIVATED');
    assert.match(deactEvent.message, /User is unactivated/i);

    // Subsequent API call with previously valid session fails with 401
    const afterMe = await fetch(`${baseUrl}/api/auth/me`, { headers: userHeaders });
    assert.equal(afterMe.status, 401);

    clientSocket.close();
  } finally {
    delete process.env.LEADBRIDGE_ADMIN_SECRET;
    delete process.env.COMMERCIAL_MODE;
    srv.coordinator.shutdown();
    srv.sockets.io.close();
    srv.server.closeAllConnections?.();
    srv.server.close();
    srv.db.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
