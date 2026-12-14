import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Download, FileSpreadsheet, Plus, RotateCcw, Save, Trash2, Upload } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { extractKeywordsFromWorkbookBuffer } from '../lib/excelKeywords';

export interface FilterSettingsForm {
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

const KEYWORD_SUGGESTIONS = ['hydraulic', 'cnc', 'pump', 'valves', 'solar', 'steel'];
const COUNTRY_PRESETS = ['India', 'United States', 'United Arab Emirates', 'United Kingdom', 'Germany', 'Singapore'];

function mergeUniqueValues(existingList: string[], incomingList: string[]): { merged: string[]; addedCount: number; skippedCount: number } {
  const seen = new Set(existingList.map((x) => x.trim().toLowerCase()));
  const merged = [...existingList];
  let addedCount = 0;
  let skippedCount = 0;
  for (const raw of incomingList) {
    const token = raw.trim();
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) {
      skippedCount += 1;
      continue;
    }
    seen.add(key);
    merged.push(token);
    addedCount += 1;
  }
  return { merged, addedCount, skippedCount };
}

export function PreferencesView({
  accountId,
  settingsRevision = 0,
  filtersLocked = false,
  onSaved,
}: {
  accountId?: string | null;
  settingsRevision?: number;
  filtersLocked?: boolean;
  onSaved: () => void;
}) {
  const [form, setForm] = useState<FilterSettingsForm | null>(null);
  const [serverLocked, setServerLocked] = useState(false);
  const [kwInput, setKwInput] = useState('');
  const [negInput, setNegInput] = useState('');
  const [countryInput, setCountryInput] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [savingAuto, setSavingAuto] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const excelRef = useRef<HTMLInputElement>(null);
  const saveSeqRef = useRef(0);
  const ageTimerRef = useRef<number | null>(null);

  const locked = Boolean(filtersLocked || serverLocked);

  useEffect(() => {
    let cancelled = false;
    apiRequest<{ settings: FilterSettingsForm; filters_locked?: boolean }>('/api/autopick/settings')
      .then((res) => {
        if (!cancelled) {
          setForm(res.settings);
          setServerLocked(Boolean(res.filters_locked));
          setErr(null);
        }
      })
      .catch((e) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, settingsRevision]);

  useEffect(() => {
    return () => {
      if (ageTimerRef.current !== null) {
        window.clearTimeout(ageTimerRef.current);
      }
    };
  }, []);

  const persistForm = useCallback(
    async (nextForm: FilterSettingsForm, successMsg?: string) => {
      const seq = ++saveSeqRef.current;
      setSavingAuto(true);
      setErr(null);
      try {
        const res = await apiRequest<{ ok: boolean; settings: FilterSettingsForm }>(
          '/api/autopick/settings',
          { method: 'PUT', body: { settings: nextForm } }
        );
        if (seq === saveSeqRef.current && res.settings) {
          setForm(res.settings);
        }
        if (successMsg) {
          setMsg(successMsg);
        } else {
          setMsg('Saved automatically & pushed to gateway');
        }
        onSaved();
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === saveSeqRef.current) {
          setSavingAuto(false);
        }
      }
    },
    [onSaved]
  );

  function updateAndSave(nextForm: FilterSettingsForm, successMsg?: string) {
    if (locked) {
      setErr('Keywords and filters are controlled & locked by Admin.');
      return;
    }
    setForm(nextForm);
    void persistForm(nextForm, successMsg);
  }

  function addUniqueTokens(field: 'keywords' | 'negative_keywords' | 'countries', raw: string) {
    if (!form) return;
    const incoming = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (incoming.length === 0) return;
    const { merged, addedCount } = mergeUniqueValues(form[field], incoming);
    if (addedCount === 0) return;
    updateAndSave({ ...form, [field]: merged });
  }

  function removeToken(field: 'keywords' | 'negative_keywords' | 'countries', token: string) {
    if (!form) return;
    updateAndSave({
      ...form,
      [field]: form[field].filter((x) => x !== token),
    });
  }

  function clearTokens(field: 'keywords' | 'negative_keywords' | 'countries') {
    if (!form || form[field].length === 0) return;
    updateAndSave({ ...form, [field]: [] });
  }

  async function save(e?: React.FormEvent) {
    e?.preventDefault();
    if (!form) return;
    setBusy(true);
    setMsg(null);
    setErr(null);
    let next = form;
    if (kwInput.trim()) {
      const { merged } = mergeUniqueValues(next.keywords, kwInput.split(','));
      next = { ...next, keywords: merged };
      setKwInput('');
    }
    if (negInput.trim()) {
      const { merged } = mergeUniqueValues(next.negative_keywords, negInput.split(','));
      next = { ...next, negative_keywords: merged };
      setNegInput('');
    }
    if (countryInput.trim()) {
      const { merged } = mergeUniqueValues(next.countries, countryInput.split(','));
      next = { ...next, countries: merged };
      setCountryInput('');
    }
    setForm(next);
    try {
      await persistForm(next, 'Preferences saved and pushed to gateway via ToDevice::Settings');
    } finally {
      setBusy(false);
    }
  }

  async function resetDefaults() {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const res = await apiRequest<{ ok: boolean; settings: FilterSettingsForm }>(
        '/api/autopick/reset-preferences',
        { method: 'POST' }
      );
      setForm(res.settings);
      setMsg('Preferences restored to LeadBridge defaults');
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function exportJson() {
    if (!form) return;
    const blob = new Blob([JSON.stringify(form, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'leadbridge-preferences.json';
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleImport(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !form) return;
    try {
      const parsed = JSON.parse(await file.text()) as Partial<FilterSettingsForm>;
      const next: FilterSettingsForm = {
        ...form,
        ...(Array.isArray(parsed.keywords) ? { keywords: parsed.keywords.map(String) } : {}),
        ...(Array.isArray(parsed.negative_keywords)
          ? { negative_keywords: parsed.negative_keywords.map(String) }
          : {}),
        ...(Array.isArray(parsed.countries) ? { countries: parsed.countries.map(String) } : {}),
        ...(parsed.matching_type && ['any', 'all', 'exact'].includes(parsed.matching_type)
          ? { matching_type: parsed.matching_type }
          : {}),
        ...(typeof parsed.mobile_required === 'boolean'
          ? { mobile_required: parsed.mobile_required }
          : {}),
        ...(parsed.phone_filter && ['any', 'available', 'verified'].includes(parsed.phone_filter)
          ? {
              phone_filter: parsed.phone_filter,
              mobile_required: parsed.phone_filter !== 'any',
            }
          : {}),
        ...(parsed.recent_feed_mode && ['all', 'recommended'].includes(parsed.recent_feed_mode)
          ? { recent_feed_mode: parsed.recent_feed_mode }
          : {}),
        ...(typeof parsed.catalog_view === 'boolean'
          ? { catalog_view: parsed.catalog_view }
          : {}),
        ...(typeof parsed.email_required === 'boolean'
          ? { email_required: parsed.email_required }
          : {}),
        ...(typeof parsed.whatsapp_required === 'boolean'
          ? { whatsapp_required: parsed.whatsapp_required }
          : {}),
        ...(parsed.max_lead_age_minutes === null || typeof parsed.max_lead_age_minutes === 'number'
          ? { max_lead_age_minutes: parsed.max_lead_age_minutes }
          : {}),
      };
      setErr(null);
      updateAndSave(next, `Imported rules from ${file.name} — saved & pushed to gateway.`);
    } catch (errVal) {
      setErr(errVal instanceof Error ? errVal.message : 'Invalid JSON preferences file');
    }
  }

  async function handleExcelKeywordUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !form) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const buf = await file.arrayBuffer();
      const extracted = extractKeywordsFromWorkbookBuffer(buf);
      const { merged, addedCount, skippedCount } = mergeUniqueValues(
        form.keywords,
        extracted.keywords
      );
      const next: FilterSettingsForm = { ...form, keywords: merged };
      setForm(next);
      const summary = `Imported ${addedCount} keyword(s) from "${extracted.headerName}" column in ${file.name} (${extracted.sheetName}${skippedCount > 0 ? `, ${skippedCount} already present` : ''}) — saved & pushed to gateway.`;
      await persistForm(next, summary);
    } catch (errVal) {
      setErr(errVal instanceof Error ? errVal.message : 'Failed to extract keywords from Excel file');
    } finally {
      setBusy(false);
    }
  }

  if (!form) {
    return (
      <div className="lb-card">
        <div className="muted">Loading rule preferences...</div>
        {err && <div className="banner error">{err}</div>}
      </div>
    );
  }

  return (
    <form className="stack" onSubmit={save}>
      <div className="lb-card stack">
        <div className="row-between">
          <div>
            <h3>Lead Filter Preferences</h3>
            <p className="muted tiny">
              Auto-saved per account &amp; evaluated inside <code>leadbridge-gateway</code> (<code>OpenFrame::Proc</code>)
            </p>
          </div>

          <div className="btn-row">
            <span className={`pill ${savingAuto ? 'warn' : 'ok'}`}>
              {savingAuto ? 'Saving...' : 'Auto-Saved'}
            </span>
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={handleImport}
            />
            <button type="button" className="btn ghost tiny" onClick={() => fileRef.current?.click()}>
              <Upload size={12} /> Import JSON
            </button>
            <button type="button" className="btn ghost tiny" onClick={exportJson}>
              <Download size={12} /> Export
            </button>
            <button
              type="button"
              className="btn ghost tiny"
              disabled={busy}
              onClick={() => void resetDefaults()}
            >
              <RotateCcw size={12} /> Reset
            </button>
            <button type="submit" className="btn primary" disabled={busy || savingAuto}>
              <Save size={14} /> Save &amp; Push Rules
            </button>
          </div>
        </div>

        {locked && (
          <div className="banner info">
            <strong>Controlled by Admin:</strong> Keywords and filter preferences are currently locked and managed by your administrator.
          </div>
        )}
        {msg && <div className="banner ok">{msg}</div>}
        {err && <div className="banner error">{err}</div>}
      </div>

      <fieldset disabled={locked} className="stack" style={{ border: 'none', margin: 0, padding: 0, opacity: locked ? 0.85 : 1 }}>

      <div className="form-grid">
        <div className="lb-card stack">
          <div className="row-between">
            <div>
              <h3>Include Keywords</h3>
              <span className="tiny muted">Upload Excel (.xlsx/.xls/.csv) with column heading &ldquo;keyword&rdquo;</span>
            </div>
            <div className="btn-row">
              <input
                ref={excelRef}
                type="file"
                accept=".xlsx,.xls,.xlsm,.ods,.csv"
                style={{ display: 'none' }}
                onChange={handleExcelKeywordUpload}
              />
              <button
                type="button"
                className="btn secondary tiny"
                disabled={busy || savingAuto}
                onClick={() => excelRef.current?.click()}
              >
                <FileSpreadsheet size={12} /> Upload Excel
              </button>
              {form.keywords.length > 0 && (
                <button
                  type="button"
                  className="btn ghost tiny"
                  disabled={busy || savingAuto}
                  onClick={() => clearTokens('keywords')}
                  title="Clear all keywords"
                >
                  <Trash2 size={12} /> Clear
                </button>
              )}
              <span className="pill info">{form.keywords.length} active</span>
            </div>
          </div>
          <div className="row-gap">
            <input
              value={kwInput}
              onChange={(e) => setKwInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addUniqueTokens('keywords', kwInput);
                  setKwInput('');
                }
              }}
              placeholder="Add keyword or comma list..."
              style={{ flex: 1 }}
            />
            <button
              type="button"
              className="btn secondary tiny"
              onClick={() => {
                addUniqueTokens('keywords', kwInput);
                setKwInput('');
              }}
            >
              <Plus size={12} /> Add
            </button>
          </div>
          <div className="lb-chip-list">
            {form.keywords.length === 0 ? (
              <span className="tiny muted">Empty = match any product title</span>
            ) : (
              form.keywords.map((kw) => (
                <span key={kw} className="lb-tag">
                  {kw}
                  <button
                    type="button"
                    aria-label={`Remove ${kw}`}
                    onClick={() => removeToken('keywords', kw)}
                  >
                    ×
                  </button>
                </span>
              ))
            )}
          </div>
          <div className="btn-row">
            <span className="tiny muted">Quick add:</span>
            {KEYWORD_SUGGESTIONS.map((s) => (
              <button
                key={s}
                type="button"
                className="btn ghost tiny"
                onClick={() => addUniqueTokens('keywords', s)}
              >
                + {s}
              </button>
            ))}
          </div>
        </div>

        <div className="lb-card stack">
          <div className="row-between">
            <h3>Negative Keywords (Block)</h3>
            <span className="pill error">{form.negative_keywords.length} blocked</span>
          </div>
          <div className="row-gap">
            <input
              value={negInput}
              onChange={(e) => setNegInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addUniqueTokens('negative_keywords', negInput);
                  setNegInput('');
                }
              }}
              placeholder="Block words e.g. repair, second hand, job..."
              style={{ flex: 1 }}
            />
            <button
              type="button"
              className="btn secondary tiny"
              onClick={() => {
                addUniqueTokens('negative_keywords', negInput);
                setNegInput('');
              }}
            >
              <Plus size={12} /> Block
            </button>
          </div>
          <div className="lb-chip-list">
            {form.negative_keywords.length === 0 ? (
              <span className="tiny muted">No negative exclusions configured</span>
            ) : (
              form.negative_keywords.map((kw) => (
                <span key={kw} className="lb-tag neg">
                  {kw}
                  <button
                    type="button"
                    aria-label={`Remove ${kw}`}
                    onClick={() => removeToken('negative_keywords', kw)}
                  >
                    ×
                  </button>
                </span>
              ))
            )}
          </div>
        </div>
      </div>

      <div className="form-grid">
        <div className="lb-card stack">
          <div className="row-between">
            <h3>Countries &amp; Geography</h3>
            <div className="btn-row">
              {form.countries.length > 0 && (
                <button
                  type="button"
                  className="btn ghost tiny"
                  disabled={busy || savingAuto}
                  onClick={() => clearTokens('countries')}
                  title="Clear all countries"
                >
                  <Trash2 size={12} /> Clear
                </button>
              )}
              <span className="pill">{form.countries.length || 'Worldwide'}</span>
            </div>
          </div>
          <div className="row-gap">
            <input
              value={countryInput}
              onChange={(e) => setCountryInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addUniqueTokens('countries', countryInput);
                  setCountryInput('');
                }
              }}
              placeholder="Country name (empty = all countries)..."
              style={{ flex: 1 }}
            />
            <button
              type="button"
              className="btn secondary tiny"
              onClick={() => {
                addUniqueTokens('countries', countryInput);
                setCountryInput('');
              }}
            >
              <Plus size={12} /> Add
            </button>
          </div>
          <div className="lb-chip-list">
            {form.countries.length === 0 ? (
              <span className="tiny muted">All domestic &amp; export countries permitted</span>
            ) : (
              form.countries.map((c) => (
                <span key={c} className="lb-tag">
                  {c}
                  <button
                    type="button"
                    aria-label={`Remove ${c}`}
                    onClick={() => removeToken('countries', c)}
                  >
                    ×
                  </button>
                </span>
              ))
            )}
          </div>
          <div className="btn-row">
            {COUNTRY_PRESETS.map((c) => (
              <button
                key={c}
                type="button"
                className="btn ghost tiny"
                onClick={() => addUniqueTokens('countries', c)}
              >
                + {c}
              </button>
            ))}
          </div>
        </div>

        <div className="lb-card stack">
          <h3>Matching &amp; Verification Gates</h3>
          <div className="form-grid">
            <label className="field">
              <span>Matching Mode</span>
              <select
                value={form.matching_type}
                onChange={(e) =>
                  updateAndSave({
                    ...form,
                    matching_type: e.target.value as FilterSettingsForm['matching_type'],
                  })
                }
              >
                <option value="any">Any keyword (recommended)</option>
                <option value="all">All keywords must appear</option>
                <option value="exact">Exact phrase match</option>
              </select>
            </label>
            <label className="field">
              <span>Max Lead Age (minutes)</span>
              <input
                type="number"
                min={1}
                value={form.max_lead_age_minutes ?? 120}
                onChange={(e) => {
                  const next = {
                    ...form,
                    max_lead_age_minutes: e.target.value ? Number(e.target.value) : null,
                  };
                  setForm(next);
                  if (ageTimerRef.current !== null) {
                    window.clearTimeout(ageTimerRef.current);
                  }
                  ageTimerRef.current = window.setTimeout(() => {
                    void persistForm(next);
                  }, 450);
                }}
                onBlur={() => {
                  if (ageTimerRef.current !== null) {
                    window.clearTimeout(ageTimerRef.current);
                    ageTimerRef.current = null;
                  }
                  void persistForm(form);
                }}
              />
            </label>
            <label className="field">
              <span>Phone Number Requirement</span>
              <select
                value={
                  form.phone_filter ?? (form.mobile_required ? 'available' : 'any')
                }
                onChange={(e) => {
                  const nextPhone = e.target.value as 'any' | 'available' | 'verified';
                  updateAndSave({
                    ...form,
                    phone_filter: nextPhone,
                    mobile_required: nextPhone !== 'any',
                  });
                }}
              >
                <option value="available">Available or Verified (Recommended)</option>
                <option value="verified">OTP Verified Only</option>
                <option value="any">Any (Include Email-Only Leads)</option>
              </select>
            </label>
            <label className="field">
              <span>Recent Feed Scope</span>
              <select
                value={form.recent_feed_mode ?? 'all'}
                onChange={(e) =>
                  updateAndSave({
                    ...form,
                    recent_feed_mode: e.target.value as 'all' | 'recommended',
                  })
                }
              >
                <option value="all">All Locations + Export + Catalog Views</option>
                <option value="recommended">Recommended + Export Only</option>
              </select>
            </label>
          </div>

          <div className="stack">
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={form.catalog_view !== false}
                onChange={(e) => updateAndSave({ ...form, catalog_view: e.target.checked })}
              />
              <span>Include Catalog Views Leads (Recommended)</span>
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={form.email_required}
                onChange={(e) => updateAndSave({ ...form, email_required: e.target.checked })}
              />
              <span>Require Buyer Email (Verified or Available)</span>
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={form.whatsapp_required}
                onChange={(e) => updateAndSave({ ...form, whatsapp_required: e.target.checked })}
              />
              <span>Require Active WhatsApp</span>
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={form.live_buy_enabled}
                onChange={(e) => updateAndSave({ ...form, live_buy_enabled: e.target.checked })}
              />
              <span>Allow Live Auto-Buy (still blocked when SAFE_DRY_RUN=1)</span>
            </label>
          </div>
        </div>
      </div>
      </fieldset>
    </form>
  );
}
