'use client';

/**
 * "Share" for an indexed torrent's page: copies the page's own link.
 *
 * The page could hand over the magnet (Download, Copy magnet link) but not
 * itself: to send someone the page, the only way was the address bar. The
 * copied link is the origin and path alone, without the query string or hash
 * (the open file, the player position), so it opens the torrent, not one
 * viewer's state.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckIcon, ShareIcon } from '@/components/ui/icons';
import { cn } from '@/lib/utils';

/** The link to share for the page the browser is on: no query string, no hash. */
export function pageShareUrl(location: Pick<Location, 'origin' | 'pathname'>): string {
  return `${location.origin}${location.pathname}`;
}

export function ShareLinkButton({ className }: { className?: string }): React.ReactElement {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  const copy = useCallback(async (): Promise<void> => {
    const url = pageShareUrl(window.location);
    let ok = false;
    try {
      await navigator.clipboard.writeText(url);
      ok = true;
    } catch {
      // No clipboard permission (an embedded view, an old browser): show the
      // link in a prompt, where it is selected and one keystroke copies it.
      window.prompt('Copy the link to this page:', url);
    }
    setState(ok ? 'copied' : 'failed');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 2500);
  }, []);

  return (
    <button
      type="button"
      onClick={() => void copy()}
      className={cn(
        'inline-flex items-center gap-2 rounded-lg border border-border px-4 py-2 text-sm font-medium text-text-primary transition-colors hover:bg-bg-hover',
        className
      )}
      title="Copy the link to this page to the clipboard"
      aria-live="polite"
    >
      {state === 'copied' ? <CheckIcon size={18} /> : <ShareIcon size={18} />}
      {state === 'copied' ? 'Link copied' : 'Share'}
    </button>
  );
}
