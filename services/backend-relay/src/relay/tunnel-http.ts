/**
 * Lightweight HTTPS-over-Yamux helper so backend-relay can route `seller.indiamart.com`
 * HTTP requests through a connected client's own residential IP via `OpenFrame::Connect`.
 *
 * Uses raw HTTP/1.1 framing directly over `tls.connect({ socket: yamuxStream })` because
 * Node's `http.request` can raise spurious `ECONNRESET` when handed a `tls.TLSSocket`
 * wrapping a non-net.Socket JS `Duplex`.
 */
import tls from 'node:tls';
import zlib from 'node:zlib';
import type { YamuxStream } from '../yamux/session.js';

export interface MinimalHttpResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  viaGateway: boolean;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

export interface MinimalFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: RequestRedirect;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export function isCloudArmor403(
  status: number,
  headers: Headers,
  bodyPreview: string
): boolean {
  if (status !== 403) return false;
  // Real origin rejections include `server: Apache` (or JSON payloads);
  // Google Cloud Armor blocks return minimal HTML without a `server` header.
  if (headers.get('server')) return false;
  const ct = headers.get('content-type') ?? '';
  if (!/text\/html/i.test(ct)) return false;
  return /403\s*forbidden|<title>\s*403\s*<\/title>/i.test(bodyPreview);
}

export function normalizeFetchResponse(
  resp: Response,
  viaGateway: boolean
): MinimalHttpResponse {
  return {
    status: resp.status,
    ok: resp.ok,
    headers: resp.headers,
    viaGateway,
    text: () => resp.text(),
    json: <T = unknown>() => resp.json() as Promise<T>,
  };
}

function decompressBuffer(buf: Buffer, contentEncoding: string): Buffer {
  const enc = contentEncoding.trim().toLowerCase();
  if (!enc || enc === 'identity') return buf;
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
  if (enc === 'deflate') return zlib.inflateSync(buf);
  if (enc === 'br') return zlib.brotliDecompressSync(buf);
  return buf;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function decodeChunkedBody(raw: Buffer): Buffer {
  const out: Buffer[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const lineEnd = raw.indexOf('\r\n', offset);
    if (lineEnd < 0) break;
    const sizeLine = raw.subarray(offset, lineEnd).toString('ascii').trim();
    const semi = sizeLine.indexOf(';');
    const sizeHex = (semi >= 0 ? sizeLine.slice(0, semi) : sizeLine).trim();
    const chunkLen = Number.parseInt(sizeHex, 16);
    if (!Number.isFinite(chunkLen) || chunkLen < 0) break;
    offset = lineEnd + 2;
    if (chunkLen === 0) break;
    if (offset + chunkLen > raw.length) {
      out.push(raw.subarray(offset));
      break;
    }
    out.push(raw.subarray(offset, offset + chunkLen));
    offset += chunkLen;
    if (raw[offset] === 0x0d && raw[offset + 1] === 0x0a) {
      offset += 2;
    }
  }
  return Buffer.concat(out);
}

function isChunkedComplete(bodyBuf: Buffer): boolean {
  let offset = 0;
  while (offset < bodyBuf.length) {
    const lineEnd = bodyBuf.indexOf('\r\n', offset);
    if (lineEnd < 0) return false;
    const sizeLine = bodyBuf.subarray(offset, lineEnd).toString('ascii').trim();
    const semi = sizeLine.indexOf(';');
    const sizeHex = (semi >= 0 ? sizeLine.slice(0, semi) : sizeLine).trim();
    const chunkLen = Number.parseInt(sizeHex, 16);
    if (!Number.isFinite(chunkLen) || chunkLen < 0) return true;
    offset = lineEnd + 2;
    if (chunkLen === 0) {
      // Wait for trailing CRLF (or end of trailers)
      const tailEnd = bodyBuf.indexOf('\r\n', offset);
      return tailEnd >= 0;
    }
    if (offset + chunkLen + 2 > bodyBuf.length) return false;
    offset += chunkLen + 2;
  }
  return false;
}

export function parseHttp1Response(raw: Buffer): {
  status: number;
  headers: Headers;
  body: Buffer;
} {
  const headerEnd = raw.indexOf('\r\n\r\n');
  if (headerEnd < 0) {
    throw new Error('Incomplete HTTP/1.1 response (missing header terminator)');
  }
  const headText = raw.subarray(0, headerEnd).toString('latin1');
  const lines = headText.split('\r\n');
  const statusLine = lines[0] ?? '';
  const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
  if (!match) {
    throw new Error(`Invalid HTTP/1.1 status line: ${statusLine.slice(0, 80)}`);
  }
  const status = Number.parseInt(match[1], 10);
  const headers = new Headers();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!name) continue;
    headers.append(name, value);
  }

  let bodyBuf: Buffer = raw.subarray(headerEnd + 4);
  const te = (headers.get('transfer-encoding') ?? '').toLowerCase();
  if (te.includes('chunked')) {
    bodyBuf = decodeChunkedBody(bodyBuf);
  } else {
    const clHdr = headers.get('content-length');
    if (clHdr) {
      const cl = Number.parseInt(clHdr.trim(), 10);
      if (Number.isFinite(cl) && cl >= 0 && bodyBuf.length > cl) {
        bodyBuf = bodyBuf.subarray(0, cl);
      }
    }
  }

  const enc = headers.get('content-encoding') ?? '';
  try {
    bodyBuf = decompressBuffer(bodyBuf, enc);
  } catch {
    // Keep raw bytes if server sent malformed encoding header
  }

  return { status, headers, body: bodyBuf };
}

function serializeHttp1Request(
  url: URL,
  method: string,
  headers: Record<string, string> | undefined,
  bodyBuf: Buffer | null
): Buffer {
  const outHeaders: Array<[string, string]> = [
    ['Host', sanitizeHeaderValue(url.host)],
    ['Connection', 'close'],
    ['Accept-Encoding', 'identity'],
  ];
  let hasContentLength = false;
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      const name = sanitizeHeaderValue(k);
      const lc = name.toLowerCase();
      if (!name || lc === 'host' || lc === 'connection' || lc === 'accept-encoding') continue;
      if (lc === 'content-length') hasContentLength = true;
      outHeaders.push([name, sanitizeHeaderValue(v)]);
    }
  }
  if (bodyBuf && !hasContentLength) {
    outHeaders.push(['Content-Length', String(bodyBuf.byteLength)]);
  }
  const head = [
    `${method} ${url.pathname}${url.search} HTTP/1.1`,
    ...outHeaders.map(([k, v]) => `${k}: ${v}`),
    '',
    '',
  ].join('\r\n');
  const headBuf = Buffer.from(head, 'latin1');
  return bodyBuf && bodyBuf.byteLength > 0 ? Buffer.concat([headBuf, bodyBuf]) : headBuf;
}

/**
 * Performs one HTTP/1.1 request over TLS on top of an already-opened Yamux TCP stream
 * (`OpenFrame::Connect` to `host:443`).
 */
export async function tunnelHttpsRequest(
  openStream: (host: string, port: number) => Promise<YamuxStream>,
  urlStr: string,
  init: MinimalFetchInit = {}
): Promise<MinimalHttpResponse> {
  const url = new URL(urlStr);
  if (url.protocol !== 'https:') {
    throw new Error(`tunnelHttpsRequest only supports https URLs (got ${url.protocol})`);
  }
  const port = url.port ? Number(url.port) : 443;
  const timeoutMs = init.timeoutMs ?? 12_000;
  const method = (init.method ?? 'GET').toUpperCase();
  const bodyBuf = init.body !== undefined ? Buffer.from(init.body, 'utf8') : null;

  if (init.signal?.aborted) {
    throw init.signal.reason instanceof Error
      ? init.signal.reason
      : new Error('Request aborted');
  }

  const yamuxStream = await openStream(url.hostname, port);
  let tlsSocket: tls.TLSSocket | null = null;
  let cleaned = false;

  const cleanup = (err?: Error) => {
    if (cleaned) return;
    cleaned = true;
    if (tlsSocket && !tlsSocket.destroyed) {
      tlsSocket.destroy(err);
    }
    if (!yamuxStream.destroyed) {
      yamuxStream.destroy(err);
    }
  };

  try {
    const reqBytes = serializeHttp1Request(url, method, init.headers, bodyBuf);

    const rawBytes = await new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const chunks: Buffer[] = [];
      let totalLen = 0;
      let expectedBodyLen: number | null = null;
      let isChunked = false;
      let headerEndIdx = -1;

      const finishOk = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        init.signal?.removeEventListener('abort', onAbort);
        const buf = Buffer.concat(chunks, totalLen);
        cleanup();
        resolve(buf);
      };

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        init.signal?.removeEventListener('abort', onAbort);
        cleanup(err);
        reject(err);
      };

      const sock = tls.connect({
        socket: yamuxStream as unknown as import('node:net').Socket,
        servername: url.hostname,
        ALPNProtocols: ['http/1.1'],
        rejectUnauthorized: true,
      });
      tlsSocket = sock;

      const timer = setTimeout(() => {
        finishErr(new Error(`Tunnel HTTPS timeout to ${url.hostname}${url.pathname}`));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        finishErr(
          init.signal?.reason instanceof Error
            ? init.signal.reason
            : new Error('Tunnel request aborted')
        );
      };
      init.signal?.addEventListener('abort', onAbort, { once: true });

      sock.once('secureConnect', () => {
        if (settled) return;
        sock.write(reqBytes, (err) => {
          if (err) finishErr(err);
        });
      });

      sock.on('data', (chunk: Buffer) => {
        if (settled) return;
        chunks.push(chunk);
        totalLen += chunk.length;
        const combined = Buffer.concat(chunks, totalLen);
        if (headerEndIdx < 0) {
          headerEndIdx = combined.indexOf('\r\n\r\n');
          if (headerEndIdx >= 0) {
            const headText = combined.subarray(0, headerEndIdx).toString('latin1');
            if (/^HTTP\/\d\.\d\s+(?:204|304)\b/i.test(headText) || method === 'HEAD') {
              finishOk();
              return;
            }
            const teMatch = headText.match(/^transfer-encoding\s*:\s*(.+)$/im);
            if (teMatch && teMatch[1].toLowerCase().includes('chunked')) {
              isChunked = true;
            } else {
              const clMatch = headText.match(/^content-length\s*:\s*(\d+)\s*$/im);
              if (clMatch) {
                expectedBodyLen = Number.parseInt(clMatch[1], 10);
              }
            }
          }
        }
        if (headerEndIdx >= 0) {
          const bodySlice = combined.subarray(headerEndIdx + 4);
          if (expectedBodyLen !== null && bodySlice.length >= expectedBodyLen) {
            finishOk();
          } else if (isChunked && isChunkedComplete(bodySlice)) {
            finishOk();
          }
        }
      });

      sock.once('end', () => {
        if (settled) return;
        if (totalLen === 0) {
          finishErr(new Error(`Empty HTTP response from ${url.hostname} over gateway tunnel`));
        } else {
          finishOk();
        }
      });

      sock.once('error', (err) => {
        finishErr(err instanceof Error ? err : new Error(String(err)));
      });
    });

    const parsed = parseHttp1Response(rawBytes);
    const cachedText = parsed.body.toString('utf8');
    return {
      status: parsed.status,
      ok: parsed.status >= 200 && parsed.status < 300,
      headers: parsed.headers,
      viaGateway: true,
      text: async () => cachedText,
      json: async <T = unknown>() => JSON.parse(cachedText) as T,
    };
  } catch (err) {
    cleanup(err instanceof Error ? err : new Error(String(err)));
    throw err;
  }
}
