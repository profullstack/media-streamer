'use client';

/**
 * A torrent's infohash and a button that copies its magnet, for a row in a list.
 * Made from the hash and name alone, which is all a seedbox reports; the magnet
 * gets our default trackers so it works in a client without DHT.
 */

import { useState } from 'react';
import { CheckIcon, LinkIcon } from '@/components/ui/icons';
import { shareableMagnet } from '@/lib/seedbox/magnet-input';

export function HashAndMagnet({ infohash, name }: { infohash: string; name?: string | null }): React.ReactElement | null {
  const [copied, setCopied] = useState<'hash' | 'magnet' | null>(null);
  if (!/^[0-9a-f]{40}$/i.test(infohash)) return null;
  const magnet = shareableMagnet(`magnet:?xt=urn:btih:${infohash}${name ? `&dn=${encodeURIComponent(name)}` : ''}`);

  const copy = async (what: 'hash' | 'magnet', text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      window.prompt('Copy this:', text);
    }
  };

  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
      <button type="button" className="break-all text-left font-mono hover:text-text-primary" title="Copy the infohash" onClick={() => void copy('hash', infohash)}>
        {copied === 'hash' ? 'Infohash copied' : infohash}
      </button>
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
        onClick={() => void copy('magnet', magnet)}
      >
        {copied === 'magnet' ? <CheckIcon size={13} /> : <LinkIcon size={13} />}
        {copied === 'magnet' ? 'Copied' : 'Copy magnet'}
      </button>
    </div>
  );
}
