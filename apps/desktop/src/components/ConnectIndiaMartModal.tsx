import React, { useState } from 'react';
import { Globe, KeyRound, X } from 'lucide-react';
import { apiRequest, isTauriRuntime, tauriCommands } from '../lib/api';

interface ConnectModalProps {
  open: boolean;
  onClose: () => void;
  onConnected: () => void;
}

const DEMO_COOKIE_SAMPLE =
  'im_iss=demo-iss-token-2026; userDet=glid=55667788; ImeshVisitor=nm=Asha+Engineering+Works|glid=55667788';

export function ConnectIndiaMartModal({ open, onClose, onConnected }: ConnectModalProps) {
  const [rawCookie, setRawCookie] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  async function handleWebViewLogin() {
    setBusy(true);
    setError(null);
    setStatusMsg('Clearing prior IndiaMART session and opening fresh WebView2 sign-in window...');
    try {
      const res = await tauriCommands.indiamartRelogin();
      if (res.cancelled) {
        setStatusMsg('WebView2 sign-in cancelled by user.');
      } else if (res.verified) {
        setStatusMsg(`Connected GLID ${res.glid ?? ''} (${res.account_name ?? ''})`);
        onConnected();
        onClose();
      } else {
        setError(res.message ?? res.code ?? 'Verification did not succeed');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleManualImport(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await apiRequest<{ verified: boolean; glid: string; account_name: string }>(
        '/api/autopick/cookies',
        {
          method: 'POST',
          body: { cookieHeader: rawCookie },
          frontendRoute: '/indiamart-connect',
        }
      );
      setStatusMsg(`Connected ${res.account_name} (GLID ${res.glid})`);
      onConnected();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <div className="modal-card">
        <div className="modal-header">
          <div>
            <h2>Connect IndiaMART Seller Account</h2>
            <p className="muted">Target portal: https://seller.indiamart.com</p>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="Close modal">
            <X size={18} />
          </button>
        </div>

        {statusMsg && <div className="banner info">{statusMsg}</div>}
        {error && <div className="banner error">{error}</div>}

        <div className="section-box stack">
          <h3>Option 1: One-Click WebView2 Sign-In (Desktop App)</h3>
          <p className="muted tiny">
            Opens a clean isolated WebView2 session (previous IndiaMART cookies cleared) so you can
            re-authenticate or sign in with a different IndiaMART seller account.
          </p>
          <button
            className="btn primary"
            disabled={busy || !isTauriRuntime()}
            onClick={handleWebViewLogin}
          >
            <Globe size={16} />
            {isTauriRuntime()
              ? 'Sign In with IndiaMART (WebView2)'
              : 'WebView2 Login Requires Tauri Desktop Runtime'}
          </button>
        </div>

        <form onSubmit={handleManualImport} className="section-box stack">
          <div className="row-between">
            <h3>Option 2: Manual Cookie JSON or Cookie: Header Import</h3>
            <button
              type="button"
              className="btn ghost tiny"
              onClick={() => setRawCookie(DEMO_COOKIE_SAMPLE)}
            >
              Fill Demo Cookies
            </button>
          </div>
          <textarea
            rows={4}
            placeholder="Paste Cookie: im_iss=...; userDet=glid=... or JSON array [{ name, value }]"
            value={rawCookie}
            onChange={(e) => setRawCookie(e.target.value)}
            required
          />
          <button type="submit" className="btn secondary" disabled={busy}>
            <KeyRound size={16} /> Verify &amp; Save Cookies Locally
          </button>
        </form>
      </div>
    </div>
  );
}
