/**
 * Single `apiRequest()` client routing all REST calls through Tauri's Rust
 * `native_request` command (DPAPI vault + path traversal guard + TLS pinning),
 * plus typed wrappers for `indiamart_relogin` and `gateway` plugin commands.
 */
import { invoke } from '@tauri-apps/api/core';

export const DEFAULT_BACKEND_ORIGIN =
  (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_API_ORIGIN ||
  'http://127.0.0.1:4000';

export interface NativeHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body_b64?: string;
  frontend_route?: string;
}

export interface NativeHttpResponse {
  status: number;
  headers: Record<string, string>;
  body_b64: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | undefined,
    message: string,
    public readonly data?: unknown
  ) {
    super(message);
  }
}

type InvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

let customInvoke: InvokeFn | null = null;
let browserFallbackToken: string | null = null;

const authHandlers = {
  onUnauthorized: (_code?: string, _msg?: string) => {},
  onSubscriptionInactive: (_msg: string) => {},
};

export function configureApiCallbacks(handlers: {
  onUnauthorized: (code?: string, msg?: string) => void;
  onSubscriptionInactive: (msg: string) => void;
}): void {
  authHandlers.onUnauthorized = handlers.onUnauthorized;
  authHandlers.onSubscriptionInactive = handlers.onSubscriptionInactive;
}

export function clearBrowserSessionToken(): void {
  browserFallbackToken = null;
}

export function setTestInvoke(fn: InvokeFn | null): void {
  customInvoke = fn;
}

export function isTauriRuntime(): boolean {
  if (customInvoke) return true;
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function decodeUtf8Base64(b64: string): string {
  if (!b64) return '';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function callInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (customInvoke) {
    return customInvoke<T>(cmd, args);
  }
  return invoke<T>(cmd, args);
}

export async function apiRequest<T = unknown>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    frontendRoute?: string;
  } = {}
): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers ?? {}),
  };
  const bodyJson = options.body !== undefined ? JSON.stringify(options.body) : undefined;

  let status: number;
  let text: string;

  if (isTauriRuntime()) {
    const resp = await callInvoke<NativeHttpResponse>('native_request', {
      req: {
        method,
        path,
        headers,
        body_b64: bodyJson !== undefined ? encodeUtf8Base64(bodyJson) : undefined,
        frontend_route: options.frontendRoute ?? (typeof window !== 'undefined' ? window.location.pathname : '/'),
      } satisfies NativeHttpRequest,
    });
    status = resp.status;
    text = decodeUtf8Base64(resp.body_b64);
  } else {
    // Pure browser UI preview fallback when running Vite without Tauri shell
    if (browserFallbackToken) {
      headers['x-session-token'] = browserFallbackToken;
    }
    const resp = await fetch(`${DEFAULT_BACKEND_ORIGIN}${path}`, {
      method,
      headers,
      body: bodyJson,
    });
    status = resp.status;
    text = await resp.text();
    const isAuthIssue =
      path === '/api/auth/email/login' ||
      path === '/api/auth/firebase/login' ||
      path === '/api/auth/firebase/signup' ||
      path === '/api/auth/firebase/exchange';
    if (isAuthIssue && resp.ok) {
      try {
        const parsed = JSON.parse(text) as { sessionToken?: string };
        if (parsed.sessionToken) browserFallbackToken = parsed.sessionToken;
      } catch {
        // ignore
      }
    } else if (path === '/api/auth/logout' && resp.ok) {
      browserFallbackToken = null;
    }
  }

  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }

  if (status === 401) {
    browserFallbackToken = null;
    const errObj = (data ?? {}) as { error?: string; code?: string };
    authHandlers.onUnauthorized(errObj.code, errObj.error);
    throw new ApiError(401, errObj.code ?? 'UNAUTHORIZED', errObj.error ?? 'Session expired', data);
  }

  if (status === 403) {
    const errObj = (data ?? {}) as { error?: string; code?: string };
    if (errObj.code === 'SUBSCRIPTION_INACTIVE') {
      authHandlers.onSubscriptionInactive(errObj.error ?? 'Subscription inactive');
    }
    throw new ApiError(403, errObj.code, errObj.error ?? 'Forbidden', data);
  }

  if (status < 200 || status >= 300) {
    const errObj = (data ?? {}) as { error?: string; message?: string; code?: string };
    throw new ApiError(
      status,
      errObj.code,
      errObj.message ?? errObj.error ?? `HTTP ${status}`,
      data
    );
  }

  return data as T;
}

export interface ReloginResult {
  cancelled: boolean;
  verified: boolean;
  code?: string;
  message?: string;
  glid?: string;
  account_name?: string;
  owner_name?: string;
}

export interface GatewayPipeStatus {
  ok: boolean;
  error?: string;
  caller_exe?: string;
  caller_verified?: boolean;
  server_sid?: string;
  sid_verified?: boolean;
  status?: {
    state: string;
    paired: boolean;
    sid?: string;
    acct?: string;
    consent_granted: boolean;
    autostart: boolean;
    device_name: string;
    safe_dry_run: boolean;
    gateway_disabled: boolean;
    reauth_reason?: string;
    last_error?: string;
    allow_hosts: string[];
    vpn_allowed: boolean;
    frames_processed: number;
  };
}

export const tauriCommands = {
  indiamartRelogin: () => callInvoke<ReloginResult>('indiamart_relogin'),
  gatewayStartService: () => callInvoke<{ started: boolean; mode: string }>('gateway_start_service'),
  gatewayStopForUpdate: () => callInvoke<{ stopped: boolean }>('gateway_stop_for_update'),
  gatewaySync: () => callInvoke<{ synced: boolean; paired: boolean; sid?: string; message: string }>('gateway_sync'),
  gatewayRequests: () =>
    callInvoke<{ pipe?: GatewayPipeStatus; inspector?: unknown }>('gateway_requests'),
};

export const gatewayPlugin = {
  status: () => callInvoke<GatewayPipeStatus>('plugin:gateway|status'),
  pair: (code: string, acct?: string) =>
    callInvoke<GatewayPipeStatus>('plugin:gateway|pair', { code, acct }),
  start: () => callInvoke<GatewayPipeStatus>('plugin:gateway|start'),
  stop: () => callInvoke<GatewayPipeStatus>('plugin:gateway|stop'),
  unpair: () => callInvoke<GatewayPipeStatus>('plugin:gateway|unpair'),
  setConsent: (granted: boolean) =>
    callInvoke<GatewayPipeStatus>('plugin:gateway|set_consent', { granted }),
  deviceName: (name: string) =>
    callInvoke<GatewayPipeStatus>('plugin:gateway|device_name', { name }),
  indiamartLogin: () => callInvoke<ReloginResult>('plugin:gateway|indiamart_login'),
};
