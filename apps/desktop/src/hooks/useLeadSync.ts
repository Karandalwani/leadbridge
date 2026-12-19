/**
 * Cursor-based 15-second live polling + bounded paginated history backfill into `LeadBridgeDB.leads`.
 */
import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../lib/api';
import {
  appDb,
  getStoredCursors,
  upsertLeadsWithCursors,
  type LeadItem,
} from '../lib/db';

export interface BalanceDetails {
  indiaBalance?: number;
  yearlyLapsable?: number;
  weeklyLapsable?: number;
  weeklyAllocated?: number;
  weeklyConsumed?: number;
  dailyBonus?: number;
  dailyAllocated?: number;
  weeklyLapseDate?: string | null;
  exportBalance?: number;
  hostingExpAvailable?: number;
  weeklyExpAvailable?: number;
  weeklyExpAllotted?: number;
  weeklyExpDate?: string | null;
  priorityAvailable?: number;
  updatedAt?: string;
}

export interface AccountSummary {
  id: string;
  glid: string;
  account_name: string;
  owner_name: string;
  status: string;
  balance: number;
  exportBalance?: number;
  weekly_balance_lapsable: number;
  clicks_done: number;
  click_limit: number;
  balanceDetails?: BalanceDetails;
  last_verified_at: string;
  settings: Record<string, unknown>;
}

export interface CountersSummary {
  counts: Record<string, number>;
  clicks_done: number;
  click_limit: number;
  balance: number;
  exportBalance?: number;
  weeklyLapsable?: number;
  balanceDetails?: BalanceDetails | null;
  safeDryRun: boolean;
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
}

export interface DaySummary {
  day: string;
  total: number;
  bought: number;
  dry_run: number;
  rejected: number;
}

export interface BehaviorConfig {
  autopilotRunning: boolean;
  mode: 'auto' | 'manual';
  dailyLimit: number;
  weeklyTarget: number;
  allowNonLapsable: boolean;
  skipSunday: boolean;
  skipQuantityFilter: boolean;
  skipKeywordLimit: boolean;
  skipCountryLimit: boolean;
  skipContactFilter: boolean;
}

export interface AutoReplyConfig {
  buyLeadsEnabled: boolean;
  enquiriesEnabled: boolean;
  repeatEnquiries: boolean;
  buyLeadMessage: string;
  enquiryMessage: string;
}

export const DEFAULT_BEHAVIOR_CONFIG: BehaviorConfig = {
  autopilotRunning: false,
  mode: 'auto',
  dailyLimit: 10,
  weeklyTarget: 25,
  allowNonLapsable: true,
  skipSunday: false,
  skipQuantityFilter: false,
  skipKeywordLimit: false,
  skipCountryLimit: false,
  skipContactFilter: false,
};

export const DEFAULT_AUTOREPLY_CONFIG: AutoReplyConfig = {
  buyLeadsEnabled: true,
  enquiriesEnabled: false,
  repeatEnquiries: false,
  buyLeadMessage:
    'Thank you for your requirement on IndiaMART. We are a verified supplier and can share pricing, GST invoice, and dispatch timelines right away.',
  enquiryMessage:
    'Hello! Thanks for reaching out. Please share required quantity and delivery location for our best quote.',
};

export function useLeadSync(enabled: boolean, accountScope: string | null) {
  const [leads, setLeads] = useState<LeadItem[]>([]);
  const [account, setAccount] = useState<AccountSummary | null>(null);
  const [counters, setCounters] = useState<CountersSummary | null>(null);
  const [days, setDays] = useState<DaySummary[]>([]);
  const [subscriptions, setSubscriptions] = useState<unknown[]>([]);
  const [behavior, setBehavior] = useState<BehaviorConfig>(DEFAULT_BEHAVIOR_CONFIG);
  const [autoreply, setAutoreply] = useState<AutoReplyConfig>(DEFAULT_AUTOREPLY_CONFIG);
  const [syncing, setSyncing] = useState(false);

  const reloadLocalLeads = useCallback(async () => {
    const all = await appDb.leads.orderBy('cursor_a').reverse().toArray();
    setLeads(accountScope ? all.filter((l) => l.account_id === accountScope) : all);
  }, [accountScope]);

  const refreshMetadata = useCallback(async () => {
    if (!enabled) return;
    const [acctRes, cntRes, dayRes, subRes, behRes, arRes] = await Promise.all([
      apiRequest<{ connected: boolean; account: AccountSummary | null }>('/api/autopick/account-details'),
      apiRequest<CountersSummary>('/api/autopick/counters'),
      apiRequest<{ days: DaySummary[] }>('/api/autopick/leads-by-day'),
      apiRequest<{ subscriptions: unknown[] }>('/api/indiamart/subscriptions'),
      apiRequest<{ behavior: BehaviorConfig }>('/api/autopick/behavior'),
      apiRequest<{ autoreply: AutoReplyConfig }>('/api/autopick/autoreply'),
    ]);
    setAccount(acctRes.account);
    setCounters(cntRes);
    setDays(dayRes.days ?? []);
    setSubscriptions(subRes.subscriptions ?? []);
    if (behRes.behavior) setBehavior(behRes.behavior);
    if (arRes.autoreply) setAutoreply(arRes.autoreply);
  }, [enabled]);

  const toggleAutopilot = useCallback(
    async (params: { running?: boolean; mode?: 'auto' | 'manual' }) => {
      const res = await apiRequest<{ ok: boolean; behavior: BehaviorConfig }>(
        '/api/autopick/autopilot',
        { method: 'POST', body: params }
      );
      if (res.behavior) setBehavior(res.behavior);
      return res.behavior;
    },
    []
  );

  const saveBehavior = useCallback(
    async (patch: Partial<BehaviorConfig>) => {
      const merged = { ...behavior, ...patch };
      const res = await apiRequest<{ ok: boolean; behavior: BehaviorConfig }>(
        '/api/autopick/behavior',
        { method: 'PUT', body: { behavior: merged } }
      );
      if (res.behavior) setBehavior(res.behavior);
      return res.behavior;
    },
    [behavior]
  );

  const saveAutoreply = useCallback(async (next: AutoReplyConfig) => {
    const res = await apiRequest<{ ok: boolean; autoreply: AutoReplyConfig }>(
      '/api/autopick/autoreply',
      { method: 'PUT', body: { autoreply: next } }
    );
    if (res.autoreply) setAutoreply(res.autoreply);
    return res.autoreply;
  }, []);

  const pollLiveCursors = useCallback(async () => {
    if (!enabled) return;
    const scope = accountScope ?? 'default';
    for (let page = 0; page < 200; page++) {
      const { cursorA, cursorB } = await getStoredCursors(appDb, scope);
      const res = await apiRequest<{
        leads: LeadItem[];
        lastCursorA: number;
        lastCursorB: number;
      }>(`/api/autopick/live-leads?lastCursorA=${cursorA}&lastCursorB=${cursorB}`);
      const batch = res.leads ?? [];
      await upsertLeadsWithCursors(appDb, scope, batch, res.lastCursorA, res.lastCursorB);
      if (batch.length < 100) break;
    }
    await reloadLocalLeads();
  }, [enabled, accountScope, reloadLocalLeads]);

  const backfillHistory = useCallback(async () => {
    if (!enabled) return;
    setSyncing(true);
    try {
      const scope = accountScope ?? 'default';
      for (let page = 1; page <= 4; page++) {
        const res = await apiRequest<{ leads: LeadItem[]; hasMore: boolean }>(
          `/api/autopick/lead-history?page=${page}&limit=25`
        );
        if (res.leads?.length) {
          await upsertLeadsWithCursors(appDb, scope, res.leads);
        }
        if (!res.hasMore) break;
      }
      await reloadLocalLeads();
    } finally {
      setSyncing(false);
    }
  }, [enabled, accountScope, reloadLocalLeads]);

  useEffect(() => {
    if (!enabled) return;
    void reloadLocalLeads();
    void refreshMetadata().catch(() => {});
    void backfillHistory().catch(() => {});
    void pollLiveCursors().catch(() => {});

    const timer = setInterval(() => {
      void pollLiveCursors().catch(() => {});
      void refreshMetadata().catch(() => {});
    }, 5_000);

    return () => clearInterval(timer);
  }, [enabled, reloadLocalLeads, refreshMetadata, backfillHistory, pollLiveCursors]);

  return {
    leads,
    account,
    counters,
    days,
    subscriptions,
    behavior,
    autoreply,
    syncing,
    reloadLocalLeads,
    refreshMetadata,
    pollLiveCursors,
    toggleAutopilot,
    saveBehavior,
    saveAutoreply,
  };
}
