'use client';

/**
 * Who is behind the Seeders and Leechers numbers: one row per peer, our own seedboxes
 * first. Opened by clicking either number on a torrent page.
 *
 * The numbers on the page are the highest ever seen (api/torrents/[id]/swarm). This is
 * now, so the two can differ, and the tabs count what is listed here.
 */

import { useCallback, useEffect, useState } from 'react';
import { Modal } from '@/components/ui/modal';
import { cn, formatBytes } from '@/lib/utils';
import type { Peer, PeerReport, PeerRole } from '@/lib/torrent-peers/types';

const TABS: { role: PeerRole; label: string; empty: string }[] = [
  { role: 'seeder', label: 'Seeders', empty: 'Nobody we can reach has all of it right now.' },
  { role: 'leecher', label: 'Leechers', empty: 'Nobody we can reach is downloading it right now.' },
  { role: 'unknown', label: 'Other', empty: 'No other peers.' },
];

function facts(peer: Peer): string[] {
  const out: string[] = [];
  if (peer.client) out.push(peer.client);
  if (peer.connections !== null) out.push(`${peer.connections} ${peer.connections === 1 ? 'peer' : 'peers'} connected`);
  if (peer.downloadSpeed) out.push(`${formatBytes(peer.downloadSpeed)}/s down`);
  if (peer.uploaded !== null) out.push(`${formatBytes(peer.uploaded)} uploaded`);
  if (peer.seedUntil === 'never') out.push('no seed limit');
  else if (peer.seedUntil) out.push(`seeds until ${new Date(peer.seedUntil).toLocaleString()}`);
  if (peer.note) out.push(peer.note);
  return out;
}

function PeerRow({ peer }: { peer: Peer }): React.ReactElement {
  const title = peer.name ?? peer.address ?? 'Peer';
  const where = [peer.region, peer.name ? peer.address : null, peer.hostname].filter(Boolean).join(' · ');
  return (
    <li className="flex items-start justify-between gap-4 py-3">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2 font-medium text-text-primary">
          <span className="break-all">{title}</span>
          {peer.ours ? <span className="rounded-sm bg-accent-primary/20 px-1.5 py-0.5 text-xs text-accent-primary">Our seedbox</span> : null}
        </p>
        {where ? <p className="break-all text-sm text-text-secondary">{where}</p> : null}
        <p className="text-sm text-text-muted">{facts(peer).join(' · ')}</p>
      </div>
      <p className="shrink-0 text-sm font-medium text-text-primary">{peer.progress === null ? '—' : `${peer.progress}%`}</p>
    </li>
  );
}

export function PeersModal({ torrentId, role, onClose }: { torrentId: string; role: PeerRole; onClose: () => void }): React.ReactElement {
  const [tab, setTab] = useState<PeerRole>(role);
  const [report, setReport] = useState<PeerReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setLoading(true);
      setError(null);
      try {
        const response = await fetch(`/api/torrents/${torrentId}/peers`, { signal, cache: 'no-store' });
        const body = (await response.json().catch(() => null)) as (PeerReport & { error?: string }) | null;
        if (!response.ok || !body?.peers) throw new Error(body?.error ?? 'Could not read the peers');
        setReport(body);
      } catch (cause) {
        if (signal?.aborted) return;
        setError(cause instanceof Error ? cause.message : 'Could not read the peers');
      }
      setLoading(false);
    },
    [torrentId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const peers = report?.peers ?? [];
  const shown = peers.filter((peer) => peer.role === tab);

  return (
    <Modal isOpen onClose={onClose} title="Peers" size="2xl">
      <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Peers">
        {TABS.map((one) => (
          <button
            key={one.role}
            type="button"
            role="tab"
            aria-selected={tab === one.role}
            onClick={() => setTab(one.role)}
            className={cn(
              'rounded-lg px-3 py-1.5 text-sm font-medium transition-colors',
              tab === one.role ? 'bg-bg-hover text-text-primary' : 'text-text-muted hover:text-text-primary'
            )}
          >
            {one.label}
            {report ? ` (${peers.filter((peer) => peer.role === one.role).length})` : ''}
          </button>
        ))}
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="ml-auto rounded-lg border border-border px-3 py-1.5 text-sm text-text-primary hover:bg-bg-hover disabled:opacity-50"
        >
          {loading ? 'Asking…' : 'Refresh'}
        </button>
      </div>

      <div aria-live="polite">
        {error ? <p className="mt-4 text-sm text-red-500">{error}</p> : null}
        {!report && loading ? <p className="mt-4 text-sm text-text-muted">Asking our seedboxes and the trackers. This takes a few seconds.</p> : null}
        {report && shown.length === 0 ? <p className="mt-4 text-sm text-text-muted">{TABS.find((one) => one.role === tab)?.empty}</p> : null}
      </div>
      {shown.length > 0 ? (
        <ul className="mt-2 divide-y divide-border-subtle">
          {shown.map((peer) => (
            <PeerRow key={peer.key} peer={peer} />
          ))}
        </ul>
      ) : null}

      {report ? (
        <p className="mt-4 text-xs text-text-muted">
          {`Checked ${new Date(report.fetchedAt).toLocaleTimeString()}. `}
          {report.swarmAsked
            ? `${report.trackersAnswered} of ${report.trackersAsked} trackers answered. `
            : 'Only our own seedboxes were asked: we look up other peers only for torrents we seed ourselves. '}
          {report.notShown > 0 ? `${report.notShown} more peers not shown. ` : ''}
          {report.boxesDown.length > 0 ? `No answer from ${report.boxesDown.join(', ')}.` : ''}
        </p>
      ) : null}
    </Modal>
  );
}
