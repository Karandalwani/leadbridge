import React, { useState } from 'react';
import { Cpu, Globe, RefreshCw, SlidersHorizontal, X } from 'lucide-react';
import type {
  AccountSummary,
  BehaviorConfig,
  CountersSummary,
  DaySummary,
} from '../hooks/useLeadSync';
import type { GatewayPipeStatus } from '../lib/api';

interface StatusAndCountersProps {
  account: AccountSummary | null;
  pipeStatus: GatewayPipeStatus | null;
  pipeError?: string | null;
  connectingGateway?: boolean;
  inTauri: boolean;
  counters: CountersSummary | null;
  days: DaySummary[];
  behavior: BehaviorConfig;
  onOpenConnect: () => void;
  onPollLive: () => void;
  onConnectGateway?: () => void;
  onOpenGatewayView: () => void;
  onSaveBehavior: (next: Partial<BehaviorConfig>) => Promise<void>;
}

export function StatusAndCounters({
  account,
  pipeStatus,
  pipeError,
  connectingGateway,
  inTauri,
  counters,
  days,
  behavior,
  onOpenConnect,
  onPollLive,
  onConnectGateway,
  onOpenGatewayView,
  onSaveBehavior,
}: StatusAndCountersProps) {
  const [behaviorOpen, setBehaviorOpen] = useState(false);
  const [form, setForm] = useState<BehaviorConfig>(behavior);

  const gwState = pipeStatus?.status?.state;
  const gwOk = gwState === 'connected';
  const pickedToday = counters?.leadStats?.leads1d ?? ((counters?.counts?.bought ?? 0) + (counters?.counts?.dry_run ?? 0));
  const effectiveDailyLimit =
    counters?.daily_lead_limit && counters.daily_lead_limit > 0
      ? Math.min(behavior.dailyLimit, counters.daily_lead_limit)
      : behavior.dailyLimit;
  const dailyPct = Math.min(
    100,
    Math.round((pickedToday / Math.max(1, effectiveDailyLimit)) * 100)
  );
  const weekTotal = counters?.leadStats?.leads7d ?? days.slice(0, 7).reduce((acc, d) => acc + d.bought + d.dry_run, 0);
  const subLimit = counters?.subscription_lead_limit ?? 0;
  const subUsed = counters?.leadStats?.leadsSubscription ?? 0;
  const subPct = subLimit > 0 ? Math.min(100, Math.round((subUsed / subLimit) * 100)) : 0;

  async function submitBehavior(e: React.FormEvent) {
    e.preventDefault();
    await onSaveBehavior(form);
    setBehaviorOpen(false);
  }

  return (
    <>
      <div className="lb-status-grid">
        <div className="lb-status-card">
          <div className="lb-status-head">
            <span className="lb-status-label">Gateway Connector</span>
            <span className={`lb-dot ${gwOk ? 'ok' : ''}`} />
          </div>
          <div className="lb-status-body">
            <div className={`lb-status-icon ${gwOk ? 'ok' : 'warn'}`}>
              <Cpu size={17} />
            </div>
            <div>
              <div className="lb-status-title">
                {inTauri ? (gwState ?? 'Ready') : 'Browser Preview'}
              </div>
              <div className="lb-status-detail">
                {inTauri
                  ? pipeError
                    ? pipeError
                    : gwOk
                      ? `Yamux tunnel connected (${pipeStatus?.status?.frames_processed ?? 0} frames)`
                      : pipeStatus?.status?.consent_granted
                        ? 'Consented — click Connect or Inspect Tunnel'
                        : 'Pair & grant consent in Gateway'
                  : 'Running against local backend relay (127.0.0.1:4000)'}
              </div>
            </div>
          </div>
          <div className="btn-row">
            {inTauri && !gwOk && onConnectGateway && (
              <button
                className="btn primary tiny"
                disabled={connectingGateway}
                onClick={onConnectGateway}
              >
                {connectingGateway ? 'Connecting...' : 'Consent & Connect'}
              </button>
            )}
            <button className="btn ghost tiny" onClick={onOpenGatewayView}>
              Inspect Tunnel
            </button>
          </div>
        </div>

        <div className="lb-status-card">
          <div className="lb-status-head">
            <span className="lb-status-label">IndiaMART Seller</span>
            <span className={`lb-dot ${account ? 'ok' : 'err'}`} />
          </div>
          <div className="lb-status-body">
            <div className={`lb-status-icon ${account ? 'ok' : 'warn'}`}>
              <Globe size={17} />
            </div>
            <div>
              <div className="lb-status-title">
                {account ? `GLID ${account.glid}` : 'Not Connected'}
              </div>
              <div className="lb-status-detail">
                {account
                  ? `Owner: ${account.owner_name} · Verified ${new Date(
                      account.last_verified_at
                    ).toLocaleTimeString()}`
                  : 'Connect seller.indiamart.com cookies'}
              </div>
            </div>
          </div>
          <div className="btn-row">
            <button className="btn ghost tiny" onClick={onOpenConnect}>
              {account ? 'Relogin / Cookies' : 'Connect'}
            </button>
            <button className="btn secondary tiny" onClick={onPollLive} disabled={!account}>
              <RefreshCw size={11} /> Fetch Live
            </button>
          </div>
        </div>
      </div>

      <div className="lb-counters">
        <div className="lb-counter-card lb-counter-card--today">
          <div className="lb-counter-head">
            <span className="lb-counter-label">Today</span>
            <span className="pill info">
              {counters?.daily_lead_limit && counters.daily_lead_limit > 0 ? 'Admin Cap' : 'Daily Target'}
            </span>
          </div>
          <div className="lb-meter-figure">
            <span className="lb-meter-value">{pickedToday}</span>
            <span className="lb-meter-of">/ {effectiveDailyLimit} leads</span>
          </div>
          <div className="lb-meter">
            <div className="lb-meter-fill" style={{ width: `${dailyPct}%` }} />
          </div>
          {subLimit > 0 && (
            <div className="tiny muted" style={{ marginTop: 6 }}>
              Plan Quota: {subUsed} / {subLimit} leads ({subPct}%)
            </div>
          )}
        </div>

        <div className="lb-counter-card lb-counter-card--week">
          <div className="lb-counter-head">
            <span className="lb-counter-label">This Week</span>
            <button
              className="btn ghost tiny"
              onClick={() => {
                setForm(behavior);
                setBehaviorOpen(true);
              }}
            >
              <SlidersHorizontal size={12} /> Behavior
            </button>
          </div>
          <div className="lb-meter-figure">
            <span className="lb-meter-value">{weekTotal}</span>
            <span className="lb-meter-of">/ {behavior.weeklyTarget} target</span>
          </div>
          <div className="tiny muted">
            {behavior.skipSunday ? 'Sunday paused' : '7-day active'} ·{' '}
            {behavior.allowNonLapsable ? 'Non-lapsable allowed' : 'Lapsable only'}
          </div>
        </div>

        <div className="lb-counter-card lb-counter-card--table">
          <div className="lb-counter-head">
            <span className="lb-counter-label">Week Activity</span>
            <span className="tiny muted">Picked / Skipped / Live</span>
          </div>
          {days.length === 0 ? (
            <div className="tiny muted">No lead activity recorded yet.</div>
          ) : (
            <table className="lb-week-table">
              <thead>
                <tr>
                  <th>Day</th>
                  <th>Total</th>
                  <th>Picked</th>
                  <th>Dry-Run</th>
                  <th>Rejected</th>
                </tr>
              </thead>
              <tbody>
                {days.slice(0, 7).map((d) => (
                  <tr key={d.day}>
                    <td className="mono">{d.day}</td>
                    <td>{d.total}</td>
                    <td>
                      <span className="lb-week-count lb-week-count--p">{d.bought}</span>
                    </td>
                    <td>
                      <span className="lb-week-count lb-week-count--l">{d.dry_run}</span>
                    </td>
                    <td>
                      <span className="lb-week-count lb-week-count--s">{d.rejected}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {behaviorOpen && (
        <div className="modal-backdrop">
          <form className="modal-card" onSubmit={submitBehavior}>
            <div className="modal-header">
              <div>
                <h2>Behavior &amp; Targets</h2>
                <p className="muted tiny">Configure daily/weekly pacing and filter bypasses</p>
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setBehaviorOpen(false)}
                aria-label="Close"
              >
                <X size={18} />
              </button>
            </div>

            <div className="form-grid">
              <label className="field">
                <span>Daily Limit (/ day)</span>
                <input
                  type="number"
                  min={1}
                  value={form.dailyLimit}
                  onChange={(e) => setForm({ ...form, dailyLimit: Number(e.target.value) || 1 })}
                />
              </label>
              <label className="field">
                <span>Weekly Target (/ wk)</span>
                <input
                  type="number"
                  min={1}
                  value={form.weeklyTarget}
                  onChange={(e) => setForm({ ...form, weeklyTarget: Number(e.target.value) || 1 })}
                />
              </label>
            </div>

            <div className="stack">
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={form.allowNonLapsable}
                  onChange={(e) => setForm({ ...form, allowNonLapsable: e.target.checked })}
                />
                <span>Allow picks from non-lapsable balance</span>
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={form.skipSunday}
                  onChange={(e) => setForm({ ...form, skipSunday: e.target.checked })}
                />
                <span>Skip working on Sunday</span>
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={form.skipQuantityFilter}
                  onChange={(e) => setForm({ ...form, skipQuantityFilter: e.target.checked })}
                />
                <span>Filter bypass: Skip quantity filter</span>
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={form.skipCountryLimit}
                  onChange={(e) => setForm({ ...form, skipCountryLimit: e.target.checked })}
                />
                <span>Filter bypass: Skip country limit</span>
              </label>
            </div>

            <div className="row-between">
              <button
                type="button"
                className="btn ghost"
                onClick={() => setBehaviorOpen(false)}
              >
                Cancel
              </button>
              <button type="submit" className="btn primary">
                Save Behavior
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
