import React, { useMemo, useState } from 'react';
import { Download, RefreshCw, Search } from 'lucide-react';
import type { LeadItem } from '../lib/db';

interface HistoryViewProps {
  leads: LeadItem[];
  onMarkLead: (id: string, status: 'interested' | 'manual') => Promise<void>;
  onPollLive: () => void;
}

const STATUS_OPTIONS = ['all', 'bought', 'dry_run', 'failed', 'rejected', 'interested', 'manual'] as const;

export function HistoryView({ leads, onMarkLead, onPollLive }: HistoryViewProps) {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<(typeof STATUS_OPTIONS)[number]>('all');
  const [day, setDay] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return leads.filter((l) => {
      if (status !== 'all' && l.status !== status) return false;
      if (day && l.created_at.slice(0, 10) !== day) return false;
      if (!q) return true;
      return (
        l.title.toLowerCase().includes(q) ||
        l.mcat_name.toLowerCase().includes(q) ||
        l.country.toLowerCase().includes(q) ||
        l.ofr_id.toLowerCase().includes(q) ||
        (l.matched_keyword ?? '').toLowerCase().includes(q) ||
        (l.buyer_name ?? '').toLowerCase().includes(q)
      );
    });
  }, [leads, query, status, day]);

  function exportCsv() {
    const headers = [
      'Offer ID',
      'Title',
      'Category',
      'Country',
      'Status',
      'Keyword',
      'Rejection Reason',
      'Buyer',
      'Created At',
    ];
    const escape = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = filtered.map((l) =>
      [
        l.ofr_id,
        l.title,
        l.mcat_name,
        l.country,
        l.status,
        l.matched_keyword ?? '',
        l.rejection_reason ?? '',
        l.buyer_name ?? '',
        l.created_at,
      ]
        .map(escape)
        .join(',')
    );
    const blob = new Blob([[headers.join(','), ...rows].join('\n')], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `leadbridge-history-${status}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="lb-card stack">
      <div className="row-between">
        <div>
          <h3>Lead History Archive</h3>
          <p className="muted tiny">
            Cached locally in Dexie IndexedDB (`LeadBridgeDB.leads`) — {filtered.length} matching records
          </p>
        </div>

        <div className="btn-row">
          <button className="btn secondary tiny" onClick={onPollLive}>
            <RefreshCw size={12} /> Sync Latest
          </button>
          <button className="btn ghost tiny" onClick={exportCsv} disabled={filtered.length === 0}>
            <Download size={12} /> Export CSV
          </button>
        </div>
      </div>

      <div className="row-between">
        <div className="row-gap" style={{ flex: 1, minWidth: 220 }}>
          <Search size={14} className="muted" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search title, category, offer ID, country, keyword..."
            style={{ width: '100%' }}
          />
        </div>

        <div className="row-gap">
          <input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
          {day && (
            <button className="btn ghost tiny" onClick={() => setDay('')}>
              Clear date
            </button>
          )}
        </div>
      </div>

      <div className="lb-feed-tabs">
        {STATUS_OPTIONS.map((st) => (
          <button
            key={st}
            type="button"
            className={`lb-feed-tab ${status === st ? 'active' : ''}`}
            onClick={() => setStatus(st)}
          >
            {st}
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className="section-box muted">
          No archived leads match the current search filter.
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Offer ID</th>
                <th>Lead Title &amp; Metadata</th>
                <th>Country</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((lead) => (
                <tr key={lead.id}>
                  <td className="mono tiny">{new Date(lead.created_at).toLocaleString()}</td>
                  <td className="mono tiny">{lead.ofr_id}</td>
                  <td>
                    <div style={{ fontWeight: 600 }}>{lead.title}</div>
                    <div className="tiny muted">
                      {lead.mcat_name || 'BuyLead'}
                      {lead.matched_keyword ? ` · match: ${lead.matched_keyword}` : ''}
                    </div>
                    {lead.rejection_reason && (
                      <div className="tiny text-err">{lead.rejection_reason}</div>
                    )}
                    <details className="raw-details">
                      <summary className="tiny muted">Raw ETO_OFR JSON</summary>
                      <pre className="tiny">{lead.raw_json}</pre>
                    </details>
                  </td>
                  <td>{lead.country || 'India'}</td>
                  <td>
                    <span
                      className={`pill ${
                        lead.status === 'bought' || lead.status === 'dry_run'
                          ? 'ok'
                          : lead.status === 'rejected' || lead.status === 'failed'
                            ? 'error'
                            : 'info'
                      }`}
                    >
                      {lead.status}
                    </span>
                  </td>
                  <td>
                    <div className="btn-row">
                      <button
                        className="btn ghost tiny"
                        onClick={() => void onMarkLead(lead.id, 'interested')}
                      >
                        Interested
                      </button>
                      <button
                        className="btn ghost tiny"
                        onClick={() => void onMarkLead(lead.id, 'manual')}
                      >
                        Manual
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
