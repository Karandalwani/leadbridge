/**
 * Real-time IndiaMART XMPP WebSocket push listener (`wss://imchat.indiamart.com/ws`)
 * mirroring `seller_XMPP` BuyLead stanza auth and `ETO_OFR_*` payload parsing.
 */
import { WebSocket } from 'ws';
import type { IndiaMartLead, PortalCookie } from '../yamux/frames.js';

export const INDIAMART_XMPP_WS_URL = 'wss://imchat.indiamart.com/ws';

export function extractImIssCookieValue(cookies: PortalCookie[]): string | null {
  const c = cookies.find((item) => item.name.trim() === 'im_iss');
  return c?.value ? c.value.trim() : null;
}

/**
 * Builds the XMPP SASL PLAIN base64 token (`<glid>@chat.indiamart.com\0<glid>\0<jwt>`),
 * stripping the `t=` / `t%3D` prefix from the `im_iss` cookie value.
 */
export function buildXmppPlainAuth(glid: string, imIssValue: string): string {
  let decoded = imIssValue.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // keep raw if partially encoded
  }
  const secret = decoded.replace(/^t=/i, '').trim();
  const payload = `${glid}@chat.indiamart.com\u0000${glid}\u0000${secret}`;
  return Buffer.from(payload, 'utf8').toString('base64');
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function collectLeadsFromParsed(parsed: unknown, out: Map<string, IndiaMartLead>): void {
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (
      (typeof obj.ETO_OFR_ID === 'string' || typeof obj.ETO_OFR_ID === 'number') &&
      String(obj.ETO_OFR_ID).trim() !== ''
    ) {
      const ofrId = String(obj.ETO_OFR_ID);
      if (!out.has(ofrId)) {
        const addDetails = Array.isArray(obj.ETO_OFR_ADDITIONAL_DETAILS)
          ? (obj.ETO_OFR_ADDITIONAL_DETAILS[0] as Record<string, unknown> | undefined)
          : (obj.ETO_OFR_ADDITIONAL_DETAILS as Record<string, unknown> | undefined);
        out.set(ofrId, {
          ...obj,
          ETO_OFR_ID: ofrId,
          ETO_OFR_TITLE: String(obj.ETO_OFR_TITLE ?? obj.ETO_OFR_PROD_NAME ?? 'IndiaMART BuyLead'),
          ETO_OFR_DESC: String(obj.ETO_OFR_DESC ?? ''),
          ETO_OFR_GLCAT_MCAT_NAME: String(
            obj.ETO_OFR_GLCAT_MCAT_NAME ?? obj.PRIME_MCAT_NAME ?? obj.PARENT_MCAT_NAME ?? ''
          ),
          FK_GLCAT_MCAT_ID: String(obj.FK_GLCAT_MCAT_ID ?? ''),
          ETO_OFR_ADDITIONAL_DETAILS:
            obj.ETO_OFR_ADDITIONAL_DETAILS ?? obj.ETO_OFR_ADDITIONAL_DETAILS_OBJ ?? null,
          ETO_OFR_BUYER_IS_MOB_VERF: obj.ETO_OFR_BUYER_IS_MOB_VERF ?? 0,
          ETO_OFR_EMAIL_VERIFIED: obj.ETO_OFR_EMAIL_VERIFIED ?? 0,
          BY_LEAD_TYPE: String(obj.BY_LEAD_TYPE ?? 'B'),
          is_whatsapp_active:
            obj.is_whatsapp_active ??
            addDetails?.is_whatsapp_active ??
            addDetails?.IS_WHATSAPP_ACTIVE ??
            0,
          GLUSR_COUNTRY: String(obj.GLUSR_COUNTRY ?? obj.GLUSR_COUNTRY_NAME ?? 'India'),
          BLDATETIME: String(obj.BLDATETIME ?? obj.ETO_OFR_DATE ?? new Date().toISOString()),
        });
      }
      return;
    }
    for (const v of Object.values(obj)) {
      walk(v);
    }
  };
  walk(parsed);
}

/**
 * Parses an incoming IndiaMART XMPP `<message>` stanza (`realtime_bl` / `realtime_bl_new`)
 * into normalized `IndiaMartLead[]`, mirroring `seller_XMPP-v-123.js`.
 */
function parseMessageBodyChunk(
  bodyRaw: string,
  resource: string,
  leads: Map<string, IndiaMartLead>
): void {
  let raw = bodyRaw.trim();
  if (raw.startsWith('<![CDATA[') && raw.endsWith(']]>')) {
    raw = raw.slice(9, -3).trim();
  } else if (/&(quot|apos|#39|lt|gt|amp);/i.test(raw)) {
    raw = decodeXmlEntities(raw).trim();
  }

  if (raw.endsWith(';')) {
    raw = raw.slice(0, -1).trim();
  }
  if (raw.startsWith('"') && raw.endsWith('"')) {
    if (raw.startsWith('"{') || raw.startsWith('"[')) {
      raw = raw.slice(1, -1);
    } else {
      try {
        const unwrapped = JSON.parse(raw);
        if (typeof unwrapped === 'string') {
          raw = unwrapped;
        } else if (unwrapped && typeof unwrapped === 'object') {
          collectLeadsFromParsed(unwrapped, leads);
          return;
        }
      } catch {
        raw = raw.slice(1, -1);
      }
    }
  }

  // Sanitize unescaped control chars (`\n`, `\r`, `\t`, etc.) inside JSON strings from Openfire
  raw = raw.replace(/\r?\n/g, '\\n').replace(/\t/g, '\\t');
  raw = raw.replace(/"LOGO_TYPE"\s*:\s*"(\{.*?\})"/gs, (_full, inner: string) => {
    try {
      const cleaned = inner.replace(/\\"/g, '"');
      const parsed = JSON.parse(cleaned);
      return `"LOGO_TYPE": ${JSON.stringify(parsed)}`;
    } catch {
      return '"LOGO_TYPE": null';
    }
  });

  if (!raw.includes('ETO_OFR_ID') && resource !== 'realtime_bl' && resource !== 'realtime_bl_new') {
    return;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    collectLeadsFromParsed(parsed, leads);
  } catch (err) {
    // Fallback: try escaping stray ASCII control chars and parsing again
    try {
      const sanitized = raw.replace(/[\u0000-\u001f]/g, ' ');
      const parsed = JSON.parse(sanitized) as unknown;
      collectLeadsFromParsed(parsed, leads);
    } catch {
      console.warn('[im-xmpp] failed parsing message body', {
        resource,
        len: raw.length,
        hasOfrId: raw.includes('ETO_OFR_ID'),
        error: err instanceof Error ? err.message : String(err),
        head: raw.slice(0, 160),
      });
      throw err;
    }
  }
}

export function buildXmppPostBindStanzas(): string[] {
  return [
    '<iq id="_session_auth_2" type="set" xmlns="jabber:client"><session xmlns="urn:xmpp:session"/></iq>',
    '<presence xmlns="jabber:client"><status>Online</status><priority>127</priority></presence>',
    '<iq id="_carbons_enable" type="set" xmlns="jabber:client"><enable xmlns="urn:xmpp:carbons:2"/></iq>',
    '<iq id="_roster_get" type="get" xmlns="jabber:client"><query xmlns="jabber:iq:roster"/></iq>',
  ];
}

/**
 * Replies to Openfire server `<iq type="get">` pings and version probes so
 * long-lived WebSocket XMPP sessions stay marked responsive.
 */
export function buildXmppIqResponse(stanza: string): string | null {
  if (!stanza.startsWith('<iq') || !/\btype=["']get["']/i.test(stanza)) {
    return null;
  }
  const idMatch = stanza.match(/\bid=["']([^"']+)["']/i);
  if (!idMatch?.[1]) return null;
  const fromMatch = stanza.match(/\bfrom=["']([^"']+)["']/i);
  const toAttr = fromMatch?.[1] ? ` to="${fromMatch[1]}"` : '';
  if (stanza.includes('urn:xmpp:ping')) {
    return `<iq id="${idMatch[1]}"${toAttr} type="result" xmlns="jabber:client"/>`;
  }
  if (stanza.includes('jabber:iq:version')) {
    return `<iq id="${idMatch[1]}"${toAttr} type="result" xmlns="jabber:client"><query xmlns="jabber:iq:version"><name>IndiaMART Seller Web</name><version>1.0</version></query></iq>`;
  }
  return null;
}

export function parseBuyLeadStanza(
  xmlStr: string,
  onParseError?: (info: { resource: string; error: string; head: string }) => void
): IndiaMartLead[] {
  if (!xmlStr.includes('<message') || !xmlStr.includes('<body')) {
    return [];
  }

  const leads = new Map<string, IndiaMartLead>();
  // Match innermost `<message>` blocks first so XEP-0280 Message Carbons
  // `<received><forwarded><message from=".../realtime_bl">` preserves the inner sender resource.
  const messageBlocks = Array.from(
    xmlStr.matchAll(/<message\b[^>]*>(?:(?!<message\b)[\s\S])*?<\/message>/gi)
  );
  const chunks = messageBlocks.length > 0 ? messageBlocks.map((m) => m[0]) : [xmlStr];

  for (const chunk of chunks) {
    const fromMatch = chunk.match(/\bfrom=["']([^"']+)["']/i);
    const resource = fromMatch?.[1]?.split('/')[1] ?? '';
    for (const bodyMatch of chunk.matchAll(/<body[^>]*>([\s\S]*?)<\/body>/gi)) {
      if (!bodyMatch[1]) continue;
      try {
        parseMessageBodyChunk(bodyMatch[1], resource, leads);
      } catch (err) {
        onParseError?.({
          resource,
          error: err instanceof Error ? err.message : String(err),
          head: bodyMatch[1].slice(0, 160),
        });
      }
    }
  }

  return Array.from(leads.values());
}

export interface XmppClientOptions {
  glid: string;
  imIssValue: string;
  wsUrl?: string;
  onConnected?: () => void;
  onLeads: (leads: IndiaMartLead[]) => void;
  onError?: (reason: string) => void;
}

/**
 * Persistent WebSocket XMPP client per active IndiaMART seller GLID.
 */
export class IndiaMartXmppClient {
  private readonly glid: string;
  private imIssValue: string;
  private readonly wsUrl: string;
  private readonly onConnected?: () => void;
  private readonly onLeads: (leads: IndiaMartLead[]) => void;
  private readonly onError?: (reason: string) => void;

  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private online = false;
  private backoffMs = 1_500;
  private connectedAt: string | null = null;
  private lastRxAt: string | null = null;
  private lastMessageAt: string | null = null;
  private rxFrames = 0;
  private rxMessages = 0;
  private rxOfrMessages = 0;
  private parsedLeads = 0;
  private parseErrors = 0;
  private reconnects = 0;
  private lastError: string | null = null;
  private lastParseError: { resource: string; error: string; head: string; ts: string } | null = null;
  private recentFrames: Array<{
    ts: string;
    tag: string;
    len: number;
    hasOfrId: boolean;
    preview: string;
  }> = [];
  private recentMessages: Array<{
    ts: string;
    resource: string;
    hasBody: boolean;
    hasOfrId: boolean;
    len: number;
    leadCount: number;
    countries: string[];
  }> = [];

  constructor(opts: XmppClientOptions) {
    this.glid = opts.glid;
    this.imIssValue = opts.imIssValue;
    this.wsUrl = opts.wsUrl ?? INDIAMART_XMPP_WS_URL;
    this.onConnected = opts.onConnected;
    this.onLeads = opts.onLeads;
    this.onError = opts.onError;
  }

  isOnline(): boolean {
    return this.online;
  }

  getStats() {
    return {
      online: this.online,
      connectedAt: this.connectedAt,
      lastRxAt: this.lastRxAt,
      lastMessageAt: this.lastMessageAt,
      rxFrames: this.rxFrames,
      rxMessages: this.rxMessages,
      rxOfrMessages: this.rxOfrMessages,
      parsedLeads: this.parsedLeads,
      parseErrors: this.parseErrors,
      reconnects: this.reconnects,
      lastError: this.lastError,
      lastParseError: this.lastParseError,
      recentFrames: this.recentFrames.slice(-20),
      recentMessages: this.recentMessages.slice(-15),
    };
  }

  getGlid(): string {
    return this.glid;
  }

  hasSameCredentials(glid: string, imIssValue: string): boolean {
    return this.glid === glid && this.imIssValue === imIssValue;
  }

  start(): void {
    if (this.stopped) return;
    this.connectOnce();
  }

  stop(): void {
    this.stopped = true;
    this.online = false;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
  }

  private connectOnce(): void {
    if (this.stopped) return;
    let stage: 'init' | 'auth' | 'bind_open' | 'bind' | 'ready' = 'init';
    let awaitingPong = false;

    const ws = new WebSocket(this.wsUrl, 'xmpp', {
      perMessageDeflate: false,
      headers: {
        Origin: 'https://seller.indiamart.com',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    });
    this.ws = ws;

    ws.on('pong', () => {
      awaitingPong = false;
    });

    ws.on('open', () => {
      if (this.stopped) return;
      (ws as unknown as { _socket?: { setNoDelay?: (v: boolean) => void } })._socket?.setNoDelay?.(
        true
      );
      awaitingPong = false;
      ws.send(
        '<open to="chat.indiamart.com" version="1.0" xmlns="urn:ietf:params:xml:ns:xmpp-framing"/>'
      );
    });

    ws.on('message', (data) => {
      if (this.stopped) return;
      awaitingPong = false;
      const stanza = data.toString('utf8');

      if (stage === 'init' && stanza.includes('stream:features')) {
        stage = 'auth';
        const sasl = buildXmppPlainAuth(this.glid, this.imIssValue);
        ws.send(`<auth mechanism="PLAIN" xmlns="urn:ietf:params:xml:ns:xmpp-sasl">${sasl}</auth>`);
        return;
      }

      if (stage === 'auth') {
        if (stanza.startsWith('<success')) {
          stage = 'bind_open';
          ws.send(
            '<open to="chat.indiamart.com" version="1.0" xmlns="urn:ietf:params:xml:ns:xmpp-framing"/>'
          );
        } else if (stanza.startsWith('<failure')) {
          this.onError?.('IndiaMART XMPP authentication failed — re-sync IndiaMART cookies if needed');
          ws.close();
        }
        return;
      }

      if (stage === 'bind_open' && stanza.includes('stream:features')) {
        stage = 'bind';
        ws.send(
          `<iq id="_bind_auth_2" type="set" xmlns="jabber:client"><bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"><resource>SELLERMY-${Date.now()}</resource></bind></iq>`
        );
        return;
      }

      if (stage === 'bind' && stanza.includes('<iq')) {
        stage = 'ready';
        this.online = true;
        this.connectedAt = new Date().toISOString();
        this.backoffMs = 1_500;
        for (const initStanza of buildXmppPostBindStanzas()) {
          ws.send(initStanza);
        }
        if (this.pingTimer) clearInterval(this.pingTimer);
        awaitingPong = false;
        this.pingTimer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (awaitingPong) {
            this.onError?.('XMPP heartbeat timeout — terminating dead socket');
            ws.terminate();
            return;
          }
          awaitingPong = true;
          try {
            ws.ping();
          } catch {
            // Ignore frame ping errors if transport does not support control frames
          }
          ws.send(
            '<iq to="chat.indiamart.com" type="get" xmlns="jabber:client"><ping xmlns="urn:xmpp:ping"/></iq>'
          );
        }, 45_000);
        this.pingTimer.unref();
        this.onConnected?.();
        return;
      }

      if (stage === 'ready') {
        this.rxFrames += 1;
        this.lastRxAt = new Date().toISOString();
        const tagMatch = stanza.match(/^<\s*([a-zA-Z0-9:_-]+)/);
        const scrubbed = stanza
          .replace(/(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g, '[JWT]')
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) =>
            m.endsWith('@chat.indiamart.com') ? m : '[EMAIL]'
          )
          .replace(/\b\+?\d[\d\s-]{7,}\d\b/g, '[PHONE]')
          .slice(0, 180);
        this.recentFrames.push({
          ts: this.lastRxAt,
          tag: tagMatch?.[1] ?? 'unknown',
          len: stanza.length,
          hasOfrId: stanza.includes('ETO_OFR_ID'),
          preview: scrubbed,
        });
        if (this.recentFrames.length > 30) {
          this.recentFrames = this.recentFrames.slice(-30);
        }
        const iqReply = buildXmppIqResponse(stanza);
        if (iqReply) {
          ws.send(iqReply);
          return;
        }
        if (stanza.startsWith('<presence') && stanza.includes('subscribe') && !stanza.includes('subscribed')) {
          const fromMatch = stanza.match(/\bfrom=["']([^@"']+)@/i);
          if (fromMatch?.[1]) {
            ws.send(
              `<presence to="${fromMatch[1]}@chat.indiamart.com" xmlns="jabber:client" type="subscribed"/>`
            );
            ws.send(
              `<presence to="${fromMatch[1]}@chat.indiamart.com" xmlns="jabber:client" type="subscribe"/>`
            );
          }
          return;
        }

        if (stanza.includes('<message')) {
          this.rxMessages += 1;
          this.lastMessageAt = new Date().toISOString();
          const hasOfrId = stanza.includes('ETO_OFR_ID');
          if (hasOfrId) this.rxOfrMessages += 1;
          const fromMatch = stanza.match(/\bfrom=["']([^"']+)["']/gi);
          const lastFrom = fromMatch?.[fromMatch.length - 1] ?? '';
          const resMatch = lastFrom.match(/\/([^"']+)/);
          const resource = resMatch?.[1] ?? '';
          const leads = parseBuyLeadStanza(stanza, (info) => {
            this.parseErrors += 1;
            this.lastParseError = { ...info, ts: new Date().toISOString() };
          });
          this.parsedLeads += leads.length;
          this.recentMessages.push({
            ts: this.lastMessageAt,
            resource,
            hasBody: stanza.includes('<body'),
            hasOfrId,
            len: stanza.length,
            leadCount: leads.length,
            countries: leads.map((l) => String(l.GLUSR_COUNTRY ?? '')).slice(0, 5),
          });
          if (this.recentMessages.length > 30) {
            this.recentMessages = this.recentMessages.slice(-30);
          }
          if (leads.length > 0) {
            this.onLeads(leads);
          }
          return;
        }

        const leads = parseBuyLeadStanza(stanza);
        if (leads.length > 0) {
          this.parsedLeads += leads.length;
          this.onLeads(leads);
        }
      }
    });

    ws.on('error', (err) => {
      this.lastError = err.message;
      this.onError?.(err.message);
    });

    ws.on('close', () => {
      this.online = false;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.ws === ws) {
        this.ws = null;
      }
      if (this.stopped) return;
      this.reconnects += 1;
      const delay = this.backoffMs;
      this.backoffMs = Math.min(30_000, this.backoffMs * 2);
      this.reconnectTimer = setTimeout(() => this.connectOnce(), delay);
      this.reconnectTimer.unref();
    });
  }
}
