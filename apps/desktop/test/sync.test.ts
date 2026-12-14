import 'fake-indexeddb/auto';
import * as XLSX from 'xlsx';
import { describe, expect, it, vi } from 'vitest';
import { extractKeywordsFromWorkbookBuffer } from '../src/lib/excelKeywords';
import {
  apiRequest,
  ApiError,
  configureApiCallbacks,
  encodeUtf8Base64,
  setTestInvoke,
} from '../src/lib/api';
import {
  getStoredCursors,
  LeadBridgeDB,
  upsertLeadsWithCursors,
  type LeadItem,
} from '../src/lib/db';

function makeLead(ofrId: string, cursorA: number, cursorB: number, status = 'incoming'): LeadItem {
  return {
    id: `im-5566:${ofrId}`,
    user_id: 'usr-student-1',
    account_id: 'im-5566',
    ofr_id: ofrId,
    title: `Hydraulic Pump ${ofrId}`,
    description: 'Need 10 industrial pumps',
    mcat_name: 'Pumps',
    mcat_id: '104',
    country: 'India',
    buyer_name: null,
    buyer_mobile: null,
    buyer_email: null,
    mob_verified: 1,
    email_verified: 1,
    whatsapp_active: 1,
    lead_type: 'B',
    status,
    rejection_reason: null,
    matched_keyword: 'hydraulic',
    raw_json: '{}',
    cursor_a: cursorA,
    cursor_b: cursorB,
    lead_time: new Date().toISOString(),
    created_at: new Date().toISOString(),
  };
}

describe('LeadBridgeDB cursor sync & deduplication', () => {
  it('deduplicates repeated leads and advances cursors monotonically', async () => {
    const db = new LeadBridgeDB(`TestLeadBridge-${Date.now()}`);
    await upsertLeadsWithCursors(db, 'im-5566', [
      makeLead('OFR-1', 1, 1000, 'incoming'),
      makeLead('OFR-2', 2, 1050, 'incoming'),
    ]);

    // Overlapping poll + Socket.IO status update for OFR-2 should update in place, not duplicate
    await upsertLeadsWithCursors(
      db,
      'im-5566',
      [
        makeLead('OFR-2', 3, 1100, 'dry_run'),
        makeLead('OFR-1', 1, 900, 'incoming'),
      ],
      2,
      900
    );

    const all = await db.leads.toArray();
    expect(all).toHaveLength(2);
    const updated2 = await db.leads.get('im-5566:OFR-2');
    expect(updated2?.status).toBe('dry_run');

    const cursors = await getStoredCursors(db, 'im-5566');
    expect(cursors.cursorA).toBe(3);
    expect(cursors.cursorB).toBe(1100);
    db.close();
  });

  it('keeps sync cursors unadvanced when advanceCursors is false', async () => {
    const db = new LeadBridgeDB(`TestLeadBridge-no-advance-${Date.now()}`);
    await upsertLeadsWithCursors(
      db,
      'im-5566',
      [makeLead('OFR-PUSH-99', 50, 9999, 'incoming')],
      undefined,
      undefined,
      { advanceCursors: false }
    );

    const saved = await db.leads.get('im-5566:OFR-PUSH-99');
    expect(saved?.ofr_id).toBe('OFR-PUSH-99');

    const cursors = await getStoredCursors(db, 'im-5566');
    expect(cursors.cursorA).toBe(0);
    expect(cursors.cursorB).toBe(0);
    db.close();
  });
});

describe('apiRequest native_request bridge', () => {
  it('routes through Tauri native_request and handles 401/403 cleanly', async () => {
    const onUnauthorized = vi.fn();
    const onSubscriptionInactive = vi.fn();
    configureApiCallbacks({ onUnauthorized, onSubscriptionInactive });

    setTestInvoke(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      expect(cmd).toBe('native_request');
      const req = (args as { req: { path: string } }).req;
      if (req.path === '/api/autopick/counters') {
        return {
          status: 200,
          headers: {},
          body_b64: encodeUtf8Base64(JSON.stringify({ balance: 18 })),
        } as unknown as T;
      }
      if (req.path === '/api/autopick/live-leads') {
        return {
          status: 403,
          headers: {},
          body_b64: encodeUtf8Base64(
            JSON.stringify({ code: 'SUBSCRIPTION_INACTIVE', error: 'Plan inactive' })
          ),
        } as unknown as T;
      }
      return {
        status: 401,
        headers: {},
        body_b64: encodeUtf8Base64(JSON.stringify({ error: 'Expired' })),
      } as unknown as T;
    });

    const ok = await apiRequest<{ balance: number }>('/api/autopick/counters');
    expect(ok.balance).toBe(18);

    await expect(apiRequest('/api/autopick/live-leads')).rejects.toBeInstanceOf(ApiError);
    expect(onSubscriptionInactive).toHaveBeenCalledWith('Plan inactive');

    await expect(apiRequest('/api/auth/me')).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    setTestInvoke(null);
  });
});

function buildWorkbookBuffer(sheets: Array<{ name: string; rows: unknown[][] }>): Uint8Array {
  const wb = XLSX.utils.book_new();
  for (const s of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(s.rows);
    XLSX.utils.book_append_sheet(wb, ws, s.name);
  }
  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer | Uint8Array;
  return new Uint8Array(out);
}

describe('extractKeywordsFromWorkbookBuffer', () => {
  it('extracts unique keywords from a column whose heading is keyword', () => {
    const buf = buildWorkbookBuffer([
      {
        name: 'Sheet1',
        rows: [
          ['Category', '  Keyword  ', 'Notes'],
          ['Pharma', 'Tadalafil Tablets', 'Priority'],
          ['Pharma', 'tadalafil tablets', 'Duplicate case'],
          ['Pharma', '  Ivermectin 12mg  ', ''],
          ['Pharma', '', 'Blank cell'],
          ['Surgical', 'Hydraulic Valve\nBall Valve', 'Multi-line'],
        ],
      },
    ]);

    const res = extractKeywordsFromWorkbookBuffer(buf);
    expect(res.sheetName).toBe('Sheet1');
    expect(res.headerName).toBe('Keyword');
    expect(res.keywords).toEqual([
      'Tadalafil Tablets',
      'Ivermectin 12mg',
      'Hydraulic Valve',
      'Ball Valve',
    ]);
  });

  it('finds keyword column across later header rows or second sheet and rejects missing heading', () => {
    const buf = buildWorkbookBuffer([
      {
        name: 'Summary',
        rows: [['Export Report'], ['Total', 10]],
      },
      {
        name: 'Catalog',
        rows: [
          ['Catalog Keywords List'],
          ['SKU', 'KEYWORD'],
          ['101', 'Minoxidil 5%'],
          ['102', 'Finasteride Tablet'],
        ],
      },
    ]);

    const res = extractKeywordsFromWorkbookBuffer(buf);
    expect(res.sheetName).toBe('Catalog');
    expect(res.headerName).toBe('KEYWORD');
    expect(res.keywords).toEqual(['Minoxidil 5%', 'Finasteride Tablet']);

    const badBuf = buildWorkbookBuffer([
      {
        name: 'Sheet1',
        rows: [
          ['Product', 'Country'],
          ['Pump', 'India'],
        ],
      },
    ]);
    expect(() => extractKeywordsFromWorkbookBuffer(badBuf)).toThrow(
      /Could not find a column with heading "keyword"/
    );
  });
});

describe('Commercial auth and updater IPC helpers', () => {
  it('routes Firebase signup, subscription refresh, and gateway stop commands through Tauri invoke', async () => {
    const { apiRequest, setTestInvoke, tauriCommands } = await import('../src/lib/api');
    const calls: Array<{ cmd: string; args: unknown }> = [];
    const mockInvoke = (async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === 'native_request') {
        return {
          status: 200,
          ok: true,
          headers: {},
          body: JSON.stringify({
            ok: true,
            user: {
              id: 'fb-uid-123',
              firebase_uid: 'fb-uid-123',
              email: 'buyer@example.com',
              subscription_status: 'inactive',
              plan: 'free',
            },
          }),
        };
      }
      return { stopped: true };
    }) as Parameters<typeof setTestInvoke>[0];
    setTestInvoke(mockInvoke);

    try {
      await apiRequest('/api/auth/firebase/signup', {
        method: 'POST',
        body: { name: 'Buyer', email: 'buyer@example.com', password: 'secret-password-123' },
      });
      await apiRequest('/api/auth/refresh-subscription', { method: 'POST' });
      await tauriCommands.gatewayStopForUpdate();

      expect(calls.map((c) => c.cmd)).toEqual([
        'native_request',
        'native_request',
        'gateway_stop_for_update',
      ]);
      expect(JSON.stringify(calls[0]?.args)).toContain('/api/auth/firebase/signup');
      expect(JSON.stringify(calls[1]?.args)).toContain('/api/auth/refresh-subscription');
    } finally {
      setTestInvoke(null);
    }
  });

  it('triggers onUnauthorized with USER_UNACTIVATED when server deactivates user session', async () => {
    const { apiRequest, configureApiCallbacks, encodeUtf8Base64, setTestInvoke } = await import(
      '../src/lib/api'
    );
    const seen: Array<{ code?: string; msg?: string }> = [];
    configureApiCallbacks({
      onUnauthorized: (code, msg) => seen.push({ code, msg }),
      onSubscriptionInactive: () => {},
    });
    const mockInvoke = (async () => ({
      status: 401,
      headers: {},
      body_b64: encodeUtf8Base64(
        JSON.stringify({
          code: 'USER_UNACTIVATED',
          error: 'User is unactivated. Your account has been deactivated by admin.',
        })
      ),
    })) as Parameters<typeof setTestInvoke>[0];
    setTestInvoke(mockInvoke);

    try {
      await expect(apiRequest('/api/auth/me')).rejects.toThrow(/User is unactivated/i);
      expect(seen).toEqual([
        {
          code: 'USER_UNACTIVATED',
          msg: 'User is unactivated. Your account has been deactivated by admin.',
        },
      ]);
    } finally {
      setTestInvoke(null);
    }
  });
});
