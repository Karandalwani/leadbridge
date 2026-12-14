import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  KeyRound,
  LogOut,
  Moon,
  Shield,
  Sun,
  User,
  Users,
} from 'lucide-react';
import type { AccountSummary } from '../hooks/useLeadSync';
import type { AppUpdaterState } from '../hooks/useAppUpdater';
import type { TelemetrySnapshot } from '../hooks/useSocket';

export type ProfileSection = 'profile' | 'password' | 'sessions' | 'updates';

interface CockpitHeaderProps {
  userEmail: string;
  userName: string;
  account: AccountSummary | null;
  safeDryRun: boolean;
  telemetry: TelemetrySnapshot;
  theme: 'dark' | 'light';
  subscriptionInactive: boolean;
  demoToolsEnabled: boolean;
  updater: AppUpdaterState;
  onToggleTheme: () => void;
  onOpenConnect: () => void;
  onOpenProfileModal: (section: ProfileSection) => void;
  onToggleSubscriptionDemo: () => void;
  onLogout: () => void;
}

export function CockpitHeader({
  userEmail,
  userName,
  account,
  safeDryRun,
  telemetry,
  theme,
  subscriptionInactive,
  demoToolsEnabled,
  updater,
  onToggleTheme,
  onOpenConnect,
  onOpenProfileModal,
  onToggleSubscriptionDemo,
  onLogout,
}: CockpitHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const rtt = telemetry.latencyMs;
  const latClass = !telemetry.socketConnected
    ? 'lb-latency--amber'
    : rtt === null || rtt < 120
      ? 'lb-latency--green'
      : rtt < 300
        ? 'lb-latency--amber'
        : 'lb-latency--red';

  const initials = (userName || userEmail || 'LB')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');

  return (
    <header className="lb-header">
      <div className="lb-header-left">
        <div className="lb-logo">
          <Shield size={19} />
        </div>
        <div className="lb-header-titles">
          <div className="lb-header-app">
            <span>LeadBridge</span>
            <span className="pill info tiny">v{updater.currentVersion}</span>
            {demoToolsEnabled && (
              <span className={`pill ${safeDryRun ? 'info' : 'warn'}`}>
                {safeDryRun ? 'SAFE_DRY_RUN=1' : 'LIVE BUY'}
              </span>
            )}
            {updater.status === 'available' && updater.availableVersion && (
              <button
                type="button"
                className="pill ok"
                style={{ border: 'none', cursor: 'pointer' }}
                onClick={() => onOpenProfileModal('updates')}
              >
                <Download size={11} /> Update v{updater.availableVersion}
              </button>
            )}
          </div>
          <button className="lb-header-company" onClick={onOpenConnect}>
            {account
              ? `${account.account_name} · Owner: ${account.owner_name}`
              : 'No IndiaMART account linked — Click to connect'}
          </button>
        </div>
      </div>

      <div className="lb-header-right">
        <div
          className={`lb-latency ${latClass}`}
          title={telemetry.socketConnected ? 'Socket.IO & Yamux heartbeat' : 'Connecting...'}
        >
          <span className="lb-latency-bars" aria-hidden="true">
            <span className="lb-latency-bar lb-latency-bar--1" />
            <span className="lb-latency-bar lb-latency-bar--2" />
            <span className="lb-latency-bar lb-latency-bar--3" />
            <span className="lb-latency-bar lb-latency-bar--4" />
          </span>
          <span>
            {telemetry.socketConnected
              ? rtt !== null
                ? `${rtt} ms`
                : 'Live'
              : 'Connecting'}
          </span>
        </div>

        <button
          className="btn ghost tiny"
          onClick={onToggleTheme}
          title="Switch Light / Dark theme"
        >
          {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          {theme === 'dark' ? 'Light' : 'Dark'}
        </button>

        <div className="lb-avatar-wrap" ref={menuRef}>
          <button
            className="lb-avatar-btn"
            onClick={() => setMenuOpen((o) => !o)}
            aria-label="Account menu"
          >
            {initials || 'LB'}
          </button>

          {menuOpen && (
            <div className="lb-dropdown">
              <div className="lb-dropdown-user">
                <div className="lb-avatar-btn">{initials || 'LB'}</div>
                <div>
                  <div className="lb-dropdown-name">{userName || 'Student'}</div>
                  <div className="lb-dropdown-email">{userEmail}</div>
                </div>
              </div>
              <div className="lb-dropdown-divider" />
              <button
                className="lb-dropdown-item"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenProfileModal('profile');
                }}
              >
                <span className="row-gap">
                  <User size={14} /> Profile &amp; Subscriptions
                </span>
              </button>
              <button
                className="lb-dropdown-item"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenProfileModal('password');
                }}
              >
                <span className="row-gap">
                  <KeyRound size={14} /> Change Password
                </span>
              </button>
              <button
                className="lb-dropdown-item"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenProfileModal('sessions');
                }}
              >
                <span className="row-gap">
                  <Users size={14} /> Active Sessions
                </span>
              </button>
              <button
                className="lb-dropdown-item"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenProfileModal('updates');
                }}
              >
                <span className="row-gap">
                  <Download size={14} /> Check for Updates (v{updater.currentVersion})
                </span>
              </button>
              {demoToolsEnabled && (
                <button
                  className="lb-dropdown-item"
                  onClick={() => {
                    setMenuOpen(false);
                    onToggleSubscriptionDemo();
                  }}
                >
                  <span className="row-gap">
                    <AlertTriangle size={14} />{' '}
                    {subscriptionInactive ? 'Restore Subscription' : 'Test 403 Gate'}
                  </span>
                </button>
              )}
              <div className="lb-dropdown-divider" />
              <button
                className="lb-dropdown-item danger"
                onClick={() => {
                  setMenuOpen(false);
                  onLogout();
                }}
              >
                <span className="row-gap">
                  <LogOut size={14} /> Sign Out
                </span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
