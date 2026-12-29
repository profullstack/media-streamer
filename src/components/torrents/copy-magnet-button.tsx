'use client';

/**
 * "Copy magnet link" for a torrent page.
 *
 * The page had a Download button (a `magnet:` href, which only does something
 * when a BitTorrent client is registered for it on this device) and no way to
 * just take the link: to paste it into a seedbox, another machine, a chat.
 * The copied link gets our default trackers when the torrent's own magnet
 * names none, so it works in a client without DHT (src/lib/seedbox/magnet-input.ts).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckIcon, LinkIcon } from '@/components/ui/icons';
import { shareableMagnet } from '@/lib/seedbox/magnet-input';

export function CopyMagnetButton({ magnetUri }: { magnetUri: string }): React.ReactElement {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const magnet = shareableMagnet(magnetUri);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  const copy = useCallback(async (): Promise<void> => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(magnet);
      ok = true;
    } catch {
      // No clipboard permission (an embedded view, an old browser): show the
      // link in a prompt, where it is selected and one keystroke copies it.
      window.prompt('Copy the magnet link:', magnet);
    }
    setState(ok ? 'copied' : 'failed');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 2500);
  }, [magnet]);

  return (
    <button
      type="button"
      onClick={() => void copy()}
      className="ml-2 inline-flex items-center gap-2 rounded-lg border border-border px-4 py-2 text-sm font-medium text-text-primary transition-colors hover:bg-bg-hover"
      title="Copy this torrent's magnet link to the clipboard"
      aria-live="polite"
    >
      {state === 'copied' ? <CheckIcon size={18} /> : <LinkIcon size={18} />}
      {state === 'copied' ? 'Copied' : 'Copy magnet link'}
    </button>
  );
}
