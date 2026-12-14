/**
 * Socket.IO server authenticated with short-lived one-time tickets from
 * `POST /api/auth/socket-ticket`.
 */
import type { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import type { LocalDatabase } from '../db.js';

export interface LiveSocketHub {
  io: SocketIOServer;
  emitToUser(userId: string, event: string, payload: unknown): void;
  disconnectUserSockets(userId: string, payload: { code: string; message: string }): void;
}

export function attachSocketServer(server: HttpServer, db: LocalDatabase): LiveSocketHub {
  const io = new SocketIOServer(server, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
    transports: ['websocket', 'polling'],
  });

  io.use((socket, next) => {
    const auth = (socket.handshake.auth ?? {}) as {
      type?: string;
      accountId?: string;
      ticket?: string;
    };

    if (!auth.ticket) {
      next(new Error('missing socket ticket'));
      return;
    }

    const verified = db.consumeSocketTicket(auth.ticket);
    if (!verified) {
      next(new Error('invalid or expired socket ticket'));
      return;
    }

    socket.data.userId = verified.userId;
    socket.data.accountId = auth.accountId ?? verified.accountId;
    next();
  });

  io.on('connection', (socket) => {
    const userId = String(socket.data.userId);
    socket.join(`user:${userId}`);
    if (socket.data.accountId) {
      socket.join(`acct:${String(socket.data.accountId)}`);
    }

    socket.emit('autopick-telemetry', {
      running: true,
      syncing: false,
      pickupCount: 0,
      cycles: 0,
      log: 'Socket.IO telemetry stream authenticated',
      ts: new Date().toISOString(),
    });
  });

  return {
    io,
    emitToUser(userId: string, event: string, payload: unknown) {
      io.to(`user:${userId}`).emit(event, payload);
    },
    disconnectUserSockets(userId: string, payload: { code: string; message: string }) {
      const room = `user:${userId}`;
      io.to(room).emit('account-deactivated', {
        ...payload,
        ts: new Date().toISOString(),
      });
      const timer = setTimeout(() => {
        io.in(room).disconnectSockets(true);
      }, 150);
      timer.unref?.();
    },
  };
}
