/**
 * Composable Express + HTTP/HTTPS + Socket.IO + Yamux WebSocket server factory.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { LocalDatabase } from './db.js';
import { FirebaseService } from './firebase.js';
import { ImCoordinator, type LiveHtmlFetcher } from './relay/im-coordinator.js';
import { attachSocketServer } from './relay/socket.js';
import { createAdminRouter } from './routes/admin.js';
import { createAuthRouter } from './routes/auth.js';
import { createAutopickRouter } from './routes/autopick.js';
import { createGatewayRouter } from './routes/gateway.js';
import { createDownloadRouter, createUpdatesRouter } from './routes/updates.js';

export interface BackendServerOptions {
  dataDir?: string;
  dbPath?: string;
  enableLocalTls?: boolean;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  safeDryRun?: boolean;
  pingIntervalMs?: number;
  autoPollIntervalMs?: number;
  enableXmpp?: boolean;
  liveHtmlFetcher?: LiveHtmlFetcher;
  firebase?: FirebaseService;
}

export function createLeadBridgeServer(opts: BackendServerOptions = {}) {
  const dataDir = opts.dataDir ?? path.resolve(process.cwd(), '.data');
  const db = new LocalDatabase(dataDir, opts.dbPath);
  const firebase = opts.firebase ?? new FirebaseService();

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));

  const enableTls = opts.enableLocalTls ?? process.env.ENABLE_LOCAL_TLS === '1';
  const server: http.Server = enableTls
    ? (https.createServer(
        {
          cert: fs.readFileSync(
            opts.tlsCertPath ??
              process.env.LEADBRIDGE_TLS_CERT ??
              path.resolve(dataDir, 'tls', 'server.cert.pem')
          ),
          key: fs.readFileSync(
            opts.tlsKeyPath ??
              process.env.LEADBRIDGE_TLS_KEY ??
              path.resolve(dataDir, 'tls', 'server.key.pem')
          ),
        },
        app
      ) as unknown as http.Server)
    : http.createServer(app);

  const sockets = attachSocketServer(server, db);
  const coordinator = new ImCoordinator(db, sockets, {
    safeDryRun: opts.safeDryRun,
    pingIntervalMs: opts.pingIntervalMs,
    autoPollIntervalMs: opts.autoPollIntervalMs,
    enableXmpp: opts.enableXmpp,
    liveHtmlFetcher: opts.liveHtmlFetcher,
  });

  app.use('/api', createAuthRouter(db, firebase));
  app.use('/api', createAdminRouter(db, coordinator, sockets, firebase));
  app.use('/api', createAutopickRouter(db, coordinator, sockets, firebase));
  app.use('/api', createGatewayRouter(db, coordinator, firebase));
  app.use('/api', createUpdatesRouter(dataDir));
  app.use(createDownloadRouter(dataDir));

  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const adminHtmlPath = path.resolve(selfDir, '..', 'public', 'admin.html');
  app.get(['/admin', '/admin/'], (_req, res) => {
    if (!fs.existsSync(adminHtmlPath)) {
      res.status(404).send('Admin dashboard UI not built.');
      return;
    }
    res.sendFile(adminHtmlPath);
  });

  server.on('upgrade', (req, socket, head) => {
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname === '/gateway/connect') {
      coordinator.handleUpgrade(req, socket as import('node:net').Socket, head);
    }
    // Note: Socket.IO handles `/socket.io/` upgrades via its own listener.
  });

  return { app, server, db, sockets, coordinator, enableTls, firebase };
}
