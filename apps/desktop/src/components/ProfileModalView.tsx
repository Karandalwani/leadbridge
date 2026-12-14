import React, { useEffect, useState } from 'react';
import { Download, KeyRound, RefreshCw, Shield, Trash2, User, X } from 'lucide-react';
import { apiRequest } from '../lib/api';
import type { AccountSummary } from '../hooks/useLeadSync';
import type { AppUpdaterState } from '../hooks/useAppUpdater';
import type { ProfileSection } from './CockpitHeader';

interface SessionRow {
  id: string;
  device: string;
  createdAt: string;
  expiresAt: string;
  isCurrent: boolean;
}

interface ProfileModalViewProps {
  open: boolean;
  initialSection: ProfileSection;
  user: { id: string; uid?: string; email: string; name: string } | null;
  account: AccountSummary | null;
  subscriptions: unknown[];
  subscriptionStatus: string;
  plan?: string;
  subscriptionDuration?: string;
  subscriptionExpiresAt?: string | null;
  subscriptionLeadLimit?: number;
  dailyLeadLimit?: number;
  leadCapturePaused?: boolean;
  filtersLocked?: boolean;
  leadStats?: {
    leads1d: number;
    leads7d: number;
    leads1m: number;
    leadsSubscription: number;
    remainingSubscriptionLeads: number | null;
  };
  demoToolsEnabled: boolean;
  updater: AppUpdaterState;
  onCheckUpdates: () => Promise<unknown>;
  onInstallUpdate: () => Promise<void>;
  onRefreshSubscription: () => Promise<void>;
  onClose: () => void;
  onToggleSubscriptionDemo: () => Promise<void>;
}

export function ProfileModalView({
  open,
  initialSection,
  user,
  account,
  subscriptions,
  subscriptionStatus,
  plan,
  subscriptionDuration,
  subscriptionExpiresAt,
  subscriptionLeadLimit,
  dailyLeadLimit,
  leadCapturePaused,
  filtersLocked,
  leadStats,
  demoToolsEnabled,
  updater,
  onCheckUpdates,
  onInstallUpdate,
  onRefreshSubscription,
  onClose,
  onToggleSubscriptionDemo,
}: ProfileModalViewProps) {
  const [section, setSection] = useState<ProfileSection>(initialSection);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwMsg, setPwMsg] = useState<string | null>(null);
  const [pwErr, setPwErr] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [sessErr, setSessErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSection(initialSection);
    setPwMsg(null);
    setPwErr(null);
  }, [initialSection, open]);

  useEffect(() => {
    if (!open || section !== 'sessions') return;
    setSessErr(null);
    apiRequest<{ sessions: SessionRow[] }>('/api/auth/sessions')
      .then((res) => setSessions(res.sessions ?? []))
      .catch((e) => setSessErr(e instanceof Error ? e.message : String(e)));
  }, [open, section]);

  if (!open) return null;

  async function submitPassword(e: React.FormEvent) {
    e.preventDefault();
    setPwMsg(null);
    setPwErr(null);
    if (newPassword.length < 6) {
      setPwErr('New password must be at least 6 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwErr('New password and confirmation do not match.');
      return;
    }
    setBusy(true);
    try {
      const res = await apiRequest<{ ok: boolean; message?: string }>(
        '/api/auth/change-password',
        { method: 'POST', body: { currentPassword, newPassword } }
      );
      setPwMsg(res.message ?? 'Password changed successfully');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (eVal) {
      setPwErr(eVal instanceof Error ? eVal.message : String(eVal));
    } finally {
      setBusy(false);
    }
  }

  async function revokeSession(id: string) {
    try {
      await apiRequest(`/api/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setSessions((prev) => prev.filter((s) => s.id !== id));
    } catch (eVal) {
      setSessErr(eVal instanceof Error ? eVal.message : String(eVal));
    }
  }

  return (
    <div className="modal-backdrop">
      <div className="modal-card">
        <div className="modal-header">
          <div>
            <h2>Account, Security &amp; Plan</h2>
            <p className="muted tiny">
              LeadBridge Local Workspace · {user?.email ?? 'student@leadbridge.local'}
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="lb-feed-tabs">
          <button
            type="button"
            className={`lb-feed-tab ${section === 'profile' ? 'active' : ''}`}
            onClick={() => setSection('profile')}
          >
            <User size={12} /> Profile &amp; Plan
          </button>
          <button
            type="button"
            className={`lb-feed-tab ${section === 'password' ? 'active' : ''}`}
            onClick={() => setSection('password')}
          >
            <KeyRound size={12} /> Change Password
          </button>
          <button
            type="button"
            className={`lb-feed-tab ${section === 'sessions' ? 'active' : ''}`}
            onClick={() => setSection('sessions')}
          >
            <Shield size={12} /> Active Sessions
          </button>
          <button
            type="button"
            className={`lb-feed-tab ${section === 'updates' ? 'active' : ''}`}
            onClick={() => setSection('updates')}
          >
            <Download size={12} /> App Updates
          </button>
        </div>

        {section === 'profile' && (
          <div className="stack">
            <div className="kv-grid">
              <div>
                <div className="tiny muted">Account Holder</div>
                <div style={{ fontWeight: 600 }}>{user?.name ?? 'LeadBridge User'}</div>
              </div>
              <div>
                <div className="tiny muted">Email</div>
                <div className="mono tiny">{user?.email}</div>
              </div>
              <div>
                <div className="tiny muted">User ID (Firebase UID)</div>
                <div className="mono tiny">{user?.uid ?? user?.id}</div>
              </div>
              <div>
                <div className="tiny muted">Linked IndiaMART GLID</div>
                <div className="mono">{account ? `${account.glid} (${account.account_name})` : 'None'}</div>
              </div>
              <div>
                <div className="tiny muted">Subscription Status</div>
                <div>
                  <span className={`pill ${subscriptionStatus === 'active' ? 'ok' : 'error'}`}>
                    {subscriptionStatus}
                  </span>
                </div>
              </div>
              <div>
                <div className="tiny muted">Commercial Plan</div>
                <div className="mono tiny">
                  {plan ?? 'pending'} ({subscriptionDuration === '3m' ? '3 Months' : subscriptionDuration === '6m' ? '6 Months' : subscriptionDuration === '1y' ? '1 Year' : subscriptionDuration === '1m' ? '1 Month' : (subscriptionDuration ?? '1 Month')})
                  {subscriptionExpiresAt ? ` · Expires ${new Date(subscriptionExpiresAt).toLocaleDateString()}` : ''}
                </div>
              </div>
              <div>
                <div className="tiny muted">Subscription Lead Quota</div>
                <div className="mono tiny">
                  {subscriptionLeadLimit && subscriptionLeadLimit > 0
                    ? `${leadStats?.leadsSubscription ?? 0} / ${subscriptionLeadLimit} used (${leadStats?.remainingSubscriptionLeads ?? 0} remaining)`
                    : `${leadStats?.leadsSubscription ?? 0} taken (Unlimited)`}
                  {dailyLeadLimit && dailyLeadLimit > 0 ? ` · Daily Cap: ${leadStats?.leads1d ?? 0}/${dailyLeadLimit}` : ''}
                </div>
              </div>
              <div>
                <div className="tiny muted">Admin Policy Flags</div>
                <div className="row-gap">
                  {leadCapturePaused && <span className="pill warn">Paused by Admin</span>}
                  {filtersLocked && <span className="pill info">Filters Locked</span>}
                  {!leadCapturePaused && !filtersLocked && <span className="tiny muted">Standard</span>}
                </div>
              </div>
            </div>

            {subscriptions.map((sub, i) => {
              const s = sub as Record<string, unknown>;
              return (
                <div key={i} className="section-box row-between">
                  <div>
                    <div style={{ fontWeight: 600 }}>{String(s.plan ?? 'IndiaMART Balance')}</div>
                    <div className="tiny muted">
                      India Balance: {String(s.remainingBalance ?? 0)} · Export:{' '}
                      {String(s.exportBalance ?? 0)}
                    </div>
                  </div>
                  <span className={`pill ${s.status === 'active' ? 'ok' : 'error'}`}>
                    {String(s.status ?? 'unknown')}
                  </span>
                </div>
              );
            })}

            <div className="row-between">
              <button
                type="button"
                className="btn secondary tiny"
                onClick={() => void onRefreshSubscription()}
              >
                <RefreshCw size={12} /> Refresh Plan from Cloud
              </button>
              {demoToolsEnabled && (
                <button
                  type="button"
                  className="btn ghost tiny"
                  onClick={() => void onToggleSubscriptionDemo()}
                >
                  {subscriptionStatus === 'active' ? 'Simulate 403 Inactive' : 'Restore Active Plan'}
                </button>
              )}
            </div>
          </div>
        )}

        {section === 'password' && (
          <form className="stack" onSubmit={submitPassword}>
            {pwMsg && <div className="banner ok">{pwMsg}</div>}
            {pwErr && <div className="banner error">{pwErr}</div>}

            <label className="field">
              <span>Current Password</span>
              <input
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                required
              />
            </label>
            <label className="field">
              <span>New Password</span>
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                required
              />
            </label>
            <label className="field">
              <span>Confirm New Password</span>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />
            </label>

            <div className="row-between">
              <button type="button" className="btn ghost" onClick={onClose}>
                Close
              </button>
              <button type="submit" className="btn primary" disabled={busy}>
                Update Password
              </button>
            </div>
          </form>
        )}

        {section === 'sessions' && (
          <div className="stack">
            {sessErr && <div className="banner error">{sessErr}</div>}
            {sessions.length === 0 ? (
              <div className="section-box muted">No active sessions found.</div>
            ) : (
              sessions.map((s) => (
                <div key={s.id} className="section-box row-between">
                  <div>
                    <div className="row-gap">
                      <span style={{ fontWeight: 600 }}>{s.device}</span>
                      {s.isCurrent && <span className="pill ok">Current</span>}
                    </div>
                    <div className="tiny muted mono">
                      Token prefix: {s.id} · Created {new Date(s.createdAt).toLocaleString()}
                    </div>
                  </div>
                  {!s.isCurrent && (
                    <button
                      type="button"
                      className="btn danger tiny"
                      onClick={() => void revokeSession(s.id)}
                    >
                      <Trash2 size={12} /> Revoke
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        )}
        {section === 'updates' && (
          <div className="stack">
            <div className="section-box row-between">
              <div>
                <div style={{ fontWeight: 600 }}>Installed Client Version</div>
                <div className="tiny muted mono">v{updater.currentVersion}</div>
              </div>
              <span className={`pill ${updater.status === 'available' ? 'ok' : 'info'}`}>
                {updater.status === 'available' && updater.availableVersion
                  ? `v${updater.availableVersion} available`
                  : updater.status}
              </span>
            </div>

            {updater.message && (
              <div
                className={`banner ${
                  updater.status === 'error'
                    ? 'error'
                    : updater.status === 'available' || updater.status === 'installed'
                      ? 'ok'
                      : 'info'
                }`}
              >
                {updater.message}
              </div>
            )}

            {updater.releaseNotes && (
              <div className="section-box">
                <div className="tiny muted" style={{ marginBottom: 4 }}>
                  Release Notes
                </div>
                <div className="tiny">{updater.releaseNotes}</div>
              </div>
            )}

            {updater.progressPct !== null && (
              <div className="section-box">
                <div className="tiny muted">Download Progress: {updater.progressPct}%</div>
                <progress value={updater.progressPct} max={100} style={{ width: '100%' }} />
              </div>
            )}

            <div className="row-between">
              <button
                type="button"
                className="btn secondary"
                disabled={updater.status === 'checking' || updater.status === 'downloading'}
                onClick={() => void onCheckUpdates()}
              >
                <RefreshCw size={14} /> Check for Updates
              </button>
              {updater.status === 'available' && (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void onInstallUpdate()}
                >
                  <Download size={14} /> Download &amp; Restart
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
