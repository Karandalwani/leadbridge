import React, { useEffect, useState } from 'react';
import { MessageSquareReply, Save, Sparkles } from 'lucide-react';
import type { AutoReplyConfig } from '../hooks/useLeadSync';

interface AutoReplyViewProps {
  autoreply: AutoReplyConfig;
  accountName?: string;
  onSave: (next: AutoReplyConfig) => Promise<void>;
}

const TEMPLATES = [
  {
    label: 'GST + Dispatch Quote',
    buyLeadMessage:
      'Thank you for your requirement on IndiaMART. We have ready stock with GST billing and pan-India dispatch. Please share your required quantity and delivery pin code.',
    enquiryMessage:
      'Hello! Thank you for reaching out. Could you share required quantity and specs so we can send our best quotation?',
  },
  {
    label: 'Export FOB Quote',
    buyLeadMessage:
      'Greetings! We are an ISO-certified manufacturer & exporter. Please confirm target port (FOB/CIF) and order volume for proforma pricing and lead time.',
    enquiryMessage:
      'Thank you for your export enquiry. Let us know destination country, MOQ, and packaging preference for an immediate quote.',
  },
  {
    label: 'Catalog & Callback',
    buyLeadMessage:
      'Thanks for posting your requirement! Our sales engineer can share the PDF product catalog and wholesale price list on WhatsApp or call.',
    enquiryMessage:
      'Hi! Happy to help with product brochure and pricing. What is the best time to connect?',
  },
];

export function AutoReplyView({ autoreply, accountName, onSave }: AutoReplyViewProps) {
  const [draft, setDraft] = useState<AutoReplyConfig>(autoreply);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState<'buylead' | 'enquiry'>('buylead');

  useEffect(() => {
    setDraft(autoreply);
  }, [autoreply]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      await onSave(draft);
      setMsg('Auto-reply configuration saved to local SQLite profile');
    } catch (eVal) {
      setErr(eVal instanceof Error ? eVal.message : String(eVal));
    } finally {
      setBusy(false);
    }
  }

  const activeMessage =
    previewMode === 'buylead' ? draft.buyLeadMessage : draft.enquiryMessage;

  return (
    <div className="lb-ar-grid">
      <form className="lb-card stack" onSubmit={submit}>
        <div className="row-between">
          <div>
            <h3>Auto-Reply Responder</h3>
            <p className="muted tiny">
              Configure instant seller responses for picked BuyLeads &amp; direct enquiries
            </p>
          </div>
          <button type="submit" className="btn primary" disabled={busy}>
            <Save size={14} /> Save Auto-Reply
          </button>
        </div>

        {msg && <div className="banner ok">{msg}</div>}
        {err && <div className="banner error">{err}</div>}

        <div className="section-box stack">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={draft.buyLeadsEnabled}
              onChange={(e) => setDraft({ ...draft, buyLeadsEnabled: e.target.checked })}
            />
            <span>Enable Auto-Reply immediately after BuyLead pickup</span>
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={draft.enquiriesEnabled}
              onChange={(e) => setDraft({ ...draft, enquiriesEnabled: e.target.checked })}
            />
            <span>Enable Auto-Reply for Direct IndiaMART Enquiries</span>
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={draft.repeatEnquiries}
              onChange={(e) => setDraft({ ...draft, repeatEnquiries: e.target.checked })}
            />
            <span>Respond again on repeat buyer enquiries</span>
          </label>
        </div>

        <div className="btn-row">
          <span className="tiny muted">Quick templates:</span>
          {TEMPLATES.map((t) => (
            <button
              key={t.label}
              type="button"
              className="btn ghost tiny"
              onClick={() =>
                setDraft({
                  ...draft,
                  buyLeadMessage: t.buyLeadMessage,
                  enquiryMessage: t.enquiryMessage,
                })
              }
            >
              <Sparkles size={11} /> {t.label}
            </button>
          ))}
        </div>

        <label className="field">
          <span>BuyLead Reply Message</span>
          <textarea
            rows={4}
            value={draft.buyLeadMessage}
            onChange={(e) => setDraft({ ...draft, buyLeadMessage: e.target.value })}
          />
        </label>

        <label className="field">
          <span>Direct Enquiry Reply Message</span>
          <textarea
            rows={4}
            value={draft.enquiryMessage}
            onChange={(e) => setDraft({ ...draft, enquiryMessage: e.target.value })}
          />
        </label>
      </form>

      <div className="lb-card stack">
        <div className="row-between">
          <div className="row-gap">
            <MessageSquareReply size={16} />
            <h3>Live Buyer Chat Preview</h3>
          </div>
          <div className="lb-mode-switch">
            <button
              type="button"
              className={`lb-mode-opt ${previewMode === 'buylead' ? 'active' : ''}`}
              onClick={() => setPreviewMode('buylead')}
            >
              BuyLead
            </button>
            <button
              type="button"
              className={`lb-mode-opt ${previewMode === 'enquiry' ? 'active' : ''}`}
              onClick={() => setPreviewMode('enquiry')}
            >
              Enquiry
            </button>
          </div>
        </div>

        <div className="btn-row">
          <span className={`pill ${draft.buyLeadsEnabled ? 'ok' : 'warn'}`}>
            BuyLeads: {draft.buyLeadsEnabled ? 'ON' : 'OFF'}
          </span>
          <span className={`pill ${draft.enquiriesEnabled ? 'ok' : 'warn'}`}>
            Enquiries: {draft.enquiriesEnabled ? 'ON' : 'OFF'}
          </span>
          <span className={`pill ${draft.repeatEnquiries ? 'info' : ''}`}>
            Repeat: {draft.repeatEnquiries ? 'ON' : 'OFF'}
          </span>
        </div>

        <div className="lb-ar-preview">
          <div className="section-box">
            <div className="tiny muted">Incoming Buyer {previewMode === 'buylead' ? 'Requirement' : 'Enquiry'}</div>
            <div style={{ fontWeight: 600, fontSize: 13, marginTop: 4 }}>
              Hydraulic Gear Pump 150 Bar · Qty: 20 Pieces
            </div>
            <div className="tiny muted" style={{ marginTop: 2 }}>
              Mumbai, India · Mobile &amp; WhatsApp Verified
            </div>
          </div>

          <div className="lb-ar-bubble">
            <div className="tiny muted" style={{ marginBottom: 4 }}>
              {accountName || 'LeadBridge Seller'} · Instant Auto-Reply
            </div>
            <div>{activeMessage || 'No message configured.'}</div>
          </div>
        </div>
      </div>
    </div>
  );
}
