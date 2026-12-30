'use client';

/**
 * Seedboxes → Torlink status
 *
 * Live view of what the account's torlink seedbox is doing: every torrent with
 * its status (downloading / queued / paused / seeding / failed), a progress bar,
 * download speed, peer count, and upload total. Polls the server-side status
 * proxy every few seconds while visible (the bearer token never reaches the
 * browser). See {@link file://../api/account/seedbox/status/route.ts}.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { HashAndMagnet } from '@/components/torrents/hash-and-magnet';
import { cn } from '@/lib/utils';
import { DownloadIcon, LoadingSpinner, RefreshIcon, UsersIcon } from '@/components/ui/icons';
import { KEY_VAULT_HREF } from '@/components/vault-text';

const POLL_MS = 3000;
/**
 * How long the page waits for the status proxy. The route gives each upstream
 * call at most 6s and runs them together, so it always answers first; this is
 * only the backstop for a request that never comes back.
 */
export const STATUS_CLIENT_TIMEOUT_MS = 12000;
/** A locked vault stays locked until its owner acts, so there is no point asking every 3s. */
const LOCKED_POLL_MS = 15000;

interface RawDownload {
  id: string;
  name: string;
  status: string;
  progress: number;
  peers: number;
  speed: number;
}
interface RawSeed {
  id: string;
  name: string;
  status: string;
  peers: number;
  uploaded: number;
}
export interface StatusResponse {
  configured?: boolean;
  reachable?: boolean;
  error?: string;
  /** `vault_locked` (HTTP 423) or `token_rejected` (the daemon answered 401/403). */
  code?: string;
  locked?: boolean;
  downloads?: RawDownload[];
  seeds?: RawSeed[];
  /** Unfiltered view of what torlink itself reported, for diagnosing gaps. */
  raw?: { downloads: number; seeds: number; hidden: { name: string; status: string }[] };
}

/** A torrent merged from torlink's `downloads` + `seeds` arrays (by infohash). */
export interface Torrent {
  id: string;
  name: string;
  status: string;
  progress: number; // 0-100
  peers: number;
  speed: number; // bytes/s (download)
  uploaded: number; // bytes total uploaded
  kind: 'download' | 'seed'; // which torlink list it came from (disambiguates "paused")
}

// Sort/priority so the most "active" work floats to the top of the list.
const STATUS_RANK: Record<string, number> = {
  downloading: 0,
  queued: 1,
  paused: 2,
  seeding: 3,
  failed: 4,
};

/**
 * Merge torlink's `downloads` and `seeds` into one deduped torrent list. A
 * just-finished torrent can appear in both arrays; we key by infohash and fold
 * the seed's upload total + peers onto the download entry. Seeding torrents are
 * treated as 100% complete.
 */
export function mergeTorrents(downloads: RawDownload[] = [], seeds: RawSeed[] = []): Torrent[] {
  const byId = new Map<string, Torrent>();
  for (const d of downloads) {
    byId.set(d.id, {
      id: d.id,
      name: d.name,
      status: d.status,
      progress: d.status === 'seeding' ? 100 : d.progress,
      peers: d.peers,
      speed: d.speed,
      uploaded: 0,
      kind: 'download',
    });
  }
  for (const s of seeds) {
    const existing = byId.get(s.id);
    if (existing) {
      existing.uploaded = s.uploaded;
      existing.peers = Math.max(existing.peers, s.peers);
      if (existing.status !== 'seeding') existing.status = s.status;
      if (existing.status === 'seeding') existing.progress = 100;
    } else {
      byId.set(s.id, {
        id: s.id,
        name: s.name,
        status: s.status || 'seeding',
        progress: 100,
        peers: s.peers,
        speed: 0,
        uploaded: s.uploaded,
        kind: 'seed',
      });
    }
  }
  return [...byId.values()].sort((a, b) => {
    const ra = STATUS_RANK[a.status] ?? 9;
    const rb = STATUS_RANK[b.status] ?? 9;
    if (ra !== rb) return ra - rb;
    return a.name.localeCompare(b.name);
  });
}

/** Human-readable bytes (1024-based). */
export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export const fmtSpeed = (n: number): string => `${fmtBytes(n)}/s`;

const STATUS_STYLE: Record<string, string> = {
  downloading: 'bg-accent-primary/15 text-accent-primary',
  queued: 'bg-bg-tertiary text-text-secondary',
  paused: 'bg-amber-500/15 text-amber-500',
  seeding: 'bg-green-500/15 text-green-500',
  failed: 'bg-status-error/15 text-status-error',
};

function StatusBadge({ status }: { status: string }): React.ReactElement {
  return (
    <span
      className={cn(
        'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium capitalize',
        STATUS_STYLE[status] ?? 'bg-bg-tertiary text-text-secondary'
      )}
    >
      {status}
    </span>
  );
}

function StatTile({ label, value }: { label: string; value: string }): React.ReactElement {
  return (
    <div className="rounded-lg border border-border bg-background px-3 py-2">
      <div className="text-lg font-semibold text-text-primary tabular-nums">{value}</div>
      <div className="text-[11px] uppercase tracking-wide text-text-tertiary">{label}</div>
    </div>
  );
}

/**
 * What the page should show, decided from one status answer.
 *
 * "Seedbox unreachable" used to cover everything that was not a torrent list,
 * including a locked key vault and a rejected token, and told the owner to go
 * check ports on a box that was up and answering (2026-12-28). Each of these has
 * a different fix, so each gets its own state.
 */
export type StatusView = 'live' | 'not_configured' | 'vault_locked' | 'token_rejected' | 'unreachable';

export function statusView(httpStatus: number, body: StatusResponse | null, fetchError: string | null): StatusView {
  if (fetchError) return 'unreachable';
  if (httpStatus === 423 || body?.locked === true || body?.code === 'vault_locked') return 'vault_locked';
  if (body?.configured === false) return 'not_configured';
  if (body?.code === 'token_rejected') return 'token_rejected';
  if (!body || httpStatus >= 400 || body.reachable === false || Boolean(body.error)) return 'unreachable';
  return 'live';
}

/** `?id=<box>` for the routes that take one, or nothing for the default box. */
export function withBox(boxId: string): string {
  return boxId ? `?id=${encodeURIComponent(boxId)}` : '';
}

export type TorrentAction = 'pause' | 'resume' | 'start-seed' | 'stop-seed' | 'remove' | 'delete';

/** The control buttons that make sense for a torrent in its current state. */
export function actionsFor(t: Torrent): { label: string; action: TorrentAction; danger?: boolean }[] {
  const acts: { label: string; action: TorrentAction; danger?: boolean }[] = [];
  if (t.status === 'downloading' || t.status === 'queued') acts.push({ label: 'Pause', action: 'pause' });
  else if (t.status === 'paused' && t.kind === 'download') acts.push({ label: 'Resume', action: 'resume' });
  else if (t.status === 'seeding') acts.push({ label: 'Stop seeding', action: 'stop-seed' });
  else if (t.status === 'paused' && t.kind === 'seed') acts.push({ label: 'Start seeding', action: 'start-seed' });
  else if (t.status === 'failed') acts.push({ label: 'Remove', action: 'remove' });
  acts.push({ label: 'Delete', action: 'delete', danger: true });
  return acts;
}

function TorrentRow({
  t,
  busy,
  onAction,
}: {
  t: Torrent;
  busy: boolean;
  onAction: (action: TorrentAction, t: Torrent) => void;
}): React.ReactElement {
  const seeding = t.status === 'seeding';
  const barColor = t.status === 'failed' ? 'bg-status-error' : seeding ? 'bg-green-500' : 'bg-accent-primary';
  return (
    <li className="rounded-lg border border-border bg-background p-3">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-text-primary" title={t.name}>
          {t.name}
        </span>
        <StatusBadge status={t.status} />
      </div>
      <HashAndMagnet infohash={t.id} name={t.name} />
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
        <div
          className={cn('h-full rounded-full transition-[width] duration-500', barColor)}
          style={{ width: `${Math.round(t.progress)}%` }}
        />
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-secondary tabular-nums">
          <span className="text-text-primary">{Math.round(t.progress)}%</span>
          {!seeding && t.speed > 0 ? (
            <span className="flex items-center gap-1">
              <DownloadIcon size={13} /> {fmtSpeed(t.speed)}
            </span>
          ) : null}
          {t.uploaded > 0 ? <span>↑ {fmtBytes(t.uploaded)}</span> : null}
          <span className="flex items-center gap-1">
            <UsersIcon size={13} /> {t.peers} {t.peers === 1 ? 'peer' : 'peers'}
          </span>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          {busy ? <LoadingSpinner size={13} className="text-text-tertiary" /> : null}
          {actionsFor(t).map((a) => (
            <button
              key={a.action}
              disabled={busy}
              onClick={() => onAction(a.action, t)}
              className={cn(
                'rounded-md border px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-50',
                a.danger
                  ? 'border-status-error/40 text-status-error hover:bg-status-error/10'
                  : 'border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary'
              )}
            >
              {a.label}
            </button>
          ))}
        </div>
      </div>
    </li>
  );
}

export function TorlinkStatus(): React.ReactElement {
  const [data, setData] = useState<StatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [cleanupNote, setCleanupNote] = useState<string | null>(null);
  // Guard against overlapping/late responses when polling.
  const inFlight = useRef(false);
  // Autoclean runs at most once per mount. The status poll re-renders every few
  // seconds, so without this a single stale record would fire an endless stream
  // of cleanup requests at a daemon we already know can wedge.
  const autoCleaned = useRef(false);
  const [httpStatus, setHttpStatus] = useState(200);
  // An account can have several seedboxes; this tab shows one at a time. Empty
  // means the default box, which is all it could ever show before.
  const [boxes, setBoxes] = useState<{ id: string | null; name: string | null; isDefault: boolean }[]>([]);
  const [boxId, setBoxId] = useState('');
  const boxRef = useRef('');
  // Mirrors the locked state for the poller, which must not re-create on render.
  const lockedRef = useRef(false);
  const lastAsked = useRef(0);

  const refresh = useCallback(async (force = false): Promise<void> => {
    if (inFlight.current) return;
    // Locked is not a fault to retry at full speed: ask rarely, and at once when
    // the owner comes back to the tab (they have usually just unlocked it).
    if (!force && lockedRef.current && Date.now() - lastAsked.current < LOCKED_POLL_MS) return;
    inFlight.current = true;
    lastAsked.current = Date.now();
    // A hung request must never wedge the poller. Without a timeout the fetch
    // promise can stay pending indefinitely, so `finally` never runs, inFlight
    // stays true, and every later tick returns early — the page then freezes on
    // its last snapshot forever, showing a stale timestamp and no error at all.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), STATUS_CLIENT_TIMEOUT_MS);
    const asked = boxRef.current;
    let stale = false;
    try {
      const res = await fetch(`/api/account/seedbox/status${withBox(asked)}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => ({}))) as StatusResponse;
      // The owner switched boxes while this was in flight: it is the old box's
      // answer. Drop it and ask the new box at once (see `finally`).
      if (asked !== boxRef.current) {
        stale = true;
        return;
      }
      lockedRef.current = statusView(res.status, json, null) === 'vault_locked';
      setHttpStatus(res.status);
      setData(json);
      setFetchError(null);
      setUpdatedAt(Date.now());
    } catch (err) {
      if (asked !== boxRef.current) {
        stale = true;
        return;
      }
      const aborted = err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message));
      // This is OUR server not answering, not the seedbox: the route reports an
      // unreachable seedbox as a normal answer. Say so, or the owner goes looking
      // for a firewall problem that is not there.
      setFetchError(
        aborted
          ? 'bittorrented took too long to answer the status request, retrying'
          : err instanceof Error
            ? err.message
            : 'Failed to load status'
      );
    } finally {
      clearTimeout(timeout);
      inFlight.current = false;
      if (stale) retry.current();
      else setLoading(false);
    }
  }, []);
  // refresh cannot name itself inside its own useCallback; this holds the latest one.
  const retry = useRef<() => void>(() => undefined);
  useEffect(() => {
    retry.current = () => void refresh(true);
  }, [refresh]);

  const runAction = useCallback(
    async (action: TorrentAction, t: Torrent): Promise<void> => {
      if (action === 'delete' && !window.confirm(`Delete "${t.name}" and its files from the seedbox? This can't be undone.`)) {
        return;
      }
      setBusyId(t.id);
      setActionError(null);
      try {
        const res = await fetch(`/api/account/seedbox/control${withBox(boxRef.current)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: t.id, action, deleteFiles: action === 'delete' }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          setActionError(data.error ?? `Action failed (${res.status})`);
        } else {
          await refresh(true); // reflect the new state immediately
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Action failed');
      } finally {
        setBusyId(null);
      }
    },
    [refresh]
  );

  const runCleanup = useCallback(async (): Promise<void> => {
    setCleaning(true);
    setCleanupNote(null);
    try {
      const res = await fetch(`/api/account/seedbox/cleanup${withBox(boxRef.current)}`, { method: 'POST' });
      const json = (await res.json().catch(() => ({}))) as {
        removed?: number;
        skipped?: string | null;
        failed?: { name: string; reason: string }[];
      };
      if (json.skipped) {
        setCleanupNote(`Nothing removed — ${json.skipped}`);
      } else {
        const failed = json.failed?.length ?? 0;
        setCleanupNote(
          `Removed ${json.removed ?? 0} stale record(s)` +
            (failed > 0 ? `, ${failed} could not be removed` : '')
        );
      }
      await refresh(true);
    } catch (err) {
      setCleanupNote(err instanceof Error ? err.message : 'Cleanup failed');
    } finally {
      setCleaning(false);
    }
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/account/seedboxes', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : { seedboxes: [] }))
      .then((json: { seedboxes?: { id: string | null; name: string | null; isDefault: boolean }[] }) => {
        if (!cancelled) setBoxes(json.seedboxes ?? []);
      })
      .catch(() => {
        // No picker then: the tab shows the default box, as it always did.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const switchBox = useCallback(
    (id: string): void => {
      boxRef.current = id;
      setBoxId(id);
      // The other box's torrents and errors are not this one's.
      setData(null);
      setFetchError(null);
      setActionError(null);
      setCleanupNote(null);
      setLoading(true);
      lockedRef.current = false;
      autoCleaned.current = false;
      void refresh(true);
    },
    [refresh]
  );

  useEffect(() => {
    void refresh(true);
    const timer = setInterval(() => void refresh(), POLL_MS);
    // Coming back from the Key vault tab (or another window) asks again at once
    // instead of waiting out the slow locked-poll interval.
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void refresh(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  // Autoclean on arrival: torlink never forgets a torrent whose files were
  // deleted, so the ghost records pile up silently and the count drifts further
  // from reality every time something is removed from disk. Prune them once,
  // the first time a visit sees any — the server side re-verifies staleness and
  // refuses to act on an unreadable or empty file listing.
  useEffect(() => {
    if (autoCleaned.current) return;
    if (!data?.raw?.hidden?.length) return;
    if (data.reachable === false || data.error || data.locked) return;
    autoCleaned.current = true;
    void runCleanup();
  }, [data, runCleanup]);

  if (loading && !data) {
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-text-secondary">
        <LoadingSpinner size={18} className="text-accent-primary" />
        Loading torlink status…
      </div>
    );
  }

  if (data && data.configured === false) {
    return (
      <div className="rounded-lg border border-border bg-background p-4 text-sm text-text-secondary">
        No torlink seedbox connected. Go to the <span className="font-medium text-text-primary">Setup</span> tab and
        run <span className="font-medium text-text-primary">Install torlink &amp; open ports</span> (or add an HTTP
        seedbox), then come back here.
      </div>
    );
  }

  const view = statusView(httpStatus, data, fetchError);
  const unreachable = view !== 'live';
  const errorText = fetchError ?? data?.error ?? 'seedbox unreachable';
  const torrents = mergeTorrents(data?.downloads, data?.seeds);
  const downloadingCount = torrents.filter((t) => t.status === 'downloading' || t.status === 'queued').length;
  const seedingCount = torrents.filter((t) => t.status === 'seeding').length;
  const totalSpeed = torrents.reduce((sum, t) => sum + (t.status === 'seeding' ? 0 : t.speed), 0);

  return (
    <div className="space-y-4">
      {boxes.length > 1 ? (
        <label className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium text-text-primary">Seedbox</span>
          <select
            value={boxId}
            onChange={(e) => switchBox(e.target.value)}
            className="rounded-lg border border-border bg-bg-secondary px-3 py-1.5 text-sm text-text-primary"
          >
            {boxes.map((box) => (
              <option key={box.id ?? 'default'} value={box.isDefault ? '' : (box.id ?? '')}>
                {box.name ?? 'Unnamed'}
                {box.isDefault ? ' (default)' : ''}
              </option>
            ))}
          </select>
          <span className="text-xs text-text-tertiary">Each torrent is on one of your {boxes.length} seedboxes.</span>
        </label>
      ) : null}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs text-text-tertiary">
          <span
            className={cn(
              'inline-block h-2 w-2 rounded-full',
              view === 'live' ? 'bg-green-500' : view === 'unreachable' ? 'bg-status-error' : 'bg-amber-500'
            )}
          />
          {view === 'live'
            ? 'Live'
            : view === 'vault_locked'
              ? 'Key vault locked'
              : view === 'token_rejected'
                ? 'Token rejected'
                : fetchError
                  ? 'Status unavailable'
                  : 'Seedbox unreachable'}
          {updatedAt ? (
            <span>· updated {new Date(updatedAt).toLocaleTimeString()}</span>
          ) : null}
          {/* What torlink itself reported, before any filtering. Makes "torlink
              never got it" distinguishable from "the app hid it" at a glance. */}
          {data?.raw ? (
            <span title="Raw counts reported by torlink, before reconciliation">
              · torlink reports {data.raw.downloads + data.raw.seeds} ({data.raw.downloads} dl / {data.raw.seeds} seed)
            </span>
          ) : null}
        </div>
        <button
          onClick={() => void refresh(true)}
          className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
        >
          <RefreshIcon size={14} /> Refresh
        </button>
      </div>

      {/* Anything torlink reported that reconciliation dropped. Should normally
          be empty; when it isn't, this names exactly what is being hidden. */}
      {data?.raw?.hidden?.length ? (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs text-text-secondary">
          <strong className="text-amber-500">
            {data.raw.hidden.length} torrent(s) reported by torlink but hidden here
          </strong>{' '}
          (their files are not on the seedbox):
          <ul className="mt-1 list-inside list-disc">
            {data.raw.hidden.map((h, i) => (
              <li key={`${h.name}-${i}`}>
                {h.name} — <span className="text-text-tertiary">{h.status}</span>
              </li>
            ))}
          </ul>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void runCleanup()}
              disabled={cleaning}
              className="rounded-md border border-amber-500/50 px-2 py-1 text-xs font-medium text-amber-500 hover:bg-amber-500/10 disabled:opacity-50"
            >
              {cleaning ? 'Cleaning…' : `Remove ${data.raw.hidden.length} stale record(s)`}
            </button>
            {/* Only the record is dropped — `remove`, never `delete`, so this can
                never take files off the box even if the check is ever wrong. */}
            <span className="text-text-tertiary">Forgets the record only; no files are deleted.</span>
          </div>
        </div>
      ) : null}

      {cleanupNote ? (
        <div className="rounded-lg border border-border bg-background p-3 text-xs text-text-secondary">
          {cleanupNote}
        </div>
      ) : null}

      {actionError ? (
        <div className="rounded-lg border border-status-error/40 bg-status-error/5 p-3 text-sm text-status-error">
          {actionError}
        </div>
      ) : null}

      {view === 'vault_locked' ? (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 text-sm text-text-secondary">
          <p className="font-medium text-text-primary">Your key vault is locked</p>
          <p className="mt-1">
            This seedbox&apos;s access token is sealed in your key vault, so its status can&apos;t be read until you
            unlock it. The seedbox itself is not affected: downloads and seeding carry on.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <a
              href={KEY_VAULT_HREF}
              className="rounded-md bg-accent-primary px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
            >
              Unlock key vault
            </a>
            <button
              type="button"
              onClick={() => void refresh(true)}
              className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
            >
              Check again
            </button>
          </div>
        </div>
      ) : view === 'token_rejected' ? (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 text-sm text-text-secondary">
          <p className="font-medium text-text-primary">The seedbox rejected the saved token</p>
          <p className="mt-1">
            torlink is up and answering, but with a different token than the one saved here (it was reinstalled or
            its token changed). Open the <span className="font-medium text-text-primary">Setup</span> tab and run{' '}
            <span className="font-medium text-text-primary">Install torlink &amp; open ports</span> again to re-sync
            it.
          </p>
        </div>
      ) : fetchError ? (
        <div className="rounded-lg border border-status-error/40 bg-status-error/5 p-3 text-sm text-status-error">
          Couldn&apos;t load the status: {fetchError}. This is a delay on our side, not a problem with your
          seedbox.
        </div>
      ) : unreachable ? (
        <div className="rounded-lg border border-status-error/40 bg-status-error/5 p-3 text-sm text-status-error">
          Couldn&apos;t reach torlink: {errorText}. Check the seedbox is up and the ports are open (Setup → Test
          connection).
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <StatTile label="Downloading" value={String(downloadingCount)} />
            <StatTile label="Seeding" value={String(seedingCount)} />
            <StatTile label="Torrents" value={String(torrents.length)} />
            <StatTile label="↓ Speed" value={fmtSpeed(totalSpeed)} />
          </div>

          {torrents.length === 0 ? (
            <div className="rounded-lg border border-border bg-background p-6 text-center text-sm text-text-secondary">
              <DownloadIcon size={22} className="mx-auto mb-2 text-text-tertiary" />
              Nothing on the seedbox right now. Send a torrent with{' '}
              <span className="font-medium text-text-primary">Send to seedbox</span> and it&apos;ll show up here.
            </div>
          ) : (
            <ul className="space-y-2">
              {torrents.map((t) => (
                <TorrentRow key={t.id || t.name} t={t} busy={busyId === t.id} onAction={(a) => void runAction(a, t)} />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
