import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type { TelemetrySnapshot } from '../hooks/useSocket';
import type { LeadItem } from '../lib/db';

type FeedTab = 'all' | 'picked' | 'rejected' | 'failed' | 'manual' | 'interested' | 'logs';

interface LeadMonitorPanelProps {
  leads: LeadItem[];
  telemetry: TelemetrySnapshot;
  activityLogs: Array<{ id: string; ts: string; text: string }>;
  onMarkLead: (id: string, status: 'interested' | 'manual') => Promise<void>;
  onSimulateLead?: () => void;
  onPollLive: () => void;
}

export function LeadMonitorPanel({
  leads,
  telemetry,
  activityLogs,
  onMarkLead,
  onSimulateLead,
  onPollLive,
}: LeadMonitorPanelProps) {
  const [feedTab, setFeedTab] = useState<FeedTab>('all');
  const [dayFilter, setDayFilter] = useState<string>('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const dayFiltered = useMemo(() => {
    if (!dayFilter) return leads;
    return leads.filter((l) => l.created_at.slice(0, 10) === dayFilter);
  }, [leads, dayFilter]);

  const counts = useMemo(() => {
    return {
      all: dayFiltered.length,
      picked: dayFiltered.filter((l) => l.status === 'bought' || l.status === 'dry_run').length,
      rejected: dayFiltered.filter((l) => l.status === 'rejected').length,
      failed: dayFiltered.filter((l) => l.status === 'failed').length,
      manual: dayFiltered.filter((l) => l.status === 'manual').length,
      interested: dayFiltered.filter((l) => l.status === 'interested').length,
    };
  }, [dayFiltered]);

  const visibleLeads = useMemo(() => {
    switch (feedTab) {
      case 'picked':
        return dayFiltered.filter((l) => l.status === 'bought' || l.status === 'dry_run');
      case 'rejected':
        return dayFiltered.filter((l) => l.status === 'rejected');
      case 'failed':
        return dayFiltered.filter((l) => l.status === 'failed');
      case 'manual':
        return dayFiltered.filter((l) => l.status === 'manual');
      case 'interested':
        return dayFiltered.filter((l) => l.status === 'interested');
      default:
        return dayFiltered;
    }
  }, [dayFiltered, feedTab]);

  function downloadCsv() {
    const headers = [
      'Offer ID',
      'Title',
      'Category',
      'Country',
      'Status',
      'Mobile Verified',
      'Email Verified',
      'WhatsApp',
      'Created At',
    ];
    const escape = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = visibleLeads.map((l) =>
      [
        l.ofr_id,
        l.title,
        l.mcat_name,
        l.country,
        l.status,
        l.mob_verified ? 'Yes' : 'No',
        l.email_verified ? 'Yes' : 'No',
        l.whatsapp_active ? 'Yes' : 'No',
        l.created_at,
      ]
        .map(escape)
        .join(',')
    );
    const csv = [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `leadbridge-leads-${dayFilter || 'all'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <aside className="lb-feed-card">
      <div className="lb-feed-header">
        <div className="lb-feed-title-row">
          <div className="row-gap">
            <span className="lb-feed-title">Lead Monitor</span>
            <span
              className={`pill ${telemetry.socketConnected ? 'ok' : 'warn'}`}
              title="Streams real-time IndiaMART XMPP BuyLead pushes plus adaptive background HTTP sync via Socket.IO"
            >
              {telemetry.socketConnected ? 'Auto-Sync Live' : 'Connecting...'}
            </span>
          </div>
          <div className="row-gap">
            <input
              type="date"
              value={dayFilter}
              onChange={(e) => setDayFilter(e.target.value)}
              className="tiny"
              style={{
                background: 'var(--lb-elevated)',
                border: '1px solid var(--lb-border)',
                color: 'var(--lb-text)',
                borderRadius: 6,
                padding: '3px 6px',
              }}
              aria-label="Pick a day"
            />
            {dayFilter && (
              <button className="btn ghost tiny" onClick={() => setDayFilter('')}>
                Today
              </button>
            )}
          </div>
        </div>

        <div className="lb-feed-badges">
          <span className="pill info">Total: {counts.all}</span>
          <span className="pill ok">Picked: {counts.picked}</span>
          <span className="pill error">No match: {counts.rejected}</span>
          {counts.failed > 0 && <span className="pill warn">Failed: {counts.failed}</span>}
        </div>

        <div className="lb-feed-tabs">
          {(
            [
              ['all', 'All', counts.all],
              ['picked', 'Picked', counts.picked],
              ['rejected', 'No match', counts.rejected],
              ['failed', 'Failed', counts.failed],
              ['interested', 'Interested', counts.interested],
              ['manual', 'Manual', counts.manual],
              ['logs', 'Logs', activityLogs.length],
            ] as Array<[FeedTab, string, number]>
          ).map(([key, label, cnt]) => (
            <button
              key={key}
              className={`lb-feed-tab ${feedTab === key ? 'active' : ''}`}
              onClick={() => setFeedTab(key)}
            >
              <span>{label}</span>
              <span className="lb-feed-tab-count">{cnt}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="lb-feed-list">
        {feedTab === 'logs' ? (
          activityLogs.length === 0 ? (
            <div className="muted tiny" style={{ padding: 16, textAlign: 'center' }}>
              {telemetry.lastLog}
            </div>
          ) : (
            activityLogs.map((item) => (
              <div key={item.id} className="lb-log-item">
                <span className="lb-log-dot" />
                <div style={{ flex: 1 }}>
                  <div>{item.text}</div>
                  <div className="muted tiny">{new Date(item.ts).toLocaleTimeString()}</div>
                </div>
              </div>
            ))
          )
        ) : visibleLeads.length === 0 ? (
          <div className="muted tiny" style={{ padding: 28, textAlign: 'center' }}>
            Listening automatically for fresh IndiaMART leads — or click <strong>Fetch Live</strong>{' '}
            or <strong>Simulate</strong> below.
          </div>
        ) : (
          visibleLeads.map((lead) => {
            const open = expandedId === lead.id;
            const badgeClass =
              lead.status === 'bought' || lead.status === 'dry_run'
                ? 'ok'
                : lead.status === 'rejected' || lead.status === 'failed'
                  ? 'error'
                  : lead.status === 'interested'
                    ? 'warn'
                    : 'info';

            return (
              <div key={lead.id} className="lb-lead-item">
                <div
                  className="lb-lead-top"
                  onClick={() => setExpandedId(open ? null : lead.id)}
                >
                  <div className="lb-lead-avatar">
                    {(lead.country || 'IN').slice(0, 2).toUpperCase()}
                  </div>
                  <div className="lb-lead-info">
                    <div className="lb-lead-name">{lead.title}</div>
                    <div className="lb-lead-sub">
                      {lead.mcat_name || 'BuyLead'} · {lead.country || 'India'}
                      {lead.status === 'failed' && lead.rejection_reason
                        ? ` · ${lead.rejection_reason}`
                        : ''}
                    </div>
                  </div>
                  <div className="lb-lead-right">
                    <span className={`pill ${badgeClass}`}>{lead.status}</span>
                    <span className="lb-lead-time row-gap">
                      {new Date(lead.created_at).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                      {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    </span>
                  </div>
                </div>

                {open && (
                  <div className="lb-lead-details">
                    <div className="muted">
                      Offer <span className="mono">{lead.ofr_id}</span>
                      {lead.description ? ` — ${lead.description}` : ''}
                    </div>
                    <div className="lb-lead-chips">
                      {(() => {
                        const hasMobile =
                          Boolean(lead.mob_verified) ||
                          lead.lead_type === '1' ||
                          lead.lead_type === '3';
                        const hasEmail =
                          Boolean(lead.email_verified) ||
                          lead.lead_type === '2' ||
                          lead.lead_type === '3';
                        return (
                          <>
                            <span className="lb-lead-chip">
                              Mobile: {hasMobile ? 'Yes' : 'No'}
                            </span>
                            <span className="lb-lead-chip">
                              Email: {hasEmail ? 'Yes' : 'No'}
                            </span>
                          </>
                        );
                      })()}
                      <span className="lb-lead-chip">
                        WhatsApp: {lead.whatsapp_active ? 'Active' : 'No'}
                      </span>
                      {lead.matched_keyword && (
                        <span className="lb-lead-chip">Match: {lead.matched_keyword}</span>
                      )}
                      {lead.rejection_reason && (
                        <span className="lb-lead-chip text-err">
                          Reason: {lead.rejection_reason}
                        </span>
                      )}
                    </div>
                    {lead.buyer_name && (
                      <div className="text-ok">
                        Buyer: {lead.buyer_name} ({lead.buyer_mobile ?? 'N/A'})
                      </div>
                    )}
                    <div className="btn-row">
                      <button
                        className="btn ghost tiny"
                        onClick={() => void onMarkLead(lead.id, 'interested')}
                      >
                        Mark Interested
                      </button>
                      <button
                        className="btn ghost tiny"
                        onClick={() => void onMarkLead(lead.id, 'manual')}
                      >
                        Mark Manual
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <div className="lb-feed-footer">
        <div className="btn-row">
          <button className="btn primary tiny" onClick={onPollLive}>
            <RefreshCw size={12} /> Fetch Live
          </button>
          {onSimulateLead && (
            <button className="btn secondary tiny" onClick={onSimulateLead}>
              <Sparkles size={12} /> Simulate
            </button>
          )}
        </div>
        <button className="btn ghost tiny" onClick={downloadCsv} disabled={visibleLeads.length === 0}>
          <Download size={12} /> Export CSV
        </button>
      </div>
    </aside>
  );
}
