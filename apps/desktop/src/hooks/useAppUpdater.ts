/**
 * In-app Tauri v2 auto-updater hook (`@tauri-apps/plugin-updater` + `@tauri-apps/plugin-process`).
 * Stops the sidecar `leadbridge-gateway.exe` before installing Windows NSIS updates cleanly.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { relaunch } from '@tauri-apps/plugin-process';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { isTauriRuntime, tauriCommands } from '../lib/api';

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'installed'
  | 'error';

export interface AppUpdaterState {
  supported: boolean;
  currentVersion: string;
  availableVersion: string | null;
  releaseNotes: string | null;
  status: UpdaterStatus;
  progressPct: number | null;
  message: string | null;
  lastCheckedAt: string | null;
}

export function useAppUpdater() {
  const inTauri = isTauriRuntime();
  const pendingUpdateRef = useRef<Update | null>(null);
  const [state, setState] = useState<AppUpdaterState>({
    supported: inTauri,
    currentVersion: '1.0.0',
    availableVersion: null,
    releaseNotes: null,
    status: 'idle',
    progressPct: null,
    message: null,
    lastCheckedAt: null,
  });

  useEffect(() => {
    if (!inTauri) return;
    getVersion()
      .then((ver) => {
        setState((prev) => ({ ...prev, currentVersion: ver }));
      })
      .catch(() => {});
    return () => {
      void pendingUpdateRef.current?.close().catch(() => {});
      pendingUpdateRef.current = null;
    };
  }, [inTauri]);

  const checkForUpdates = useCallback(
    async (opts?: { manual?: boolean }) => {
      if (!inTauri) {
        if (opts?.manual) {
          setState((prev) => ({
            ...prev,
            status: 'up-to-date',
            message: 'Browser preview mode: install the Windows desktop app to receive auto-updates.',
            lastCheckedAt: new Date().toISOString(),
          }));
        }
        return null;
      }

      setState((prev) => ({
        ...prev,
        status: 'checking',
        message: opts?.manual ? 'Checking for LeadBridge updates...' : prev.message,
      }));

      try {
        const update = await check({ timeout: 8000 });
        if (pendingUpdateRef.current && pendingUpdateRef.current !== update) {
          void pendingUpdateRef.current.close().catch(() => {});
        }
        pendingUpdateRef.current = update;

        if (update) {
          setState((prev) => ({
            ...prev,
            status: 'available',
            currentVersion: update.currentVersion || prev.currentVersion,
            availableVersion: update.version,
            releaseNotes: update.body ?? null,
            message: `LeadBridge v${update.version} is ready to install.`,
            lastCheckedAt: new Date().toISOString(),
          }));
          return update;
        }

        setState((prev) => ({
          ...prev,
          status: 'up-to-date',
          availableVersion: null,
          releaseNotes: null,
          message: opts?.manual ? `You are on the latest version (v${prev.currentVersion}).` : null,
          lastCheckedAt: new Date().toISOString(),
        }));
        return null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setState((prev) => ({
          ...prev,
          status: opts?.manual ? 'error' : 'idle',
          message: opts?.manual ? `Update check failed: ${msg}` : null,
          lastCheckedAt: new Date().toISOString(),
        }));
        return null;
      }
    },
    [inTauri]
  );

  useEffect(() => {
    if (!inTauri) return;
    const timer = window.setTimeout(() => {
      void checkForUpdates({ manual: false });
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [inTauri, checkForUpdates]);

  const installUpdate = useCallback(async () => {
    const update = pendingUpdateRef.current;
    if (!update) return;

    setState((prev) => ({
      ...prev,
      status: 'downloading',
      progressPct: 0,
      message: `Stopping gateway sidecar & downloading v${update.version}...`,
    }));

    try {
      await tauriCommands.gatewayStopForUpdate().catch(() => {});
      let downloaded = 0;
      let total = 0;

      await update.downloadAndInstall((event) => {
        if (event.event === 'Started') {
          total = event.data.contentLength ?? 0;
          setState((prev) => ({ ...prev, progressPct: 0 }));
        } else if (event.event === 'Progress') {
          downloaded += event.data.chunkLength;
          const pct = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
          setState((prev) => ({
            ...prev,
            progressPct: pct,
            message:
              pct !== null
                ? `Downloading v${update.version} (${pct}%)...`
                : `Downloading v${update.version}...`,
          }));
        } else if (event.event === 'Finished') {
          setState((prev) => ({
            ...prev,
            status: 'installed',
            progressPct: 100,
            message: `Installing LeadBridge v${update.version} & restarting...`,
          }));
        }
      });

      await relaunch().catch(() => {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setState((prev) => ({
        ...prev,
        status: 'error',
        progressPct: null,
        message: `Update failed: ${msg}`,
      }));
    }
  }, []);

  return {
    updater: state,
    checkForUpdates,
    installUpdate,
  };
}
