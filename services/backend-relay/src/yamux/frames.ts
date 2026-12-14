/**
 * 4-byte big-endian length-prefixed JSON framing compatible with `crates/tunnel-proto`.
 */
import type { Duplex } from 'node:stream';

export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export interface OpenFrameConnect {
  type: 'connect';
  host: string;
  port: number;
}

export interface OpenFrameVpn {
  type: 'vpn';
  host: string;
  port: number;
}

export interface OpenFrameProc {
  type: 'proc';
  acct: string;
  epoch: number;
}

export interface OpenFrameUpdate {
  type: 'update';
  reason: string;
}

export interface OpenFrameReauth {
  type: 'reauth';
  acct: string;
  reason: string;
}

export type OpenFrame =
  | OpenFrameConnect
  | OpenFrameVpn
  | OpenFrameProc
  | OpenFrameUpdate
  | OpenFrameReauth;

export interface OpenAck {
  ok: boolean;
  error?: string;
}

export interface PortalCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  http_only: boolean;
  secure: boolean;
}

export interface FilterSettings {
  min_buyer_age_months: number | null;
  keywords: string[];
  quantity_keywords: string[];
  countries: string[];
  countries_rules: Array<{ country: string; allow: boolean; max_lead_age_minutes?: number | null }>;
  keyword_rules: Array<{ keyword: string; required_mcat_ids: string[]; min_quantity?: number | null }>;
  negative_keywords: string[];
  matching_type: 'any' | 'all' | 'exact';
  mobile_required: boolean;
  phone_filter?: 'any' | 'available' | 'verified';
  recent_feed_mode?: 'all' | 'recommended';
  email_required: boolean;
  whatsapp_required: boolean;
  max_lead_age_minutes: number | null;
  payment_methods: string[];
  catalog_view: boolean;
  skip_already_seen: boolean;
  skip_foreign: boolean;
  skip_domestic: boolean;
  allow_non_lapsable: boolean;
  weekly_balance_lapsable: boolean;
  rejected_leads_capture: boolean;
  live_buy_enabled: boolean;
}

export interface IndiaMartLead {
  ETO_OFR_ID: string;
  ETO_OFR_TITLE: string;
  ETO_OFR_DESC: string;
  ETO_OFR_GLCAT_MCAT_NAME: string;
  FK_GLCAT_MCAT_ID: string;
  ETO_OFR_ADDITIONAL_DETAILS: unknown;
  ETO_OFR_BUYER_IS_MOB_VERF: unknown;
  ETO_OFR_EMAIL_VERIFIED: unknown;
  BY_LEAD_TYPE: string;
  is_whatsapp_active: unknown;
  GLUSR_COUNTRY: string;
  BLDATETIME: string;
  BUYER_AGE_MONTHS?: number | null;
  PAYMENT_METHOD?: string | null;
  IS_CATALOG_VIEW?: boolean | null;
  ORDER_VALUE_FLAG?: string | null;
  IS_BULK_ORDER?: string | null;
  GRID_PARAMETERS?: string | null;
  GRID_LEAD_POS?: string | null;
  PREF?: string | null;
}

export type ToDevice =
  | { type: 'assign'; acct: string; epoch: number }
  | { type: 'settings'; acct: string; epoch: number; rules: FilterSettings }
  | { type: 'cookies'; acct: string; epoch: number; cookies: PortalCookie[] }
  | { type: 'counts'; acct: string; epoch: number; clicks_done: number; click_limit: number }
  | {
      type: 'buy';
      acct: string;
      epoch: number;
      lead: IndiaMartLead;
      kw?: string | null;
      kwid?: string | null;
      country?: string | null;
      dry_run: boolean;
    }
  | { type: 'ack'; id: string }
  | { type: 'release'; acct: string; epoch: number; reason: string };

export type FromDevice =
  | { type: 'hello'; ver: string; pv: number }
  | { type: 'tick'; proc: boolean; net: boolean; queue_depth: number; uptime_s: number }
  | { type: 'acct'; acct: string; epoch: number; active: boolean }
  | {
      type: 'ev';
      s: string;
      d: string;
      acct: string;
      epoch: number;
      ofr_id: string;
      outcome: string;
      reason?: string;
      proc_ms: number;
      net_ms: number;
      buyer?: Record<string, string | undefined>;
    }
  | { type: 'ack'; id: string }
  | { type: 'replay'; acct: string; epoch: number; from_seq: number }
  | { type: 'released'; acct: string; epoch: number };

export function encodeFrame(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (body.length > MAX_FRAME_BYTES) {
    throw new Error(`Frame size ${body.length} exceeds ${MAX_FRAME_BYTES}`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function writeFrame(stream: Duplex, payload: unknown): Promise<void> {
  const buf = encodeFrame(payload);
  return new Promise((resolve, reject) => {
    stream.write(buf, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export class FrameReader {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: unknown[] = [];

    while (this.buffer.length >= 4) {
      const len = this.buffer.readUInt32BE(0);
      if (len > MAX_FRAME_BYTES) {
        throw new Error(`Incoming frame size ${len} exceeds ${MAX_FRAME_BYTES}`);
      }
      if (this.buffer.length < 4 + len) {
        break;
      }
      const jsonSlice = this.buffer.subarray(4, 4 + len).toString('utf8');
      this.buffer = this.buffer.subarray(4 + len);
      frames.push(JSON.parse(jsonSlice));
    }

    return frames;
  }

  drainRemainder(): Buffer {
    const rem = this.buffer;
    this.buffer = Buffer.alloc(0);
    return rem;
  }
}

export function readSingleFrame<T>(stream: Duplex): Promise<T> {
  return new Promise((resolve, reject) => {
    const reader = new FrameReader();

    const cleanup = () => {
      stream.off('data', onData);
      stream.off('error', onError);
      stream.off('end', onEnd);
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onEnd = () => {
      cleanup();
      reject(new Error('Unexpected EOF reading frame'));
    };

    const onData = (chunk: Buffer) => {
      try {
        const frames = reader.push(chunk);
        if (frames.length > 0) {
          cleanup();
          const rem = reader.drainRemainder();
          if (rem.length > 0) {
            stream.unshift(rem);
          }
          resolve(frames[0] as T);
        }
      } catch (err) {
        cleanup();
        reject(err);
      }
    };

    stream.on('data', onData);
    stream.on('error', onError);
    stream.on('end', onEnd);
  });
}
