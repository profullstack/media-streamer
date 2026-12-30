'use client';

/**
 * Seedboxes → Torlink status: every box this account may use, at a glance.
 *
 * The status panel below this one follows a single connected box. That left an
 * admin, whose boxes include our whole pool, looking at one of five and
 * reasonably asking where the rest were. This lists all of them with what each
 * is seeding, and whether peers can reach it: a box nobody can connect to still
 * serves the peers it dials out to, but it is the first thing to know when a
 * torrent "has seeders" and will not download.
 *
 * Read from /api/seedbox/own-seed/overview (src/lib/seedbox/own-seed.ts).
 */

import { useCallback, useEffect, useState } from 'react';
import { HashAndMagnet } from '@/components/torrents/hash-and-magnet';
import { VaultText } from '@/components/vault-text';

interface Torrent {
  infohash: string;
  name: string | null;
  status: string;
  progress: number;
  peers: number;
  complete: boolean;
  noTimeLimit: boolean;
}

interface Box {
  id: string;
  label: string;
  kind: 'own' | 'pool';
  reachable: boolean;
  peerPort: number | null;
  incomingPeers: number | null;
  seeding: number;
  torrents: Torrent[];
}

function peersLine(box: Box): string {
  if (!box.reachable) return 'did not answer';
  if (box.incomingPeers === null) return 'could not be asked about peers';
  if (box.peerPort === null) return 'not listening for peers yet (it starts with its first torrent)';
  if (box.incomingPeers > 0) return `peers can connect in (${box.incomingPeers} so far, port ${box.peerPort})`;
  if (box.seeding === 0) return `ready for peers (port ${box.peerPort}); nothing is seeding here yet`;
  return `no peer has connected in yet (port ${box.peerPort}); if that stays so, a firewall in front of it is closed`;
}

export function MyBoxes(): React.ReactElement | null {
  const [boxes, setBoxes] = useState<Box[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch('/api/seedbox/own-seed/overview', { cache: 'no-store' });
      const body = (await res.json().catch(() => ({}))) as { boxes?: Box[]; error?: string };
      if (!res.ok) {
        setError(res.status === 423 && body.error ? body.error : null);
        setBoxes([]);
        return;
      }
      setError(null);
      setBoxes(body.boxes ?? []);
    } catch {
      setBoxes((current) => current ?? []);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 15000);
    return () => clearInterval(timer);
  }, [load]);

  if (boxes === null) return <p className="text-sm text-text-muted">Looking for your seedboxes…</p>;
  if (error) {
    return (
      <p className="text-sm text-status-error" role="status">
        <VaultText text={error} />
      </p>
    );
  }
  // One box or none: the panel below already says everything there is to say.
  if (boxes.length < 2) return null;

  return (
    <section className="rounded-lg border border-border-subtle bg-bg-secondary p-4" aria-labelledby="my-boxes">
      <h2 id="my-boxes" className="text-lg font-medium text-text-primary">
        All your seedboxes ({boxes.length})
      </h2>
      <ul className="mt-3 space-y-2">
        {boxes.map((box) => (
          <li key={box.id} className="rounded-lg border border-border-subtle p-3 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium text-text-primary">
                {box.label}
                <span className="ml-2 text-xs font-normal text-text-muted">{box.kind === 'pool' ? 'BitTorrented pool' : 'connected to your account'}</span>
              </span>
              <span className={box.reachable ? 'text-xs text-text-secondary' : 'text-xs text-status-error'}>
                {box.reachable ? `seeding ${box.seeding} of ${box.torrents.length}` : 'not answering'}
              </span>
            </div>
            <p className="mt-1 text-xs text-text-muted">{peersLine(box)}</p>
            {box.torrents.length > 0 ? (
              <>
                <button type="button" className="mt-1 text-xs text-accent-primary hover:underline" onClick={() => setOpen(open === box.id ? null : box.id)}>
                  {open === box.id ? 'Hide torrents' : `Show ${box.torrents.length} ${box.torrents.length === 1 ? 'torrent' : 'torrents'}`}
                </button>
                {open === box.id ? (
                  <ul className="mt-2 space-y-1 text-xs text-text-secondary">
                    {box.torrents.map((torrent) => (
                      <li key={torrent.infohash} className="break-words">
                        <span className="text-text-primary">{torrent.name ?? torrent.infohash}</span>:{' '}
                        {torrent.complete ? torrent.status : `${Math.round(torrent.progress)} percent`}, {torrent.peers}{' '}
                        {torrent.peers === 1 ? 'peer' : 'peers'}
                        {torrent.complete && torrent.noTimeLimit ? ', no time limit' : ''}
                        <HashAndMagnet infohash={torrent.infohash} name={torrent.name} />
                      </li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
