'use client';

/**
 * Open signups (src/lib/open-signups.ts): one switch. Off is invite only, as the site has
 * been since 2026-10-06; on, anyone may create an account without an invite code.
 */

import { useState } from 'react';
import { cn } from '@/lib/utils';

export interface SignupsToggleProps {
  initialOpen: boolean;
  updatedAt: string | null;
  /** Null when the setting could not be read; the switch is then disabled. */
  error?: string | null;
}

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : 'never';
}

export function SignupsToggle({ initialOpen, updatedAt, error: loadError = null }: SignupsToggleProps): React.ReactElement {
  const [open, setOpen] = useState(initialOpen);
  const [changedAt, setChangedAt] = useState(updatedAt);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(loadError);

  const flip = async () => {
    const next = !open;
    if (next && !window.confirm('Open signups? Anyone will be able to create an account without an invite.')) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/signups', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ open: next }),
      });
      const body = (await res.json().catch(() => ({}))) as { open?: boolean; updatedAt?: string; error?: string };
      if (!res.ok || typeof body.open !== 'boolean') {
        setError(body.error ?? 'Could not save the setting');
        return;
      }
      setOpen(body.open);
      setChangedAt(body.updatedAt ?? null);
    } catch {
      setError('Could not save the setting');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 id="open-signups-label" className="text-lg font-semibold text-text-primary">
            Open signups (no invite needed)
          </h2>
          <p className="mt-1 text-sm text-text-muted">
            {open
              ? 'On: anyone can create an account without an invite code. A code that is given is still used.'
              : 'Off: the site is invite only. New accounts need an invite code.'}
          </p>
          <p className="mt-1 text-xs text-text-muted">Last changed: {when(changedAt)}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={open}
          aria-labelledby="open-signups-label"
          disabled={saving || loadError !== null}
          onClick={() => void flip()}
          className={cn(
            'relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors',
            'disabled:cursor-not-allowed disabled:opacity-50',
            open ? 'bg-accent-primary' : 'bg-bg-tertiary border border-border-default'
          )}
        >
          <span
            className={cn(
              'inline-block h-5 w-5 rounded-full bg-white shadow transition-transform',
              open ? 'translate-x-6' : 'translate-x-1'
            )}
          />
        </button>
      </div>
      {error ? (
        <p className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-400">{error}</p>
      ) : null}
    </div>
  );
}
