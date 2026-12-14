/**
 * Authenticated Socket.IO hook using short-lived tickets from `POST /api/auth/socket-ticket`.
 */
import { useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { apiRequest, DEFAULT_BACKEND_ORIGIN } from '../lib/api';
import { appDb, upsertLeadsWithCursors, type LeadItem } from '../lib/db';

export interface TelemetrySnapshot {
  running: boolean;
  syncing: boolean;
  pickupCount: number;
  cycles: number;
  lastLog: string;
  latencyMs: number | null;
  connectedDevices: Array<{
    sid: string;
    accountId: string | null;
    epoch: number;
    latencyMs: number | null;
    connectedAt: string;
  }>;
  socketConnected: boolean;
}

export function useSocket(params: {
  enabled: boolean;
  accountId: string | null;
  onAccountUpdate?: (data: unknown) => void;
  onBalanceUpdate?: (data: unknown) => void;
  onLeadEvent?: () => void;
  onSettingsUpdated?: (data: unknown) => void;
  onAccountDeactivated?: (payload: { code?: string; message?: string }) => void;
}) {
  const [telemetry, setTelemetry] = useState<TelemetrySnapshot>({
    running: false,
    syncing: false,
    pickupCount: 0,
    cycles: 0,
    lastLog: 'Waiting for Socket.IO ticket...',
    latencyMs: null,
    connectedDevices: [],
    socketConnected: false,
  });

  const callbacksRef = useRef(params);
  callbacksRef.current = params;

  useEffect(() => {
    if (!params.enabled) return;

    let cancelled = false;
    let socket: Socket | null = null;

    async function connect() {
      try {
        const res = await apiRequest<{ ticket: string; accountId: string | null }>(
          '/api/auth/socket-ticket',
          { method: 'POST', body: { accountId: params.accountId } }
        );
        if (cancelled) return;

        socket = io(DEFAULT_BACKEND_ORIGIN, {
          transports: ['websocket', 'polling'],
          auth: {
            type: 'user-monitor',
            accountId: res.accountId ?? params.accountId,
            ticket: res.ticket,
          },
        });

        socket.on('connect', () => {
          setTelemetry((t) => ({
            ...t,
            socketConnected: true,
            lastLog: 'Connected to LeadBridge Socket.IO stream',
          }));
        });

        socket.on('disconnect', () => {
          setTelemetry((t) => ({ ...t, socketConnected: false }));
        });

        socket.on('account-details-update', (data) => {
          callbacksRef.current.onAccountUpdate?.(data);
        });

        socket.on('settings-updated', (data) => {
          callbacksRef.current.onSettingsUpdated?.(data);
        });

        socket.on('account-deactivated', (payload: { code?: string; message?: string }) => {
          callbacksRef.current.onAccountDeactivated?.(payload ?? {});
        });

        socket.on('balance-update', (data) => {
          callbacksRef.current.onBalanceUpdate?.(data);
        });

        socket.on('autopick-telemetry', (msg: {
          running?: boolean;
          syncing?: boolean;
          pickupCount?: number;
          cycles?: number;
          log?: string;
        }) => {
          setTelemetry((t) => ({
            ...t,
            running: msg.running ?? t.running,
            syncing: msg.syncing ?? t.syncing,
            pickupCount: msg.pickupCount ?? t.pickupCount,
            cycles: msg.cycles ?? t.cycles,
            lastLog: msg.log ?? t.lastLog,
          }));
          if (msg.log) {
            void appDb.telemetryLogs.add({
              ts: new Date().toISOString(),
              source: 'socket',
              message: msg.log,
            });
          }
        });

        socket.on('monitor-lead', async (lead: LeadItem) => {
          if (lead?.id) {
            await upsertLeadsWithCursors(
              appDb,
              lead.account_id || params.accountId || 'default',
              [lead],
              undefined,
              undefined,
              { advanceCursors: false }
            );
            callbacksRef.current.onLeadEvent?.();
          }
        });

        socket.on('live:devices', (payload: { devices?: TelemetrySnapshot['connectedDevices'] }) => {
          setTelemetry((t) => ({
            ...t,
            connectedDevices: payload.devices ?? [],
          }));
        });

        socket.on('live:ping', (payload: { latencyMs?: number }) => {
          setTelemetry((t) => ({
            ...t,
            latencyMs: payload.latencyMs ?? t.latencyMs,
          }));
        });
      } catch (err) {
        if (!cancelled) {
          setTelemetry((t) => ({
            ...t,
            socketConnected: false,
            lastLog: `Socket auth deferred: ${String(err)}`,
          }));
        }
      }
    }

    void connect();

    return () => {
      cancelled = true;
      socket?.disconnect();
    };
  }, [params.enabled, params.accountId]);

  return telemetry;
}
