import React, { useEffect, useState } from 'react';
import { Activity, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { apiRequest, isTauriRuntime, tauriCommands, type GatewayPipeStatus } from '../lib/api';
import type { TelemetrySnapshot } from '../hooks/useSocket';

interface InspectorEvent {
  id: number;
  direction: string;
  frame_type: string;
  summary: string;
  proc_ms: number;
  net_ms: number;
  payload_json: string;
  created_at: string;
}

interface InspectorResponse {
  connectedDevices: Array<{
    sid: string;
    accountId: string | null;
    epoch: number;
    latencyMs: number | null;
    connectedAt: string;
  }>;
  events: InspectorEvent[];
  safeDryRun: boolean;
}

export function TunnelInspector({
  pipeStatus,
  telemetry,
}: {
  pipeStatus: GatewayPipeStatus | null;
  telemetry: TelemetrySnapshot;
}) {
  const [data, setData] = useState<InspectorResponse | null>(null);
  const [localDiag, setLocalDiag] = useState<unknown>(null);
  const [err, setErr] = useState<string | null>(null);

  async function refresh() {
    setErr(null);
    try {
      const insp = await apiRequest<InspectorResponse>('/api/gateway/inspector');
      setData(insp);
      if (isTauriRuntime()) {
        const reqs = await tauriCommands.gatewayRequests();
        setLocalDiag(reqs.pipe ?? null);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    void refresh();
  }, [telemetry.cycles, telemetry.pickupCount]);

  return (
    <div className="stack">
      <div className="card">
        <div className="row-between">
          <div>
            <h3>Tunnel &amp; Protocol Inspector</h3>
            <p className="muted tiny">
              Inspect Named Pipe mutual auth, Yamux multiplexer streams (<code>OpenFrame</code>,{' '}
              <code>ToDevice</code>, <code>FromDevice</code>), and latency
            </p>
          </div>
          <button className="btn secondary" onClick={refresh}>
            <RefreshCw size={14} /> Refresh Inspector
          </button>
        </div>

        {err && <div className="banner error">{err}</div>}

        <div className="kv-grid">
          <div className="stat-box">
            <span className="muted tiny">Named Pipe Auth</span>
            <div className="row-gap">
              {pipeStatus?.sid_verified ? (
                <ShieldCheck size={16} className="text-ok" />
              ) : (
                <ShieldAlert size={16} className="text-warn" />
              )}
              <span className="mono">
                {pipeStatus?.sid_verified ? 'Mutual SID + EXE Verified' : 'Unavailable / Preview'}
              </span>
            </div>
          </div>

          <div className="stat-box">
            <span className="muted tiny">Yamux Latency (live:ping)</span>
            <div className="row-gap">
              <Activity size={16} />
              <span className="mono">
                {telemetry.latencyMs !== null ? `${telemetry.latencyMs} ms` : 'Awaiting ping'}
              </span>
            </div>
          </div>

          <div className="stat-box">
            <span className="muted tiny">Execution Mode</span>
            <div className="mono">
              {data?.safeDryRun ?? true ? 'SAFE_DRY_RUN=1 (No credits spent)' : 'LIVE BUY ARMED'}
            </div>
          </div>

          <div className="stat-box">
            <span className="muted tiny">Connected Yamux Sessions</span>
            <div className="mono">{data?.connectedDevices.length ?? telemetry.connectedDevices.length}</div>
          </div>
        </div>

        {localDiag !== null && (
          <details className="raw-details">
            <summary>Local Named Pipe Verification Snapshot</summary>
            <pre className="mono tiny">{JSON.stringify(localDiag, null, 2)}</pre>
          </details>
        )}
      </div>

      <div className="card">
        <h3>Protocol Frame Log (OpenFrame / ToDevice / FromDevice)</h3>
        {!data?.events.length ? (
          <p className="muted">
            No frames recorded yet. Pair the gateway or click &ldquo;Simulate Incoming IndiaMART Lead&rdquo;.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Dir</th>
                  <th>Frame</th>
                  <th>Summary</th>
                  <th>Timing</th>
                </tr>
              </thead>
              <tbody>
                {data.events.map((ev) => (
                  <tr key={ev.id}>
                    <td className="mono tiny">{new Date(ev.created_at).toLocaleTimeString()}</td>
                    <td>
                      <span className={`pill ${ev.direction === 'in' ? 'ok' : 'info'}`}>
                        {ev.direction}
                      </span>
                    </td>
                    <td className="mono tiny">{ev.frame_type}</td>
                    <td>{ev.summary}</td>
                    <td className="mono tiny">
                      {ev.proc_ms}ms / {ev.net_ms}ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
