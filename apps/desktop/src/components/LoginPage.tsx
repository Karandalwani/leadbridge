import React, { useEffect, useState } from 'react';
import { Lock, LogIn, ShieldCheck, UserPlus } from 'lucide-react';
import { apiRequest } from '../lib/api';

interface LoginPageProps {
  onSuccess: () => void;
  unactivatedNotice?: string | null;
  onDismissNotice?: () => void;
}

interface LoggedOutNoticeResponse {
  notices?: Array<{ id: string; message: string }>;
  firebaseAuthEnabled?: boolean;
  demoEnabled?: boolean;
}

export function LoginPage({ onSuccess, unactivatedNotice, onDismissNotice }: LoginPageProps) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [firebaseEnabled, setFirebaseEnabled] = useState(false);
  const [notices, setNotices] = useState<Array<{ id: string; message: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    apiRequest<LoggedOutNoticeResponse>('/api/notifications/global/logged-out')
      .then((res) => {
        setNotices(res.notices ?? []);
        setFirebaseEnabled(Boolean(res.firebaseAuthEnabled));
        if (res.demoEnabled && !res.firebaseAuthEnabled) {
          setEmail((prev) => prev || 'student@leadbridge.local');
          setPassword((prev) => prev || 'School@123');
        }
      })
      .catch(() => {});
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setInfo(null);

    if (mode === 'signup') {
      if (password.length < 6) {
        setError('Password must be at least 6 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Password and confirmation do not match.');
        return;
      }
    }

    setLoading(true);
    try {
      const endpoint =
        mode === 'signup'
          ? '/api/auth/firebase/signup'
          : firebaseEnabled
            ? '/api/auth/firebase/login'
            : '/api/auth/email/login';
      const res = await apiRequest<{
        activated?: boolean;
        sessionToken?: string | null;
        message?: string;
        user?: { uid?: string; id?: string };
      }>(endpoint, {
        method: 'POST',
        body:
          mode === 'signup'
            ? { name: name.trim(), email: email.trim(), password }
            : { email: email.trim(), password },
        frontendRoute: mode === 'signup' ? '/signup' : '/login',
      });
      if (res && (res.activated === false || !res.sessionToken)) {
        const uid = res.user?.uid ?? res.user?.id;
        setInfo(
          res.message ||
            `User is unactivated${uid ? ` (UID: ${uid})` : ''}. Ask Admin to activate your account before signing in.`
        );
        setMode('login');
        return;
      }
      onDismissNotice?.();
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  async function handleReset() {
    setError(null);
    setInfo(null);
    if (!email.trim()) {
      setError('Enter your account email first to send a password reset link.');
      return;
    }
    try {
      const res = await apiRequest<{ message: string }>('/api/auth/password-reset', {
        method: 'POST',
        body: { email: email.trim() },
        frontendRoute: '/login',
      });
      setInfo(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="login-shell">
      <div className="login-card">
        <div className="brand-row">
          <div className="brand-badge">
            <ShieldCheck size={22} />
          </div>
          <div>
            <h1>LeadBridge</h1>
            <p className="muted">
              {firebaseEnabled
                ? 'Commercial IndiaMART AutoPick & Cloud Account'
                : 'IndiaMART Gateway & Yamux Control Plane'}
            </p>
          </div>
        </div>

        <div className="lb-feed-tabs" style={{ marginBottom: 12 }}>
          <button
            type="button"
            className={`lb-feed-tab ${mode === 'login' ? 'active' : ''}`}
            onClick={() => {
              setMode('login');
              setError(null);
              setInfo(null);
            }}
          >
            <LogIn size={13} /> Sign In
          </button>
          <button
            type="button"
            className={`lb-feed-tab ${mode === 'signup' ? 'active' : ''}`}
            onClick={() => {
              setMode('signup');
              setError(null);
              setInfo(null);
              if (email === 'student@leadbridge.local') {
                setEmail('');
                setPassword('');
              }
            }}
          >
            <UserPlus size={13} /> Create Account
          </button>
        </div>

        {notices.map((n) => (
          <div key={n.id} className="banner info">
            {n.message}
          </div>
        ))}

        {unactivatedNotice && (
          <div className="banner error">
            <strong>User is unactivated:</strong> {unactivatedNotice}
          </div>
        )}
        {error && <div className="banner error">{error}</div>}
        {info && <div className="banner ok">{info}</div>}

        <form onSubmit={handleSubmit} className="stack">
          {mode === 'signup' && (
            <label className="field">
              <span>Full Name / Business Name</span>
              <input
                type="text"
                value={name}
                placeholder="e.g. Pacific Tradelinks"
                onChange={(e) => setName(e.target.value)}
                required
              />
            </label>
          )}
          <label className="field">
            <span>Email</span>
            <input
              type="email"
              value={email}
              placeholder="name@company.com"
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Password</span>
            <input
              type="password"
              value={password}
              placeholder={mode === 'signup' ? 'Minimum 6 characters' : 'Enter password'}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </label>
          {mode === 'signup' && (
            <label className="field">
              <span>Confirm Password</span>
              <input
                type="password"
                value={confirmPassword}
                placeholder="Re-enter password"
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />
            </label>
          )}

          <button type="submit" className="btn primary" disabled={loading}>
            {mode === 'signup' ? <UserPlus size={16} /> : <LogIn size={16} />}
            {loading
              ? mode === 'signup'
                ? 'Creating Firebase User ID...'
                : 'Signing in...'
              : mode === 'signup'
                ? 'Create Commercial Account'
                : 'Sign In'}
          </button>
        </form>

        <div className="login-footer">
          <button type="button" className="btn ghost" onClick={handleReset}>
            <Lock size={14} /> Forgot password
          </button>
          <span className="muted tiny">
            Session sealed via Windows DPAPI Vault
          </span>
        </div>
      </div>
    </div>
  );
}
