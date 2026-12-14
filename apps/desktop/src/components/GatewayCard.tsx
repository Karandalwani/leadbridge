import React, { useState } from 'react';
import { Play, Power, RefreshCw, Shield, Unplug } from 'lucide-react';
import {
  gatewayPlugin,
  isTauriRuntime,
  tauriCommands,
  type GatewayPipeStatus,
} from '../lib/api';

interface GatewayCardProps {
  pipeStatus: GatewayPipeStatus | null;
  pipeError?: string | null;
  onRefresh: () => void;
  onConsentAndConnect?: () => Promise<void>;
}

export function GatewayCard({
  pipeStatus,
  pipeError,
  onRefresh,
  onConsentAndConnect,
}: GatewayCardProps) {
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const st = pipeStatus?.status;
  const inTauri = isTauriRuntime();

  async function runAction(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      await fn();
      setMsg(`${label} completed`);
      onRefresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card">
      <div className="row-between">
        <div>
          <h3>Local Gateway Service (\\.\pipe\leadbridge-gateway)</h3>
          <p className="muted tiny">
            Mutual SID + EXE verified Named Pipe &amp; Yamux tunnel controller
          </p>
        </div>
        <span className={`pill ${st?.state === 'connected' ? 'ok' : 'warn'}`}>
          {st?.state ?? (inTauri ? 'offline' : 'browser-preview')}
        </span>
      </div>

      {msg && <div className="banner ok">{msg}</div>}
      {(err || pipeError || st?.last_error) && (
        <div className="banner error">{err ?? pipeError ?? st?.last_error}</div>
      )}

      <div className="kv-grid">
        <div>
          <span className="muted tiny">Paired SID</span>
          <div className="mono">{st?.sid ?? 'Unpaired'}</div>
        </div>
        <div>
          <span className="muted tiny">Caller Verified</span>
          <div className="mono">
            {pipeStatus?.caller_verified ? 'Yes (leadbridge-client.exe)' : 'Pending'}
          </div>
        </div>
        <div>
          <span className="muted tiny">Server SID Verified</span>
          <div className="mono">
            {pipeStatus?.sid_verified ? pipeStatus.server_sid ?? 'Verified' : 'Not checked'}
          </div>
        </div>
        <div>
          <span className="muted tiny">Frames / Mode</span>
          <div className="mono">
            {st?.frames_processed ?? 0} frames ·{' '}
            {st?.safe_dry_run === false ? 'LIVE (SAFE_DRY_RUN=0)' : 'DRY RUN'}
          </div>
        </div>
      </div>

      <div className="consent-row">
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={Boolean(st?.consent_granted)}
            disabled={busy || !inTauri}
            onChange={(e) =>
              runAction('Consent update', () => gatewayPlugin.setConsent(e.target.checked))
            }
          />
          <span>
            <Shield size={14} /> I explicitly consent to running the local LeadBridge background
            gateway &amp; outbound Yamux relay
          </span>
        </label>
      </div>

      <div className="btn-row">
        {onConsentAndConnect && st?.state !== 'connected' && (
          <button
            className="btn primary"
            disabled={busy || !inTauri}
            onClick={() => runAction('Consent, Pair & Connect', onConsentAndConnect)}
          >
            <Play size={14} /> Consent &amp; Connect
          </button>
        )}
        <button
          className="btn secondary"
          disabled={busy || !inTauri}
          onClick={() => runAction('Start service', tauriCommands.gatewayStartService)}
        >
          <Play size={14} /> Start Service
        </button>
        <button
          className="btn secondary"
          disabled={busy || !inTauri}
          onClick={() => runAction('Sync & Pair', tauriCommands.gatewaySync)}
        >
          <RefreshCw size={14} /> Sync &amp; Pair
        </button>
        <button
          className="btn secondary"
          disabled={busy || !inTauri}
          onClick={() => runAction('Stop tunnel', gatewayPlugin.stop)}
        >
          <Power size={14} /> Stop
        </button>
        <button
          className="btn danger"
          disabled={busy || !inTauri}
          onClick={() => runAction('Unpair device', gatewayPlugin.unpair)}
        >
          <Unplug size={14} /> Unpair
        </button>
      </div>
    </div>
  );
}
