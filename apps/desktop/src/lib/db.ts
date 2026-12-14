/**
 * Dexie IndexedDB local store (`LeadBridgeDB.leads`) with monotonic cursor tracking
 * and idempotent upserts across live polling, Socket.IO pushes, and history backfill.
 */
import Dexie, { type Table } from 'dexie';

export interface LeadItem {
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

export interface SyncMeta {
  key: string;
  cursorA: number;
  cursorB: number;
  updatedAt: string;
}

export interface TelemetryLog {
  id?: number;
  ts: string;
  source: 'socket' | 'pipe' | 'yamux';
  message: string;
}

export class LeadBridgeDB extends Dexie {
  leads!: Table<LeadItem, string>;
  syncMeta!: Table<SyncMeta, string>;
  telemetryLogs!: Table<TelemetryLog, number>;

  constructor(name = 'LeadBridgeDB') {
    super(name);
    this.version(1).stores({
      leads: 'id, [account_id+ofr_id], status, cursor_a, cursor_b, created_at',
      syncMeta: 'key',
      telemetryLogs: '++id, ts, source',
    });
  }
}

export const appDb = new LeadBridgeDB();

export async function getStoredCursors(
  db: LeadBridgeDB,
  accountScope = 'default'
): Promise<{ cursorA: number; cursorB: number }> {
  const row = await db.syncMeta.get(`cursors:${accountScope}`);
  return {
    cursorA: row?.cursorA ?? 0,
    cursorB: row?.cursorB ?? 0,
  };
}

/**
 * Deduplicates leads by `id` (`${account_id}:${ofr_id}`) and monotonically advances
 * `(cursorA, cursorB)` inside a single IndexedDB readwrite transaction.
 */
export async function upsertLeadsWithCursors(
  db: LeadBridgeDB,
  accountScope: string,
  incoming: LeadItem[],
  reportedCursorA?: number,
  reportedCursorB?: number,
  opts?: { advanceCursors?: boolean }
): Promise<{ cursorA: number; cursorB: number; upserted: number }> {
  return db.transaction('rw', db.leads, db.syncMeta, async () => {
    const dedupMap = new Map<string, LeadItem>();
    for (const item of incoming) {
      const prev = dedupMap.get(item.id);
      if (!prev || item.cursor_a >= prev.cursor_a) {
        dedupMap.set(item.id, item);
      }
    }
    const batch = Array.from(dedupMap.values());
    if (batch.length > 0) {
      await db.leads.bulkPut(batch);
    }

    const existingMeta = await db.syncMeta.get(`cursors:${accountScope}`);
    if (opts?.advanceCursors === false) {
      return {
        cursorA: existingMeta?.cursorA ?? 0,
        cursorB: existingMeta?.cursorB ?? 0,
        upserted: batch.length,
      };
    }

    let nextA = Math.max(existingMeta?.cursorA ?? 0, reportedCursorA ?? 0);
    let nextB = Math.max(existingMeta?.cursorB ?? 0, reportedCursorB ?? 0);

    for (const item of batch) {
      if (item.cursor_a > nextA) nextA = item.cursor_a;
      if (item.cursor_b > nextB) nextB = item.cursor_b;
    }

    await db.syncMeta.put({
      key: `cursors:${accountScope}`,
      cursorA: nextA,
      cursorB: nextB,
      updatedAt: new Date().toISOString(),
    });

    return { cursorA: nextA, cursorB: nextB, upserted: batch.length };
  });
}
