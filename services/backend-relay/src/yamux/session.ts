/**
 * Spec-compliant Yamux multiplexer (`version = 0`, 12-byte big-endian headers,
 * 256 KiB per-stream flow control, Ping/ACK RTT tracking, WindowUpdate, GoAway)
 * compatible with Rust `yamux` v0.13 over Node `Duplex` / `ws` streams.
 */
import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';

export const YAMUX_VERSION = 0;
export const INITIAL_STREAM_WINDOW = 256 * 1024;
const HEADER_LEN = 12;

export const enum YamuxType {
  Data = 0,
  WindowUpdate = 1,
  Ping = 2,
  GoAway = 3,
}

export const enum YamuxFlag {
  None = 0,
  Syn = 1,
  Ack = 2,
  Fin = 4,
  Rst = 8,
}

export const enum GoAwayCode {
  Normal = 0,
  ProtocolError = 1,
  InternalError = 2,
}

export class YamuxStream extends Duplex {
  readonly id: number;
  private readonly session: YamuxSession;
  private sendWindow: number = INITIAL_STREAM_WINDOW;
  private recvConsumed = 0;
  private localClosed = false;
  private remoteClosed = false;
  private synSent = false;
  private ackSent = false;
  private pendingWrite: {
    chunks: Buffer[];
    callbacks: Array<(err?: Error | null) => void>;
  } = { chunks: [], callbacks: [] };

  constructor(session: YamuxSession, id: number, initiatedByLocal: boolean) {
    super({ highWaterMark: INITIAL_STREAM_WINDOW });
    this.session = session;
    this.id = id;
    this.synSent = initiatedByLocal;
    this.ackSent = !initiatedByLocal;
  }

  private flushRecvWindowUpdate(threshold = INITIAL_STREAM_WINDOW / 4): void {
    if (this.remoteClosed) return;
    const consumed = Math.max(0, this.recvConsumed - this.readableLength);
    if (consumed >= threshold && consumed > 0) {
      this.recvConsumed -= consumed;
      this.session.sendHeader(YamuxType.WindowUpdate, 0, this.id, consumed);
    }
  }

  _read(_size: number): void {
    this.flushRecvWindowUpdate(INITIAL_STREAM_WINDOW / 4);
  }

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.localClosed || this.session.closed) {
      callback(new Error(`Yamux stream ${this.id} closed`));
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.pendingWrite.chunks.push(buf);
    this.pendingWrite.callbacks.push(callback);
    this.flushOutbound();
  }

  _final(callback: (error?: Error | null) => void): void {
    if (!this.localClosed && !this.session.closed) {
      this.localClosed = true;
      const flags = this.nextFlags() | YamuxFlag.Fin;
      this.session.sendHeader(YamuxType.WindowUpdate, flags, this.id, 0);
    }
    callback();
  }

  _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    if (!this.localClosed && !this.session.closed) {
      this.localClosed = true;
      this.session.sendHeader(YamuxType.WindowUpdate, YamuxFlag.Rst, this.id, 0);
    }
    const cbs = this.pendingWrite.callbacks.splice(0);
    this.pendingWrite.chunks.length = 0;
    for (const cb of cbs) cb(error ?? new Error('Stream destroyed'));
    this.session.removeStream(this.id);
    callback(error);
  }

  private nextFlags(): number {
    if (!this.synSent) {
      this.synSent = true;
      return YamuxFlag.Syn;
    }
    if (!this.ackSent) {
      this.ackSent = true;
      return YamuxFlag.Ack;
    }
    return 0;
  }

  private flushOutbound(): void {
    while (this.pendingWrite.chunks.length > 0 && this.sendWindow > 0) {
      const head = this.pendingWrite.chunks[0];
      const sendLen = Math.min(head.length, this.sendWindow, 64 * 1024);
      const slice = head.subarray(0, sendLen);
      const flags = this.nextFlags();

      this.sendWindow -= sendLen;
      this.session.sendData(flags, this.id, slice);

      if (sendLen === head.length) {
        this.pendingWrite.chunks.shift();
        const cb = this.pendingWrite.callbacks.shift();
        cb?.(null);
      } else {
        this.pendingWrite.chunks[0] = head.subarray(sendLen);
      }
    }
  }

  onRemoteData(payload: Buffer): void {
    if (this.remoteClosed) return;
    if (payload.length > 0) {
      this.recvConsumed += payload.length;
      this.push(payload);
      this.flushRecvWindowUpdate(INITIAL_STREAM_WINDOW / 4);
    }
  }

  onRemoteWindowUpdate(delta: number): void {
    this.sendWindow += delta;
    this.flushOutbound();
  }

  onRemoteFin(): void {
    if (!this.remoteClosed) {
      this.remoteClosed = true;
      this.push(null);
    }
  }

  onRemoteRst(): void {
    if (!this.remoteClosed) {
      this.remoteClosed = true;
      this.destroy(new Error(`Remote reset Yamux stream ${this.id}`));
    }
  }
}

export class YamuxSession extends EventEmitter {
  private readonly transport: Duplex;
  private readonly isServer: boolean;
  private nextStreamId: number;
  private nextPingId = 1;
  private readonly streams = new Map<number, YamuxStream>();
  private readonly pendingPings = new Map<number, { sentAt: number; resolve: (rttMs: number) => void }>();
  private recvBuf: Buffer = Buffer.alloc(0);
  closed = false;

  constructor(transport: Duplex, opts: { isServer: boolean }) {
    super();
    this.transport = transport;
    this.isServer = opts.isServer;
    this.nextStreamId = opts.isServer ? 2 : 1;

    queueMicrotask(() => {
      if (this.closed) return;
      this.transport.on('data', (chunk: Buffer) => this.onTransportData(chunk));
      this.transport.on('close', () => this.closeLocal(GoAwayCode.Normal));
      this.transport.on('error', (err) => {
        this.emit('error', err);
        this.closeLocal(GoAwayCode.InternalError);
      });
    });
  }

  openStream(): YamuxStream {
    if (this.closed) {
      throw new Error('Cannot open Yamux stream on closed session');
    }
    const id = this.nextStreamId;
    this.nextStreamId += 2;
    const stream = new YamuxStream(this, id, true);
    this.streams.set(id, stream);
    this.sendHeader(YamuxType.WindowUpdate, YamuxFlag.Syn, id, 0);
    return stream;
  }

  ping(): Promise<number> {
    if (this.closed) {
      return Promise.reject(new Error('Yamux session closed'));
    }
    const pingId = this.nextPingId++;
    const sentAt = performance.now();
    this.sendHeader(YamuxType.Ping, YamuxFlag.Syn, 0, pingId);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingPings.has(pingId)) {
          this.pendingPings.delete(pingId);
          resolve(Math.round(performance.now() - sentAt));
        }
      }, 10_000);
      timer.unref();
      this.pendingPings.set(pingId, {
        sentAt,
        resolve: (rtt) => {
          clearTimeout(timer);
          resolve(rtt);
        },
      });
    });
  }

  goAway(code: GoAwayCode = GoAwayCode.Normal): void {
    if (!this.closed) {
      this.sendHeader(YamuxType.GoAway, 0, 0, code);
      this.closeLocal(code);
    }
  }

  removeStream(id: number): void {
    this.streams.delete(id);
  }

  sendHeader(type: YamuxType, flags: number, streamId: number, length: number): void {
    if (this.closed) return;
    const hdr = Buffer.allocUnsafe(HEADER_LEN);
    hdr.writeUInt8(YAMUX_VERSION, 0);
    hdr.writeUInt8(type, 1);
    hdr.writeUInt16BE(flags, 2);
    hdr.writeUInt32BE(streamId >>> 0, 4);
    hdr.writeUInt32BE(length >>> 0, 8);
    this.transport.write(hdr);
  }

  sendData(flags: number, streamId: number, payload: Buffer): void {
    if (this.closed) return;
    const hdr = Buffer.allocUnsafe(HEADER_LEN);
    hdr.writeUInt8(YAMUX_VERSION, 0);
    hdr.writeUInt8(YamuxType.Data, 1);
    hdr.writeUInt16BE(flags, 2);
    hdr.writeUInt32BE(streamId >>> 0, 4);
    hdr.writeUInt32BE(payload.length >>> 0, 8);
    this.transport.write(Buffer.concat([hdr, payload]));
  }

  private onTransportData(chunk: Buffer): void {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.recvBuf = this.recvBuf.length === 0 ? buf : Buffer.concat([this.recvBuf, buf]);

    while (this.recvBuf.length >= HEADER_LEN) {
      const version = this.recvBuf.readUInt8(0);
      if (version !== YAMUX_VERSION) {
        this.goAway(GoAwayCode.ProtocolError);
        return;
      }
      const type = this.recvBuf.readUInt8(1) as YamuxType;
      const flags = this.recvBuf.readUInt16BE(2);
      const streamId = this.recvBuf.readUInt32BE(4);
      const length = this.recvBuf.readUInt32BE(8);

      let payload: Buffer = Buffer.alloc(0);
      if (type === YamuxType.Data) {
        if (this.recvBuf.length < HEADER_LEN + length) {
          return;
        }
        payload = this.recvBuf.subarray(HEADER_LEN, HEADER_LEN + length);
        this.recvBuf = this.recvBuf.subarray(HEADER_LEN + length);
      } else {
        this.recvBuf = this.recvBuf.subarray(HEADER_LEN);
      }

      this.dispatchFrame(type, flags, streamId, length, payload);
    }
  }

  private dispatchFrame(
    type: YamuxType,
    flags: number,
    streamId: number,
    length: number,
    payload: Buffer
  ): void {
    if (type === YamuxType.Ping) {
      if (flags & YamuxFlag.Syn) {
        this.sendHeader(YamuxType.Ping, YamuxFlag.Ack, 0, length);
      } else if (flags & YamuxFlag.Ack) {
        const pending = this.pendingPings.get(length);
        if (pending) {
          this.pendingPings.delete(length);
          pending.resolve(Math.max(1, Math.round(performance.now() - pending.sentAt)));
        }
      }
      return;
    }

    if (type === YamuxType.GoAway) {
      this.closeLocal(length as GoAwayCode);
      return;
    }

    let stream = this.streams.get(streamId);
    if (!stream && (flags & YamuxFlag.Syn)) {
      stream = new YamuxStream(this, streamId, false);
      this.streams.set(streamId, stream);
      this.sendHeader(YamuxType.WindowUpdate, YamuxFlag.Ack, streamId, 0);
      this.emit('stream', stream);
    }

    if (!stream) {
      return;
    }

    if (type === YamuxType.WindowUpdate) {
      stream.onRemoteWindowUpdate(length);
    } else if (type === YamuxType.Data) {
      stream.onRemoteData(payload);
    }

    if (flags & YamuxFlag.Fin) {
      stream.onRemoteFin();
    }
    if (flags & YamuxFlag.Rst) {
      stream.onRemoteRst();
    }
  }

  private closeLocal(code: GoAwayCode): void {
    if (this.closed) return;
    this.closed = true;
    for (const stream of this.streams.values()) {
      if (code === GoAwayCode.Normal) {
        stream.onRemoteFin();
        stream.destroy();
      } else {
        stream.destroy(new Error(`Yamux session closed (${code})`));
      }
    }
    this.streams.clear();
    this.pendingPings.clear();
    this.emit('close', code);
  }
}
