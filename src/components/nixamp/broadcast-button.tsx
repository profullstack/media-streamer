'use client';

/**
 * Broadcast with Nixamp: one click puts this torrent's music on air.
 *
 * Anthony, 2026-12-30: "just click to broadcast and its done with realtime
 * feedback on status". So there is no form: every audio file goes to the first
 * of the member's servers that answers, which copies the files, makes a public
 * station and starts it. Files that do not come over are sent again by
 * themselves. This shows what is really happening, as the server reports it,
 * and picks up again after a reload. Listeners are sent to nixamp.com/music,
 * never to a server's own address.
 *
 * A torrent the member did not add here asks one thing first, that they may
 * broadcast it: going on air is public.
 *
 * The rules live on the server (src/lib/nixamp/handoff.ts).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { TorrentFile } from '@/types';
import { RadioIcon } from '@/components/ui/icons';

interface HandoffFile {
  fileId?: string;
  name?: string;
  state?: string;
  done?: number;
  size?: number;
  reason?: string;
}

interface Handoff {
  id: string;
  status: string;
  counts?: Record<string, number>;
  files?: HandoffFile[];
  bytes?: { done: number; total: number };
  station?: { state: string; name?: string; reason?: string; page?: string };
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'rights' }
  | { kind: 'connect'; reconnect: boolean }
  | { kind: 'running'; host: string; handoff: Handoff }
  | { kind: 'error'; message: string };

export const MUSIC_PAGE = 'https://nixamp.com/music';
const POLL_MS = 2000;
/** Times files that failed are sent again by themselves, a little further apart each time. */
const RETRIES = 6;

function size(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

/** Only ever a page on nixamp.com, whatever a server says. */
export function listenPage(page: string | undefined): string {
  try {
    const url = new URL(page ?? '');
    if (url.protocol === 'https:' && url.hostname === 'nixamp.com') return url.toString();
  } catch {
    // Fall through to the page that always exists.
  }
  return MUSIC_PAGE;
}

export function summary(handoff: Handoff): { headline: string; percent: number; live: boolean; settled: boolean } {
  const counts = handoff.counts ?? {};
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const ready = counts.ready ?? 0;
  const bytes = handoff.bytes;
  const percent = bytes && bytes.total > 0 ? Math.floor((bytes.done / bytes.total) * 100) : total > 0 ? Math.floor((ready / total) * 100) : 0;
  const copying = handoff.status === 'importing';
  const state = handoff.station?.state;
  const live = state === 'on-air';
  if (live) return { headline: copying ? `On air. ${ready} of ${total} songs so far, the rest join as they arrive.` : `On air with ${ready} ${ready === 1 ? 'song' : 'songs'}.`, percent, live, settled: !copying };
  if (state === 'error') return { headline: `Your server could not start the station: ${handoff.station?.reason ?? 'it did not say why'}`, percent, live, settled: !copying };
  if (copying) return { headline: `Copying to your server: ${ready} of ${total} songs.`, percent, live, settled: false };
  if (ready === 0) return { headline: 'None of the songs came over.', percent, live, settled: true };
  // A server from before stations started themselves says nothing about the station.
  if (!handoff.station) return { headline: `All ${ready} songs copied. This server is too old to go on air by itself; it does after its next update.`, percent, live, settled: true };
  return { headline: `Copied ${ready} of ${total} songs. Going on air…`, percent, live, settled: false };
}

const FILE_WORDS: Record<string, string> = { pending: 'waiting', downloading: 'copying', ready: 'copied', failed: 'failed', expired: 'link ran out', unsupported: 'not playable' };

export function BroadcastWithNixampButton({ torrentId, torrentName, audioFiles }: { torrentId: string; torrentName: string; audioFiles: TorrentFile[] }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [silent, setSilent] = useState(false);
  const [gaveUp, setGaveUp] = useState(false);
  const retries = useRef(0);
  const storageKey = `nixamp-broadcast:${torrentId}`;

  const start = useCallback(
    async (rights: boolean) => {
      setPhase({ kind: 'starting' });
      retries.current = 0;
      setGaveUp(false);
      try {
        const response = await fetch('/api/v1/nixamp/handoffs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ torrentId, fileIds: audioFiles.map((file) => file.id), name: torrentName, publish: true, ...(rights ? { rights: true } : {}) }),
        });
        const body = (await response.json().catch(() => ({}))) as { handoff?: Handoff; host?: { url: string }; error?: string; code?: string };
        if (body.code === 'rights_needed') return setPhase({ kind: 'rights' });
        if (body.code === 'not_connected' || body.code === 'reconnect_required') return setPhase({ kind: 'connect', reconnect: body.code === 'reconnect_required' });
        if (!response.ok || !body.handoff || !body.host) return setPhase({ kind: 'error', message: body.error ?? `Your Nixamp server answered ${response.status}.` });
        try {
          localStorage.setItem(storageKey, JSON.stringify({ host: body.host.url, id: body.handoff.id }));
        } catch {
          // Without storage the broadcast still runs; it is only not picked up after a reload.
        }
        setPhase({ kind: 'running', host: body.host.url, handoff: body.handoff });
      } catch {
        setPhase({ kind: 'error', message: 'The site could not be reached. Check your connection and try again.' });
      }
    },
    [audioFiles, storageKey, torrentId, torrentName]
  );

  const look = useCallback(async (host: string, id: string): Promise<Handoff | 'gone' | null> => {
    try {
      const response = await fetch(`/api/v1/nixamp/handoffs?${new URLSearchParams({ host, id })}`, { cache: 'no-store' });
      if (response.status === 404) return 'gone';
      const body = (await response.json().catch(() => ({}))) as { handoff?: Handoff };
      return response.ok && body.handoff ? body.handoff : null;
    } catch {
      return null;
    }
  }, []);

  // A broadcast started before a reload is still running on the server: show it.
  useEffect(() => {
    let cancelled = false;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as { host?: string; id?: string } | null;
      if (saved?.host && saved.id) {
        const { host, id } = saved;
        void look(host, id).then((handoff) => {
          if (cancelled || !handoff) return;
          if (handoff === 'gone') localStorage.removeItem(storageKey);
          else setPhase((current) => (current.kind === 'idle' ? { kind: 'running', host, handoff } : current));
        });
      }
    } catch {
      // Nothing usable saved.
    }
    return () => {
      cancelled = true;
    };
  }, [look, storageKey]);

  const host = phase.kind === 'running' ? phase.host : null;
  const id = phase.kind === 'running' ? phase.handoff.id : null;
  const settled = phase.kind === 'running' && summary(phase.handoff).settled;
  const lost = phase.kind === 'running' && phase.handoff.status !== 'importing' ? (phase.handoff.files ?? []).filter((file) => (file.state === 'failed' || file.state === 'expired') && file.fileId) : [];
  const lostIds = lost.map((file) => file.fileId as string).join(',');

  useEffect(() => {
    if (!host || !id || settled) return;
    let misses = 0;
    const timer = setInterval(() => {
      void look(host, id).then((handoff) => {
        if (handoff && handoff !== 'gone') {
          misses = 0;
          setSilent(false);
          setPhase((current) => (current.kind === 'running' ? { ...current, handoff } : current));
        } else if ((misses += 1) >= 3) {
          setSilent(true);
        }
      });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [host, id, look, settled]);

  // Songs that did not come over go again with new links, without anybody asking.
  useEffect(() => {
    if (!host || !id || !lostIds || retries.current >= RETRIES) return;
    const timer = setTimeout(() => {
      retries.current += 1;
      if (retries.current >= RETRIES) setGaveUp(true);
      void fetch('/api/v1/nixamp/handoffs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ retry: id, host, torrentId, fileIds: lostIds.split(',') }),
      })
        .then(() => look(host, id))
        .then((handoff) => {
          if (handoff && handoff !== 'gone') setPhase((current) => (current.kind === 'running' ? { ...current, handoff } : current));
        })
        .catch(() => undefined);
    }, 3000 * (retries.current + 1));
    return () => clearTimeout(timer);
  }, [host, id, lostIds, look, torrentId]);

  if (audioFiles.length === 0) return null;
  const here = typeof window === 'undefined' ? '/' : window.location.pathname;
  const now = phase.kind === 'running' ? summary(phase.handoff) : null;

  return (
    <>
      <button
        type="button"
        disabled={phase.kind === 'starting' || (phase.kind === 'running' && !settled)}
        onClick={() => void start(false)}
        className="flex items-center gap-2 rounded-full border border-accent-audio/40 px-4 py-1.5 text-sm font-medium text-accent-audio transition-colors hover:bg-accent-audio/10 disabled:cursor-default"
        title="Put this music on air at nixamp.com"
      >
        <RadioIcon size={14} />
        <span>{phase.kind === 'starting' ? 'Starting…' : now?.live ? 'On air' : now && !now.settled ? `Broadcasting ${now.percent}%` : 'Broadcast with Nixamp'}</span>
      </button>

      {phase.kind === 'idle' || phase.kind === 'starting' ? null : (
        <section className="basis-full rounded-xl border border-border-subtle bg-bg-secondary p-4 text-sm text-text-primary" aria-label="Nixamp broadcast" aria-live="polite">
          {phase.kind === 'rights' ? (
            <div className="flex flex-wrap items-center gap-3">
              <p>This goes on air for anyone to hear. May you broadcast this music?</p>
              <button type="button" className="rounded-full bg-accent-audio px-4 py-1.5 font-medium text-white" onClick={() => void start(true)}>
                Yes, put it on air
              </button>
              <button type="button" className="text-text-muted hover:text-text-primary" onClick={() => setPhase({ kind: 'idle' })}>
                Cancel
              </button>
            </div>
          ) : null}
          {phase.kind === 'connect' ? (
            <div className="flex flex-wrap items-center gap-3">
              <p>{phase.reconnect ? 'Reconnect nixamp once so it can take music.' : 'Connect your nixamp account once, then broadcast.'}</p>
              <a className="rounded-full bg-accent-primary px-4 py-1.5 font-medium text-white" href={`/api/v1/nixamp/oauth/start?redirect=${encodeURIComponent(here)}`}>
                {phase.reconnect ? 'Reconnect nixamp' : 'Connect nixamp'}
              </a>
            </div>
          ) : null}
          {phase.kind === 'error' ? (
            <div className="flex flex-wrap items-center gap-3" role="alert">
              <p className="text-red-400">{phase.message}</p>
              <button type="button" className="text-accent-primary hover:underline" onClick={() => void start(false)}>
                Try again
              </button>
            </div>
          ) : null}
          {phase.kind === 'running' && now ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                <span aria-hidden="true" className={`h-2.5 w-2.5 rounded-full ${now.live ? 'bg-green-500' : now.settled ? 'bg-red-400' : 'animate-pulse bg-yellow-500'}`} />
                <p className="font-medium">{now.headline}</p>
                {now.live ? (
                  <a className="rounded-full bg-accent-primary px-4 py-1.5 font-medium text-white" href={listenPage(phase.handoff.station?.page)} target="_blank" rel="noopener noreferrer">
                    Listen on nixamp.com
                  </a>
                ) : null}
              </div>
              <div role="progressbar" aria-label="Copied" aria-valuemin={0} aria-valuemax={100} aria-valuenow={now.percent} className="h-1.5 overflow-hidden rounded bg-bg-primary">
                <div className="h-full bg-accent-audio transition-[width] duration-500" style={{ width: `${now.percent}%` }} />
              </div>
              {phase.handoff.bytes ? (
                <p className="text-xs text-text-muted">
                  {size(phase.handoff.bytes.done)} of {size(phase.handoff.bytes.total)} copied
                </p>
              ) : null}
              {lost.length > 0 ? (
                <p className="text-xs text-text-muted">
                  {lost.length} {lost.length === 1 ? 'song' : 'songs'} did not come over; {gaveUp ? 'gave up after several tries.' : 'sending again by itself.'}
                </p>
              ) : null}
              {silent ? <p className="text-xs text-yellow-500">Your server is not answering right now. Still trying; this shows its last word.</p> : null}
              {(phase.handoff.files ?? []).length > 0 ? (
                <details>
                  <summary className="cursor-pointer text-xs text-text-muted">Every song</summary>
                  <ul className="mt-2 max-h-56 space-y-0.5 overflow-auto text-xs text-text-secondary">
                    {(phase.handoff.files ?? []).map((file, index) => (
                      <li key={file.fileId ?? index} className="flex justify-between gap-3">
                        <span className="truncate">{file.name}</span>
                        <span className="shrink-0 text-text-muted">
                          {FILE_WORDS[file.state ?? ''] ?? file.state}
                          {file.state === 'downloading' && file.size ? ` ${Math.floor(((file.done ?? 0) / file.size) * 100)}%` : ''}
                          {file.reason ? `: ${file.reason}` : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          ) : null}
        </section>
      )}
    </>
  );
}
