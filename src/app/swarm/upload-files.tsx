'use client';

/**
 * Upload a request's files to the seedbox that is paid to seed it.
 *
 * A torrent somebody else made has a swarm, and our seedbox fetches it from
 * there. A torrent the member made from their own files has nobody, so the
 * files go from this device, through the site, to one seedbox, a few megabytes
 * a request. The seedbox then checks every piece against the .torrent and seeds.
 *
 * It is shown on the request's own page and, right after a request made from
 * local files is posted, inside the form with the files already in hand. Only
 * the request's owner ever sees it: for anyone else the API answers 404 and
 * this renders nothing.
 *
 * The same panel sends a member's own files to their own seedbox from the
 * Seedboxes page (`own`, src/lib/seedbox/own-seed.ts): nothing is paid for
 * there, the torrent seeds with no time limit, and `onSeeding` tells the page
 * so it can move on to the member's next box.
 *
 * An upload can stop at any point (a closed laptop, a dropped connection) and
 * carry on later: the seedbox says how much of each file it holds, and sending
 * starts from there. After a reload the files have to be picked again, because
 * a browser does not keep a handle on them; they are lined up with the torrent
 * by name, folder and size (src/lib/torrent-create/select.ts).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CopyMagnetButton } from '@/components/torrents/copy-magnet-button';
import { matchFiles, pickedFrom, type Picked } from '@/lib/torrent-create/select';

interface UploadFile {
  index: number;
  path: string;
  length: number;
  have: number;
}

interface UploadView {
  offerId: string;
  infohash: string;
  magnet: string;
  name: string | null;
  totalBytes: number;
  blocked: { code: string; text: string } | null;
  state: 'open' | 'checking' | 'seeding' | null;
  progress: number;
  files: UploadFile[];
  where: string | null;
  chunkBytes: number;
}

const POLL_MS = 5000;
/**
 * How much goes in one request. A request counts only when all of it arrives,
 * so on a link that drops every few seconds a fixed 4 MB piece never lands and
 * the upload sits on one number for ever (2026-12-30: 100 MB of 185, the same
 * piece resent for half an hour). So it starts small, grows while pieces land
 * quickly, and halves each time one is lost.
 */
const FIRST_CHUNK = 1024 * 1024;
const MIN_CHUNK = 64 * 1024;
const FAST_MS = 4000;
const SLOW_MS = 15000;
/** After a loss, this many quick pieces in a row before trying a bigger one again. */
const CALM_AFTER_LOSS = 20;
/** A request that has not finished by now is on a dead connection. */
const CHUNK_TIMEOUT_MS = 60000;
/** Losses in a row, at the smallest size by then, before giving up. */
const RETRIES = 12;

const secondary =
  'rounded-lg border border-border-default px-3 py-1.5 text-xs font-medium text-text-secondary hover:border-accent-primary disabled:opacity-50';
const primary =
  'rounded-lg bg-accent-primary px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-primary/90 disabled:opacity-50';

function size(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(bytes >= 10 * 1024 ** 2 ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read that file'));
    reader.onload = () => resolve(String(reader.result ?? '').replace(/^data:[^,]*,/, ''));
    reader.readAsDataURL(file);
  });
}

export function UploadFiles({
  offerId,
  api: apiBase,
  own = false,
  finishBody,
  onSeeding,
  initialFiles,
  autoStart = false,
}: {
  /** A hired request's offer. Either this or `api`. */
  offerId?: string;
  /** Another upload API with the same three calls (view, files/<i>?offset=, finish). */
  api?: string;
  /** The member's own seedbox: no payment, no time limit, and every other box gets a copy. */
  own?: boolean;
  /** Sent as JSON with finish, for an API that keeps nothing and needs the .torrent again. */
  finishBody?: unknown;
  /** Called once, when the seedbox has checked every piece and is seeding. */
  onSeeding?: () => void;
  /** Files already picked on this page (the ones the torrent was just made from). */
  initialFiles?: Picked[];
  /** Start sending as soon as the request is paid and every file is in hand. */
  autoStart?: boolean;
}): React.ReactElement | null {
  const [view, setView] = useState<UploadView | null>(null);
  // Not the owner, signed out, or the feature is not there: nothing to show.
  const [hidden, setHidden] = useState(false);
  const [picked, setPicked] = useState<Picked[]>(initialFiles ?? []);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stop = useRef<AbortController | null>(null);
  const started = useRef(false);
  const api = apiBase ?? `/api/openswarm/uploads/${encodeURIComponent(offerId ?? '')}`;
  const told = useRef(false);

  const load = useCallback(async (): Promise<UploadView | null> => {
    try {
      const res = await fetch(api, { cache: 'no-store' });
      if (res.status === 401 || res.status === 404) {
        setHidden(true);
        return null;
      }
      if (!res.ok) return null;
      const next = (await res.json()) as UploadView;
      // Anything that is not an upload's view (an old deploy, a proxy's page) is treated as "not here".
      if (typeof next?.infohash !== 'string' || !Array.isArray(next.files)) {
        setHidden(true);
        return null;
      }
      setView(next);
      return next;
    } catch {
      return null;
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  // Keep asking while something is about to change by itself: a payment settling,
  // a seedbox coming back, the seedbox checking the files. Not while sending,
  // which reads the seedbox's answer on every chunk.
  const waiting =
    !sending &&
    view !== null &&
    (view.state === 'checking' || (view.blocked != null && ['unpaid', 'no-host', 'host-quiet'].includes(view.blocked.code)));
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, load]);

  const seeding = view?.state === 'seeding';
  useEffect(() => {
    if (seeding && !told.current) {
      told.current = true;
      onSeeding?.();
    }
  }, [seeding, onSeeding]);

  useEffect(
    () => () => {
      stop.current?.abort();
    },
    []
  );

  const match = useMemo(() => (view ? matchFiles(view.files, picked) : null), [view, picked]);
  const have = view ? view.files.reduce((total, file) => total + Math.min(file.have, file.length), 0) : 0;
  const total = view ? view.files.reduce((total, file) => total + file.length, 0) || view.totalBytes : 0;
  const needed = view ? view.files.filter((file) => file.have < file.length) : [];
  const unmatched = match ? needed.filter((file) => file.length > 0 && !match.matched.has(file.index)) : [];
  const canSend = view?.state === 'open' && !view.blocked && needed.length > 0 && unmatched.length === 0 && picked.length > 0;

  const start = useCallback(async (): Promise<void> => {
    if (!view || !match) return;
    const control = new AbortController();
    stop.current = control;
    setSending(true);
    setError(null);
    let settled = false;
    try {
      let done = have;
      setSent(done);
      let chunk = Math.min(FIRST_CHUNK, view.chunkBytes);
      let calm = 0;
      for (const file of [...view.files].sort((a, b) => a.index - b.index)) {
        const source = match.matched.get(file.index);
        if (!source || file.have >= file.length) continue;
        let at = file.have;
        let failures = 0;
        while (at < file.length) {
          if (control.signal.aborted) return;
          const end = Math.min(at + chunk, file.length);
          let res: Response | null = null;
          const began = Date.now();
          const tooLong = new AbortController();
          const giveUp = (): void => tooLong.abort();
          const timer = setTimeout(giveUp, CHUNK_TIMEOUT_MS);
          control.signal.addEventListener('abort', giveUp);
          try {
            res = await fetch(`${api}/files/${file.index}?offset=${at}`, {
              method: 'PUT',
              headers: { 'content-type': 'application/octet-stream' },
              body: source.file.slice(at, end),
              signal: tooLong.signal,
            });
          } catch {
            if (control.signal.aborted) return;
          } finally {
            clearTimeout(timer);
            control.signal.removeEventListener('abort', giveUp);
          }
          const body = res ? ((await res.json().catch(() => ({}))) as { have?: number; error?: string }) : {};
          const before = at;
          if (res?.ok && typeof body.have === 'number') {
            at = body.have;
            const took = Date.now() - began;
            if (calm > 0) calm -= 1;
            if (took > SLOW_MS) chunk = Math.max(Math.floor(chunk / 2), MIN_CHUNK);
            else if (took < FAST_MS && calm === 0) chunk = Math.min(chunk * 2, view.chunkBytes);
          } else if (res && typeof body.have === 'number' && body.have !== at && body.have <= file.length) {
            // The seedbox holds a different amount than we thought (a retry that
            // had in fact landed, another tab): carry on from what it holds.
            at = body.have;
          } else if (res && ((res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) || res.status === 507)) {
            // An answer that will not change by asking again, a full disk included.
            throw new Error(body.error ?? `The upload was refused (${res.status})`);
          } else {
            failures += 1;
            calm = CALM_AFTER_LOSS;
            chunk = Math.max(Math.floor(chunk / 2), MIN_CHUNK);
            if (failures > RETRIES) throw new Error(body.error ?? 'The connection kept dropping. Your progress is kept: start again to carry on.');
            await sleep(Math.min(15000, 500 * 2 ** failures));
            continue;
          }
          if (at > before) failures = 0;
          done += at - before;
          setSent(done);
        }
      }
      const finished = await fetch(`${api}/finish`, {
        method: 'POST',
        signal: control.signal,
        ...(finishBody === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(finishBody) }),
      });
      const body = (await finished.json().catch(() => ({}))) as UploadView & { error?: string };
      if (!finished.ok) throw new Error(body.error ?? `The seedbox could not start seeding (${finished.status})`);
      setView(body);
      settled = true;
    } catch (e) {
      if (!control.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      // Paused or failed part way: read what the seedbox holds, so the bar and
      // the next start are true to it.
      if (!settled) await load();
      setSending(false);
      setSent(null);
    }
  }, [api, finishBody, have, load, match, view]);

  // Posted from local files with the tab left open: send as soon as it is paid.
  useEffect(() => {
    if (autoStart && canSend && !sending && !started.current) {
      started.current = true;
      void start();
    }
  }, [autoStart, canSend, sending, start]);

  const addTorrent = useCallback(
    async (file: File | null): Promise<void> => {
      if (!file) return;
      setError(null);
      try {
        const res = await fetch(api, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ torrent: await readAsBase64(file) }),
        });
        const body = (await res.json().catch(() => ({}))) as UploadView & { error?: string };
        if (!res.ok) throw new Error(body.error ?? `Failed (${res.status})`);
        setView(body);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [api]
  );

  if (hidden || !view) return null;

  const shown = sent ?? have;
  const percent = total > 0 ? Math.min(100, Math.floor((shown / total) * 100)) : 0;

  return (
    <section id="upload" className="rounded-lg border border-border-subtle bg-bg-secondary p-4 text-sm" aria-labelledby="upload-heading">
      <h2 id="upload-heading" className="text-base font-semibold text-text-primary">
        Your files
      </h2>

      {view.state === 'seeding' && own ? (
        <p className="mt-1 text-text-secondary">
          {view.where ?? 'Your seedbox'} has every file and is seeding this torrent with no time limit. Anyone with the magnet link can
          fetch it.
        </p>
      ) : view.state === 'seeding' ? (
        <p className="mt-1 text-text-secondary">
          Our seedbox{view.where ? ` in ${view.where}` : ''} has every file and is seeding this torrent. Anyone with the magnet link can
          fetch it.
        </p>
      ) : view.state === 'checking' ? (
        <p className="mt-1 text-text-secondary">
          The seedbox is checking the files against the torrent ({Math.round(view.progress)} percent). It seeds as soon as every piece
          checks out.
        </p>
      ) : view.blocked ? (
        <p className="mt-1 text-text-secondary">{view.blocked.text}</p>
      ) : own ? (
        <p className="mt-1 text-text-secondary">
          Sending the files to {view.where ?? 'your seedbox'}. They go from this device a piece at a time, and an upload that stops
          carries on where it left off.
        </p>
      ) : (
        <p className="mt-1 text-text-secondary">
          Nobody else has this torrent yet if you made it yourself, so send the files to our seedbox
          {view.where ? ` in ${view.where}` : ''}. They go from this device a piece at a time, and an upload that stops carries on
          where it left off.
        </p>
      )}

      {view.blocked?.code === 'no-torrent' ? (
        <label className="mt-3 block text-xs font-medium text-text-muted">
          The .torrent file for this request
          <input
            type="file"
            accept=".torrent,application/x-bittorrent"
            className="mt-1 block w-full text-sm text-text-secondary"
            onChange={(event) => void addTorrent(event.target.files?.[0] ?? null)}
          />
        </label>
      ) : null}

      {view.state === 'open' && !view.blocked ? (
        <>
          <div className="mt-3" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="Uploaded">
            <div className="h-2 overflow-hidden rounded bg-bg-primary">
              <div className="h-2 bg-accent-primary transition-all" style={{ width: `${percent}%` }} />
            </div>
            <p className="mt-1 text-xs text-text-muted">
              {size(shown)} of {size(total)} on the seedbox ({percent} percent)
              {sending ? ', sending…' : ''}
            </p>
          </div>

          {sending ? (
            <button type="button" className={`${secondary} mt-3`} onClick={() => stop.current?.abort()}>
              Pause
            </button>
          ) : needed.length === 0 ? (
            <button type="button" className={`${primary} mt-3`} onClick={() => void start()}>
              Start seeding
            </button>
          ) : (
            <div className="mt-3 space-y-3">
              <div className="flex flex-wrap gap-4">
                <label className="text-xs font-medium text-text-muted">
                  Choose the files
                  <input
                    type="file"
                    multiple
                    className="mt-1 block text-sm text-text-secondary"
                    onChange={(event) => setPicked(pickedFrom(event.target.files ?? []))}
                  />
                </label>
                <label className="text-xs font-medium text-text-muted">
                  Or the folder
                  <input
                    type="file"
                    multiple
                    className="mt-1 block text-sm text-text-secondary"
                    {...({ webkitdirectory: '' } as Record<string, string>)}
                    onChange={(event) => setPicked(pickedFrom(event.target.files ?? []))}
                  />
                </label>
              </div>
              {picked.length > 0 && unmatched.length > 0 ? (
                <div className="text-xs text-status-warning">
                  <p>
                    {unmatched.length} of this torrent&apos;s {view.files.length} {view.files.length === 1 ? 'file is' : 'files are'} not
                    among what you picked (same name and size):
                  </p>
                  <ul className="mt-1 list-disc pl-5">
                    {unmatched.slice(0, 5).map((file) => (
                      <li key={file.index} className="break-all">
                        {file.path} ({size(file.length)})
                      </li>
                    ))}
                    {unmatched.length > 5 ? <li>and {unmatched.length - 5} more</li> : null}
                  </ul>
                </div>
              ) : null}
              <button type="button" className={primary} disabled={!canSend} onClick={() => void start()}>
                {have > 0 ? 'Carry on uploading' : 'Upload to the seedbox'}
              </button>
            </div>
          )}
        </>
      ) : null}

      {error ? (
        <p className="mt-3 text-status-error" role="status">
          {error}
        </p>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <CopyMagnetButton magnetUri={view.magnet} />
        <span className="break-all text-xs text-text-muted">Infohash: {view.infohash}</span>
      </div>
    </section>
  );
}
