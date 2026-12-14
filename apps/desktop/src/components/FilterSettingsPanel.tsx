import React, { useEffect, useState } from 'react';
import { Save } from 'lucide-react';
import { apiRequest } from '../lib/api';

interface FilterSettingsForm {
  keywords: string[];
  negative_keywords: string[];
  countries: string[];
  matching_type: 'any' | 'all' | 'exact';
  mobile_required: boolean;
  phone_filter?: 'any' | 'available' | 'verified';
  recent_feed_mode?: 'all' | 'recommended';
  catalog_view?: boolean;
  email_required: boolean;
  whatsapp_required: boolean;
  max_lead_age_minutes: number | null;
  live_buy_enabled: boolean;
}

export function FilterSettingsPanel({ onSaved }: { onSaved: () => void }) {
  const [form, setForm] = useState<FilterSettingsForm | null>(null);
  const [kwText, setKwText] = useState('');
  const [negText, setNegText] = useState('');
  const [countryText, setCountryText] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    apiRequest<{ settings: FilterSettingsForm }>('/api/autopick/settings')
      .then((res) => {
        setForm(res.settings);
        setKwText((res.settings.keywords ?? []).join(', '));
        setNegText((res.settings.negative_keywords ?? []).join(', '));
        setCountryText((res.settings.countries ?? []).join(', '));
      })
      .catch((e) => setErr(String(e)));
  }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!form) return;
    setMsg(null);
    setErr(null);
    const splitCsv = (s: string) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
    try {
      await apiRequest('/api/autopick/settings', {
        method: 'PUT',
        body: {
          settings: {
            ...form,
            keywords: splitCsv(kwText),
            negative_keywords: splitCsv(negText),
            countries: splitCsv(countryText),
          },
        },
      });
      setMsg('Filter settings saved and pushed via ToDevice::Settings');
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  if (!form) {
    return <div className="card muted">Loading filter rules...</div>;
  }

  return (
    <form className="card stack" onSubmit={save}>
      <div className="row-between">
        <div>
          <h3>On-Device Filter Rules (ToDevice::Settings)</h3>
          <p className="muted tiny">
            Evaluated locally by <code>leadbridge-gateway</code> inside <code>OpenFrame::Proc</code>
          </p>
        </div>
        <button className="btn primary" type="submit">
          <Save size={15} /> Save &amp; Push Rules
        </button>
      </div>

      {msg && <div className="banner ok">{msg}</div>}
      {err && <div className="banner error">{err}</div>}

      <div className="form-grid">
        <label className="field">
          <span>Include Keywords (comma-separated)</span>
          <input value={kwText} onChange={(e) => setKwText(e.target.value)} />
        </label>
        <label className="field">
          <span>Negative Keywords (comma-separated)</span>
          <input value={negText} onChange={(e) => setNegText(e.target.value)} />
        </label>
        <label className="field">
          <span>Allowed Countries (empty = all)</span>
          <input value={countryText} onChange={(e) => setCountryText(e.target.value)} />
        </label>
        <label className="field">
          <span>Matching Type</span>
          <select
            value={form.matching_type}
            onChange={(e) =>
              setForm({ ...form, matching_type: e.target.value as FilterSettingsForm['matching_type'] })
            }
          >
            <option value="any">Any keyword</option>
            <option value="all">All keywords</option>
            <option value="exact">Exact match</option>
          </select>
        </label>
        <label className="field">
          <span>Max Lead Age (minutes)</span>
          <input
            type="number"
            value={form.max_lead_age_minutes ?? 120}
            onChange={(e) =>
              setForm({ ...form, max_lead_age_minutes: Number(e.target.value) || null })
            }
          />
        </label>
      </div>

      <div className="checks-row">
        <label className="field">
          <span>Phone Requirement</span>
          <select
            value={form.phone_filter ?? (form.mobile_required ? 'available' : 'any')}
            onChange={(e) => {
              const nextPhone = e.target.value as 'any' | 'available' | 'verified';
              setForm({
                ...form,
                phone_filter: nextPhone,
                mobile_required: nextPhone !== 'any',
              });
            }}
          >
            <option value="available">Available or Verified</option>
            <option value="verified">OTP Verified Only</option>
            <option value="any">Any (Email-only OK)</option>
          </select>
        </label>
        <label className="field">
          <span>Recent Feed Scope</span>
          <select
            value={form.recent_feed_mode ?? 'all'}
            onChange={(e) =>
              setForm({
                ...form,
                recent_feed_mode: e.target.value as 'all' | 'recommended',
              })
            }
          >
            <option value="all">All Locations + Export + Catalog</option>
            <option value="recommended">Recommended Only</option>
          </select>
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={form.catalog_view !== false}
            onChange={(e) => setForm({ ...form, catalog_view: e.target.checked })}
          />
          <span>Include Catalog Views</span>
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={form.email_required}
            onChange={(e) => setForm({ ...form, email_required: e.target.checked })}
          />
          <span>Email Verified Required</span>
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={form.whatsapp_required}
            onChange={(e) => setForm({ ...form, whatsapp_required: e.target.checked })}
          />
          <span>WhatsApp Active Required</span>
        </label>
        <label className="checkbox-label warn-text">
          <input
            type="checkbox"
            checked={form.live_buy_enabled}
            onChange={(e) => setForm({ ...form, live_buy_enabled: e.target.checked })}
          />
          <span>Enable Live Auto-Buy (requires SAFE_DRY_RUN=0 as well)</span>
        </label>
      </div>
    </form>
  );
}
