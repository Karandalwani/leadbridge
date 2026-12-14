import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Cpu,
  History,
  LayoutDashboard,
  MessageSquareReply,
  Sliders,
  X,
} from 'lucide-react';
import { AutoReplyView } from './components/AutoReplyView';
import { AutopilotDialCard } from './components/AutopilotDialCard';
import { CockpitHeader, type ProfileSection } from './components/CockpitHeader';
import { ConnectIndiaMartModal } from './components/ConnectIndiaMartModal';
import { GatewayCard } from './components/GatewayCard';
import { HistoryView } from './components/HistoryView';
import { LeadMonitorPanel } from './components/LeadMonitorPanel';
import { LoginPage } from './components/LoginPage';
import { PreferencesView } from './components/PreferencesView';
import { ProfileModalView } from './components/ProfileModalView';
import { StatusAndCounters } from './components/StatusAndCounters';
import { TunnelInspector } from './components/TunnelInspector';
import { useAppUpdater } from './hooks/useAppUpdater';
import { useLeadSync } from './hooks/useLeadSync';
import { useSocket } from './hooks/useSocket';
import { appDb } from './lib/db';
import {
  apiRequest,
  clearBrowserSessionToken,
  configureApiCallbacks,
  gatewayPlugin,
  isTauriRuntime,
  tauriCommands,
  type GatewayPipeStatus,
} from './lib/api';

type CockpitView = 'dashboard' | 'preferences' | 'autoreply' | 'history' | 'gateway';

interface AuthMeResponse {
  user: { id: string; uid?: string; email: string; name: string };
  imAccountId: string | null;
  imGlid: string | null;
  gateway_disabled: boolean;
  subscription_status: string;
  plan?: string;
  subscription_duration?: string;
  subscription_started_at?: string | null;
  subscription_expires_at?: string | null;
  subscription_lead_limit?: number;
  daily_lead_limit?: number;
  lead_capture_paused?: boolean;
  filters_locked?: boolean;
  leadStats?: {
    leads1d: number;
    leads7d: number;
    leads1m: number;
    leadsSubscription: number;
    remainingSubscriptionLeads: number | null;
  };
  demoToolsEnabled?: boolean;
}

export function App() {
  const [authed, setAuthed] = useState(false);
  const [authChecked, setAuthChecked] = useState(false);
  const [me, setMe] = useState<AuthMeResponse | null>(null);
  const [unactivatedNotice, setUnactivatedNotice] = useState<string | null>(null);
  const [settingsRevision, setSettingsRevision] = useState(0);
  const [subscriptionNotice, setSubscriptionNotice] = useState<string | null>(null);
  const [view, setView] = useState<CockpitView>('dashboard');
  const [connectOpen, setConnectOpen] = useState(false);
  const [profileModal, setProfileModal] = useState<{ open: boolean; section: ProfileSection }>({
    open: false,
    section: 'profile',
  });
  const [pipeStatus, setPipeStatus] = useState<GatewayPipeStatus | null>(null);
  const [pipeError, setPipeError] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return localStorage.getItem('lb_theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const [activityLogs, setActivityLogs] = useState<
    Array<{ id: string; ts: string; text: string }>
  >([]);

  const appendLog = useCallback((text: string) => {
    setActivityLogs((prev) => [
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        ts: new Date().toISOString(),
        text,
      },
      ...prev.slice(0, 39),
    ]);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('lb_theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const checkSession = useCallback(async () => {
    try {
      const data = await apiRequest<AuthMeResponse>('/api/auth/me');
      try {
        const prevUserId = localStorage.getItem('lb_last_user_id');
        if (prevUserId && prevUserId !== data.user.id) {
          await appDb.transaction('rw', appDb.leads, appDb.syncMeta, async () => {
            await appDb.leads.clear();
            await appDb.syncMeta.clear();
          });
        }
        localStorage.setItem('lb_last_user_id', data.user.id);
      } catch {
        // ignore local storage or Dexie cleanup errors
      }
      setMe(data);
      setAuthed(true);
      setUnactivatedNotice(null);
      setSubscriptionNotice(
        data.subscription_status !== 'active'
          ? 'Subscription inactive (403 SUBSCRIPTION_INACTIVE)'
          : null
      );
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code === 'USER_UNACTIVATED') {
        setUnactivatedNotice(
          e instanceof Error ? e.message : 'User is unactivated. Contact your administrator.'
        );
      }
      setAuthed(false);
      setMe(null);
    } finally {
      setAuthChecked(true);
    }
  }, []);

  useEffect(() => {
    configureApiCallbacks({
      onUnauthorized: (code, msg) => {
        if (code === 'USER_UNACTIVATED') {
          setUnactivatedNotice(msg || 'User is unactivated. Contact your administrator.');
        }
        setAuthed(false);
        setMe(null);
      },
      onSubscriptionInactive: (msg) => {
        setSubscriptionNotice(msg);
      },
    });
    void checkSession();
  }, [checkSession]);

  const inTauri = isTauriRuntime();

  const refreshPipe = useCallback(() => {
    if (!inTauri) return;
    gatewayPlugin
      .status()
      .then((res) => {
        setPipeStatus(res);
        setPipeError(res.ok ? null : res.error ?? 'Gateway pipe returned an error');
      })
      .catch((e) => {
        setPipeError(e instanceof Error ? e.message : String(e));
      });
  }, [inTauri]);

  useEffect(() => {
    if (!authed || !inTauri) return;
    refreshPipe();
    const timer = window.setInterval(() => refreshPipe(), 4_000);
    return () => window.clearInterval(timer);
  }, [authed, inTauri, refreshPipe]);

  const { updater, checkForUpdates, installUpdate } = useAppUpdater();
  const leadSync = useLeadSync(authed, me?.imAccountId ?? null);
  const telemetry = useSocket({
    enabled: authed,
    accountId: me?.imAccountId ?? null,
    onAccountUpdate: () => {
      setSettingsRevision((n) => n + 1);
      void checkSession();
      void leadSync.refreshMetadata();
    },
    onSettingsUpdated: () => {
      setSettingsRevision((n) => n + 1);
      appendLog('Admin updated your client keywords / filter settings');
      void leadSync.refreshMetadata();
    },
    onAccountDeactivated: (payload) => {
      clearBrowserSessionToken();
      void apiRequest('/api/auth/logout', { method: 'POST' }).catch(() => {});
      setUnactivatedNotice(
        payload?.message || 'User is unactivated. Your account has been deactivated by admin.'
      );
      setAuthed(false);
      setMe(null);
    },
    onBalanceUpdate: () => {
      void leadSync.refreshMetadata();
    },
    onLeadEvent: () => {
      void leadSync.reloadLocalLeads();
      void leadSync.refreshMetadata();
    },
  });

  useEffect(() => {
    if (telemetry.lastLog) {
      appendLog(telemetry.lastLog);
    }
  }, [telemetry.lastLog, appendLog]);

  async function handleConnectGateway() {
    if (!inTauri) return;
    setBusy(true);
    setActionMsg(null);
    setPipeError(null);
    try {
      await tauriCommands.gatewayStartService();
      await gatewayPlugin.setConsent(true);
      const syncRes = await tauriCommands.gatewaySync();
      refreshPipe();
      const msg = syncRes.message || 'Gateway consented, paired & started';
      setActionMsg(msg);
      appendLog(msg);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setPipeError(msg);
      setActionMsg(`Gateway setup: ${msg}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleRun() {
    setBusy(true);
    try {
      const next = await leadSync.toggleAutopilot({
        running: !leadSync.behavior.autopilotRunning,
      });
      appendLog(
        `Acquisition monitor ${next.autopilotRunning ? 'STARTED' : 'PAUSED'} (${next.mode.toUpperCase()})`
      );
      if (next.autopilotRunning && inTauri && pipeStatus?.status?.state !== 'connected') {
        setActionMsg(
          `Monitor enabled (${next.mode.toUpperCase()}) — Gateway is currently ${
            pipeStatus?.status?.state ?? 'offline'
          }. Click "Consent & Connect" in Gateway Connector so matched leads dispatch over Yamux.`
        );
      }
    } catch (e) {
      setActionMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleChangeMode(mode: 'auto' | 'manual') {
    setBusy(true);
    try {
      await leadSync.toggleAutopilot({ mode });
      appendLog(`Switched execution mode to ${mode.toUpperCase()}`);
    } catch (e) {
      setActionMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function refreshCredits() {
    setBusy(true);
    setActionMsg(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        message?: string;
        details?: { indiaBalance: number; exportBalance: number; weeklyLapsable: number };
      }>('/api/autopick/refresh-balance', { method: 'POST' });
      const msg = res.details
        ? `Live IndiaMART Balance: ${res.details.indiaBalance} India / ${res.details.exportBalance} Export (Wk Lapsable: ${res.details.weeklyLapsable})`
        : res.message ?? 'Credits refreshed';
      setActionMsg(msg);
      appendLog(msg);
      await leadSync.refreshMetadata();
    } catch (e) {
      setActionMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function pollLiveIndiaMart() {
    setActionMsg(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        fetchedCount: number;
        processedCount?: number;
        message: string;
      }>('/api/autopick/poll-live', { method: 'POST' });
      setActionMsg(res.message);
      appendLog(res.message);
      await Promise.all([leadSync.pollLiveCursors(), leadSync.refreshMetadata()]);
    } catch (e) {
      setActionMsg(e instanceof Error ? e.message : String(e));
    }
  }

  async function simulateLead() {
    setActionMsg(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        lead: { title?: string; ETO_OFR_TITLE?: string };
        pushedToGateway: boolean;
        localOutcome?: string;
      }>('/api/dev/simulate-lead', { method: 'POST', body: {} });
      const title = res.lead?.ETO_OFR_TITLE ?? res.lead?.title ?? 'Sample BuyLead';
      const msg = res.pushedToGateway
        ? `Pushed "${title}" to leadbridge-gateway over Yamux`
        : `Simulated "${title}" locally (${res.localOutcome ?? 'processed'})`;
      setActionMsg(msg);
      appendLog(msg);
      await Promise.all([leadSync.pollLiveCursors(), leadSync.refreshMetadata()]);
    } catch (e) {
      setActionMsg(e instanceof Error ? e.message : String(e));
    }
  }

  async function markLead(id: string, status: 'interested' | 'manual') {
    await apiRequest(`/api/autopick/leads/${encodeURIComponent(id)}/mark`, {
      method: 'POST',
      body: { status },
    });
    appendLog(`Marked lead ${id} as ${status}`);
    await Promise.all([leadSync.pollLiveCursors(), leadSync.refreshMetadata()]);
  }

  async function toggleSubscriptionDemo() {
    const nextStatus = me?.subscription_status === 'active' ? 'inactive' : 'active';
    await apiRequest('/api/dev/subscription-state', {
      method: 'POST',
      body: { status: nextStatus },
    });
    await checkSession();
    await leadSync.refreshMetadata().catch(() => {});
  }

  async function refreshSubscription() {
    setBusy(true);
    try {
      const res = await apiRequest<{ subscription_status: string; plan: string }>(
        '/api/auth/refresh-subscription',
        { method: 'POST' }
      );
      await checkSession();
      if (res.subscription_status === 'active') {
        await leadSync.refreshMetadata().catch(() => {});
        setActionMsg(`Plan active (${res.plan}) — LeadBridge unlocked.`);
      } else {
        setActionMsg(
          `Subscription still ${res.subscription_status} for UID ${me?.user.uid ?? me?.user.id}.`
        );
      }
    } catch (e) {
      setActionMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout() {
    await apiRequest('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setAuthed(false);
    setMe(null);
  }

  if (!authChecked) {
    return <div className="loading-screen">Initializing LeadBridge workspace...</div>;
  }

  if (!authed) {
    return (
      <LoginPage
        unactivatedNotice={unactivatedNotice}
        onDismissNotice={() => setUnactivatedNotice(null)}
        onSuccess={() => {
          setUnactivatedNotice(null);
          void checkSession();
        }}
      />
    );
  }

  return (
    <div className="lb-root">
      <CockpitHeader
        userEmail={me?.user.email ?? ''}
        userName={me?.user.name ?? ''}
        account={leadSync.account}
        safeDryRun={leadSync.counters?.safeDryRun ?? true}
        telemetry={telemetry}
        theme={theme}
        subscriptionInactive={me?.subscription_status !== 'active'}
        demoToolsEnabled={Boolean(me?.demoToolsEnabled)}
        updater={updater}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onOpenConnect={() => setConnectOpen(true)}
        onOpenProfileModal={(section) => setProfileModal({ open: true, section })}
        onToggleSubscriptionDemo={() => void toggleSubscriptionDemo()}
        onLogout={() => void handleLogout()}
      />

      <main className="lb-main">
        {updater.status === 'available' && updater.availableVersion && (
          <div className="banner ok row-between">
            <span>
              <strong>Update Ready:</strong> LeadBridge v{updater.availableVersion} is available (you
              have v{updater.currentVersion}).
            </span>
            <button className="btn primary tiny" onClick={() => void installUpdate()}>
              Download &amp; Restart
            </button>
          </div>
        )}

        {subscriptionNotice && (
          <div className="banner error row-between">
            <span className="row-gap">
              <AlertTriangle size={16} />
              <span>
                <strong>Subscription Inactive:</strong> Account UID{' '}
                <code>{me?.user.uid ?? me?.user.id}</code> is awaiting activation.
              </span>
            </span>
            <div className="row-gap">
              <button
                className="btn secondary tiny"
                disabled={busy}
                onClick={() => void refreshSubscription()}
              >
                Refresh Plan Status
              </button>
              {me?.demoToolsEnabled && (
                <button
                  className="btn ghost tiny"
                  onClick={() => void toggleSubscriptionDemo()}
                >
                  Restore Active Plan
                </button>
              )}
            </div>
          </div>
        )}

        {me?.lead_capture_paused && (
          <div className="banner info">
            <strong>Lead Capture Paused:</strong> Automatic and live lead capture is currently paused by Admin.
          </div>
        )}

        {Boolean(me?.subscription_lead_limit && me.subscription_lead_limit > 0 && (me.leadStats?.remainingSubscriptionLeads ?? 1) <= 0) && (
          <div className="banner error">
            <strong>Subscription Quota Reached:</strong> You have used {me?.leadStats?.leadsSubscription ?? 0} / {me?.subscription_lead_limit} leads in your current plan.
          </div>
        )}

        {actionMsg && (
          <div className="banner info row-between">
            <span>{actionMsg}</span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss"
              onClick={() => setActionMsg(null)}
            >
              <X size={14} />
            </button>
          </div>
        )}

        {view === 'dashboard' && (
          <div className="lb-grid">
            <div className="lb-left-col">
              <AutopilotDialCard
                behavior={leadSync.behavior}
                counters={leadSync.counters}
                busy={busy}
                onToggleRun={() => void handleToggleRun()}
                onChangeMode={(m) => void handleChangeMode(m)}
                onRefreshCredits={() => void refreshCredits()}
              />
              <StatusAndCounters
                account={leadSync.account}
                pipeStatus={pipeStatus}
                pipeError={pipeError}
                connectingGateway={busy}
                inTauri={inTauri}
                counters={leadSync.counters}
                days={leadSync.days}
                behavior={leadSync.behavior}
                onOpenConnect={() => setConnectOpen(true)}
                onPollLive={() => void pollLiveIndiaMart()}
                onConnectGateway={() => void handleConnectGateway()}
                onOpenGatewayView={() => setView('gateway')}
                onSaveBehavior={async (patch) => {
                  await leadSync.saveBehavior(patch);
                  appendLog('Saved behavior targets and filter bypasses');
                }}
              />
            </div>

            <LeadMonitorPanel
              leads={leadSync.leads}
              telemetry={telemetry}
              activityLogs={activityLogs}
              onMarkLead={markLead}
              onSimulateLead={me?.demoToolsEnabled ? () => void simulateLead() : undefined}
              onPollLive={() => void pollLiveIndiaMart()}
            />
          </div>
        )}

        {view === 'preferences' && (
          <PreferencesView
            accountId={me?.imAccountId ?? null}
            settingsRevision={settingsRevision}
            filtersLocked={Boolean(me?.filters_locked)}
            onSaved={() => {
              void leadSync.refreshMetadata();
              appendLog('Filter rules saved & pushed (ToDevice::Settings)');
            }}
          />
        )}

        {view === 'autoreply' && (
          <AutoReplyView
            autoreply={leadSync.autoreply}
            accountName={leadSync.account?.account_name}
            onSave={async (next) => {
              await leadSync.saveAutoreply(next);
              appendLog('Saved Auto-Reply responder rules');
            }}
          />
        )}

        {view === 'history' && (
          <HistoryView
            leads={leadSync.leads}
            onMarkLead={markLead}
            onPollLive={() => void pollLiveIndiaMart()}
          />
        )}

        {view === 'gateway' && (
          <div className="stack">
            <GatewayCard
              pipeStatus={pipeStatus}
              pipeError={pipeError}
              onRefresh={refreshPipe}
              onConsentAndConnect={handleConnectGateway}
            />
            <TunnelInspector pipeStatus={pipeStatus} telemetry={telemetry} />
          </div>
        )}
      </main>

      <nav className="lb-bottom-nav" aria-label="Primary Workspace Navigation">
        {(
          [
            ['dashboard', 'Dashboard', LayoutDashboard],
            ['preferences', 'Preferences', Sliders],
            ['autoreply', 'AutoReply', MessageSquareReply],
            ['history', 'History', History],
            ['gateway', 'Gateway', Cpu],
          ] as Array<[CockpitView, string, typeof LayoutDashboard]>
        ).map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            className={`lb-bottom-nav-item ${view === key ? 'active' : ''}`}
            onClick={() => setView(key)}
          >
            <Icon size={15} />
            <span>{label}</span>
          </button>
        ))}
      </nav>

      <ConnectIndiaMartModal
        open={connectOpen}
        onClose={() => setConnectOpen(false)}
        onConnected={() => {
          void checkSession();
          void leadSync.refreshMetadata();
          if (inTauri && pipeStatus?.status?.paired) {
            void tauriCommands
              .gatewaySync()
              .then(() => refreshPipe())
              .catch(() => {});
          }
          appendLog('Synced IndiaMART seller cookies & verified GLID');
        }}
      />

      <ProfileModalView
        open={profileModal.open}
        initialSection={profileModal.section}
        user={me?.user ?? null}
        account={leadSync.account}
        subscriptions={leadSync.subscriptions}
        subscriptionStatus={me?.subscription_status ?? 'active'}
        plan={me?.plan}
        subscriptionDuration={me?.subscription_duration}
        subscriptionExpiresAt={me?.subscription_expires_at}
        subscriptionLeadLimit={me?.subscription_lead_limit}
        dailyLeadLimit={me?.daily_lead_limit}
        leadCapturePaused={me?.lead_capture_paused}
        filtersLocked={me?.filters_locked}
        leadStats={me?.leadStats}
        demoToolsEnabled={Boolean(me?.demoToolsEnabled)}
        updater={updater}
        onCheckUpdates={() => checkForUpdates({ manual: true })}
        onInstallUpdate={installUpdate}
        onRefreshSubscription={refreshSubscription}
        onClose={() => setProfileModal((p) => ({ ...p, open: false }))}
        onToggleSubscriptionDemo={toggleSubscriptionDemo}
      />
    </div>
  );
}
