import React from 'react';
import { RefreshCw } from 'lucide-react';
import type { BehaviorConfig, CountersSummary } from '../hooks/useLeadSync';

interface AutopilotDialCardProps {
  behavior: BehaviorConfig;
  counters: CountersSummary | null;
  busy: boolean;
  onToggleRun: () => void;
  onChangeMode: (mode: 'auto' | 'manual') => void;
  onRefreshCredits: () => void;
}

export function AutopilotDialCard({
  behavior,
  counters,
  busy,
  onToggleRun,
  onChangeMode,
  onRefreshCredits,
}: AutopilotDialCardProps) {
  const running = behavior.autopilotRunning;
  const bd = counters?.balanceDetails;
  const indiaBal = counters?.balance ?? 0;
  const exportBal = counters?.exportBalance ?? 0;
  const wkLap = bd?.weeklyLapsable ?? counters?.weeklyLapsable ?? 0;
  const wkAlloc = bd?.weeklyAllocated ?? 0;
  const dailyBonus = bd?.dailyBonus ?? 0;
  const dailyAlloc = bd?.dailyAllocated ?? 0;

  return (
    <div className="lb-card lb-dial-card">
      <div className="lb-dial-header">
        <div>
          <h3>Lead Acquisition Dial</h3>
          <span className="tiny muted">
            {running
              ? `${behavior.mode === 'auto' ? 'Auto' : 'Manual'} monitor active`
              : 'Click dial to arm monitor'}
          </span>
        </div>

        <div className="lb-mode-switch" role="group" aria-label="Execution mode">
          <button
            type="button"
            className={`lb-mode-opt ${behavior.mode === 'auto' ? 'active' : ''}`}
            disabled={busy}
            onClick={() => onChangeMode('auto')}
          >
            Auto
          </button>
          <button
            type="button"
            className={`lb-mode-opt ${behavior.mode === 'manual' ? 'active' : ''}`}
            disabled={busy}
            onClick={() => onChangeMode('manual')}
          >
            Manual
          </button>
        </div>
      </div>

      <button
        type="button"
        className="lb-dial-btn"
        disabled={busy}
        onClick={onToggleRun}
        aria-label={running ? 'Pause Lead Monitor' : 'Start Lead Monitor'}
      >
        <svg className="lb-ring-svg" viewBox="0 0 172 172">
          <circle
            cx="86"
            cy="86"
            r="80"
            fill="none"
            stroke="var(--lb-border-bright)"
            strokeWidth="2"
          />
          <circle
            cx="86"
            cy="86"
            r="80"
            fill="none"
            stroke={running ? 'var(--lb-green)' : 'var(--lb-accent)'}
            strokeWidth="3"
            strokeDasharray={running ? '12 8' : '4 10'}
            className={running ? 'lb-ring-dash lb-ring-spinner' : 'lb-ring-dash'}
          />
        </svg>
        <div className={`lb-dial-outer ${running ? 'active' : ''}`}>
          <div className="lb-dial-inner">
            <span className={`pill ${running ? 'ok' : 'warn'}`}>
              {running ? 'ACTIVE' : 'PAUSED'}
            </span>
            <span className="lb-dial-label">
              {running ? (behavior.mode === 'auto' ? 'AUTO ON' : 'MANUAL') : 'START'}
            </span>
            <span className="lb-dial-sub">
              {counters?.safeDryRun ?? true ? 'Dry-Run Safe' : 'Live Armed'}
            </span>
          </div>
        </div>
      </button>

      <div className="lb-dial-balances">
        <div className="lb-bal-chip">
          <span className="lb-bal-label">Daily Bonus</span>
          <span className="lb-bal-value">
            {dailyBonus} <span className="muted tiny">/ {dailyAlloc}</span>
          </span>
        </div>
        <div className="lb-bal-chip">
          <span className="lb-bal-label">Wk Lapsable</span>
          <span className="lb-bal-value">
            {wkLap} <span className="muted tiny">/ {wkAlloc}</span>
          </span>
        </div>
        <div className="lb-bal-chip">
          <span className="lb-bal-label">India Balance</span>
          <span className="lb-bal-value text-ok">{indiaBal}</span>
        </div>
        <div className="lb-bal-chip">
          <span className="lb-bal-label">Export Balance</span>
          <span className="lb-bal-value text-accent">
            {exportBal}
            {bd?.weeklyExpAllotted ? (
              <span className="muted tiny">
                {' '}
                ({bd.weeklyExpAvailable ?? 0}/{bd.weeklyExpAllotted} wk)
              </span>
            ) : null}
          </span>
        </div>
      </div>

      <div className="row-between" style={{ width: '100%' }}>
        <span className="tiny muted">
          {bd?.updatedAt
            ? `Credits synced ${new Date(bd.updatedAt).toLocaleTimeString()}`
            : 'Sync IndiaMART credits anytime'}
        </span>
        <button className="btn secondary tiny" disabled={busy} onClick={onRefreshCredits}>
          <RefreshCw size={12} /> Sync Credits
        </button>
      </div>
    </div>
  );
}
