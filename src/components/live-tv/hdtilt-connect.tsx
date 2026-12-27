'use client';

/**
 * Connect hdtilt control for /live-tv.
 *
 * Shows a "Connect hdtilt" button when the signed-in user has not connected
 * their hdtilt.com account, and a connected state (Sync / Disconnect) once they
 * have. Connecting is a full-page redirect through /api/hdtilt/connect (the
 * OAuth flow); Sync and Disconnect POST to their routes and reload so the
 * imported playlists refresh on the page.
 *
 * Renders nothing until we know hdtilt connect is enabled on the server.
 */

import { useCallback, useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { TvIcon, LoadingSpinner } from '@/components/ui/icons';

interface HdtiltStatus {
  enabled: boolean;
  connected: boolean;
  lastSyncedAt?: string | null;
}

const buttonBase =
  'flex items-center gap-2 rounded-lg px-4 py-2 transition-colors text-sm';

export function HdtiltConnect(): React.ReactElement | null {
  const [status, setStatus] = useState<HdtiltStatus | null>(null);
  const [busy, setBusy] = useState<null | 'sync' | 'disconnect'>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/hdtilt/status');
        if (!res.ok) return;
        const data = (await res.json()) as HdtiltStatus;
        if (!cancelled) setStatus(data);
      } catch {
        // Leave status null -> render nothing.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSync = useCallback(async (): Promise<void> => {
    setBusy('sync');
    try {
      const res = await fetch('/api/hdtilt/sync', { method: 'POST' });
      if (res.ok) {
        // Reload so the freshly imported/updated playlists appear in the list.
        window.location.reload();
        return;
      }
    } catch {
      // fall through
    }
    setBusy(null);
  }, []);

  const handleDisconnect = useCallback(async (): Promise<void> => {
    setBusy('disconnect');
    try {
      const res = await fetch('/api/hdtilt/disconnect', { method: 'POST' });
      if (res.ok) {
        window.location.reload();
        return;
      }
    } catch {
      // fall through
    }
    setBusy(null);
  }, []);

  // Not loaded yet, or the feature is off on this server.
  if (!status || !status.enabled) return null;

  if (!status.connected) {
    return (
      <a
        href="/api/hdtilt/connect"
        className={cn(
          buttonBase,
          'bg-bg-secondary text-text-primary hover:bg-bg-hover border border-border-default'
        )}
      >
        <TvIcon size={18} />
        <span>Connect hdtilt</span>
      </a>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={handleSync}
        disabled={busy !== null}
        className={cn(
          buttonBase,
          'bg-bg-secondary text-text-primary hover:bg-bg-hover border border-border-default',
          busy !== null ? 'opacity-60' : ''
        )}
      >
        {busy === 'sync' ? <LoadingSpinner size={18} /> : <TvIcon size={18} />}
        <span>Sync hdtilt</span>
      </button>
      <button
        type="button"
        onClick={handleDisconnect}
        disabled={busy !== null}
        className={cn(
          buttonBase,
          'bg-bg-secondary text-text-muted hover:text-text-primary hover:bg-bg-hover border border-border-default',
          busy !== null ? 'opacity-60' : ''
        )}
      >
        <span>Disconnect</span>
      </button>
    </div>
  );
}
