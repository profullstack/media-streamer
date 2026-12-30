'use client';

/**
 * Seedboxes → Add: seed your own files.
 *
 * The form above this takes a torrent somebody already made. This one starts
 * from files on the device: it makes the torrent here in the browser
 * (src/lib/torrent-create), shows its magnet, and sends the files to the
 * member's own seedbox, which seeds them with no time limit. With more than
 * one box the files are uploaded once, and every other box copies them from
 * the first, so the torrent starts life with as many seeders as the member has
 * boxes without the upload being repeated (src/lib/seedbox/own-seed.ts).
 *
 * The page says at every step whether the torrent is seeding yet. It did not
 * at first, and the person it was built for took an upload that was an eighth
 * done for a torrent seeded on five boxes.
 *
 * Nothing is paid for: the boxes are the member's own. Paying somebody else's
 * box to hold a torrent is /swarm.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CopyMagnetButton } from '@/components/torrents/copy-magnet-button';
import { DEFAULT_MAGNET_TRACKERS } from '@/lib/seedbox/magnet-input';
import { createTorrent, toBase64, type CreatedTorrent } from '@/lib/torrent-create/create';
import { pickedFrom, sourcesFrom, type Picked } from '@/lib/torrent-create/select';
import { VaultText } from '@/components/vault-text';
import { UploadFiles } from '../swarm/upload-files';

interface Target {
  id: string;
  label: string;
  kind: 'own' | 'pool';
}

const field =
  'w-full rounded-lg border border-border-default bg-bg-primary px-3 py-2 text-sm text-text-primary placeholder:text-text-muted';
const label = 'block text-xs font-medium text-text-muted';
const primary =
  'rounded-lg bg-accent-primary px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-primary/90 disabled:opacity-50';
const secondary =
  'rounded-lg border border-border-default px-3 py-1.5 text-xs font-medium text-text-secondary hover:border-accent-primary disabled:opacity-50';

const SEEDER_WORDS: Record<string, string> = {
  seeding: 'seeding, no time limit',
  fetching: 'copying it from your other box',
  waiting: 'has the torrent, looking for the box with the files',
  absent: 'does not have it',
  unreachable: 'did not answer',
};
/** Stop watching the other boxes after this many looks: about ten minutes. */
const SPREAD_LOOKS = 120;

function size(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(bytes >= 10 * 1024 ** 2 ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** What a box answers when it already holds a different torrent in a folder of this name. */
const NAME_TAKEN = /name already in use/i;

/** The next free name: "Album" -> "Album (v2)" -> "Album (v3)", before the extension when it is one file. */
export function nextName(name: string, taken: Iterable<string>, single: boolean): string {
  const used = new Set(Array.from(taken, (one) => one.normalize('NFC').toLowerCase()));
  const extension = single ? (/\.[a-z0-9]{1,5}$/i.exec(name)?.[0] ?? '') : '';
  const base = name.slice(0, name.length - extension.length).replace(/ \(v\d+\)$/, '');
  for (let version = 2; ; version += 1) {
    const candidate = `${base} (v${version})${extension}`;
    if (!used.has(candidate.normalize('NFC').toLowerCase())) return candidate;
  }
}

function saveFile(bytes: Uint8Array, name: string): void {
  const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: 'application/x-bittorrent' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function SeedMyFiles(): React.ReactElement {
  const [targets, setTargets] = useState<Target[] | null>(null);
  const [files, setFiles] = useState<Picked[]>([]);
  const [name, setName] = useState('');
  const [made, setMade] = useState<CreatedTorrent | null>(null);
  const [hashing, setHashing] = useState<{ done: number; total: number } | null>(null);
  // One run: the torrent and files it was started with, and the box taking the upload (`at`, with its API).
  const [run, setRun] = useState<{ torrent: string; files: Picked[]; at: number; api: string | null } | null>(null);
  // Boxes that refused the upload in this run, with what each said.
  const [progress, setProgress] = useState<Record<string, { status: 'uploading' | 'seeding' | 'failed'; error?: string }>>({});
  // Once the upload's box is seeding: what every box says about the torrent, the upload's own first.
  const [seeders, setSeeders] = useState<{ label: string; status: string; progress: number; peers: number }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Said when the torrent was given another name because the boxes had one of that name.
  const [renamed, setRenamed] = useState<string | null>(null);
  const stop = useRef<AbortController | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/seedbox/own-seed', { cache: 'no-store' })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as { targets?: Target[]; error?: string };
        if (cancelled) return;
        if (res.ok) setTargets(body.targets ?? []);
        else {
          setTargets([]);
          // A locked vault says so in words the member can act on.
          if (res.status === 423 && body.error) setError(body.error);
        }
      })
      .catch(() => {
        if (!cancelled) setTargets([]);
      });
    return () => {
      cancelled = true;
      stop.current?.abort();
    };
  }, []);

  const selection = sourcesFrom(files);

  const pick = (list: Iterable<File>): void => {
    stop.current?.abort();
    const next = pickedFrom(list);
    setFiles(next);
    setName(sourcesFrom(next).suggestedName);
    setMade(null);
    setRun(null);
    setProgress({});
    setSeeders(null);
    setError(null);
    setRenamed(null);
  };

  const make = useCallback(async (called: string): Promise<CreatedTorrent | null> => {
    const control = new AbortController();
    stop.current = control;
    setMade(null);
    setRun(null);
    setProgress({});
    setSeeders(null);
    setError(null);
    setRenamed(null);
    setHashing({ done: 0, total: selection.totalBytes });
    try {
      let shown = 0;
      const torrent = await createTorrent(selection.sources, {
        name: called,
        trackers: DEFAULT_MAGNET_TRACKERS,
        createdBy: 'BitTorrented',
        creationDate: Date.now() / 1000,
        signal: control.signal,
        onProgress: (done, total) => {
          const now = Date.now();
          if (done === total || now - shown > 200) {
            shown = now;
            setHashing({ done, total });
          }
        },
      });
      setMade(torrent);
      return torrent;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setHashing(null);
    }
  }, [selection]);

  const boxes = useMemo(() => targets ?? [], [targets]);

  /**
   * Move the run to box number `at`: ask it to take the upload, and show the
   * panel that sends the files. A box that refuses (down, full, an old
   * torlink) is marked with what it said and the run goes on to the next. The
   * name being taken is not one box's trouble: a box that takes the upload would
   * hand it to one that cannot, so that ends the round and `seed` renames it.
   */
  const startBox = useCallback(
    async (torrent: string, sending: Picked[], at: number): Promise<'name-taken' | undefined> => {
      for (let index = at; index < boxes.length; index += 1) {
        const box = boxes[index] as Target;
        setBusy(true);
        try {
          const res = await fetch('/api/seedbox/own-seed', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ torrent, target: box.id }),
          });
          const body = (await res.json().catch(() => ({}))) as { api?: string; error?: string };
          if (!res.ok || !body.api) throw new Error(body.error ?? `Failed (${res.status})`);
          setProgress((current) => ({ ...current, [box.id]: { status: 'uploading' } }));
          setRun({ torrent, files: sending, at: index, api: body.api });
          return undefined;
        } catch (e) {
          const said = e instanceof Error ? e.message : String(e);
          if (NAME_TAKEN.test(said)) return 'name-taken';
          setProgress((current) => ({ ...current, [box.id]: { status: 'failed', error: said } }));
        } finally {
          setBusy(false);
        }
      }
      // Past the last box: nothing left to send to.
      setRun({ torrent, files: sending, at: boxes.length, api: null });
      return undefined;
    },
    [boxes]
  );

  const seed = async (): Promise<void> => {
    if (!made) return;
    setError(null);
    setProgress({});
    setSeeders(null);
    const first = made.name;
    const tried = [first];
    let torrent = made;
    while ((await startBox(toBase64(torrent.torrent), files, 0)) === 'name-taken') {
      if (tried.length > 5) {
        setError('Your boxes already have torrents with this name. Give this one another name and make it again.');
        return;
      }
      setBusy(true);
      try {
        // Every name on every box, so one new name is enough. Without the list, the names tried so far.
        const listed = await fetch('/api/seedbox/own-seed/overview', { cache: 'no-store' })
          .then(async (res) => (res.ok ? ((await res.json()) as { boxes?: { torrents: { name: string | null }[] }[] }) : {}))
          .catch(() => ({}) as { boxes?: { torrents: { name: string | null }[] }[] });
        const onBoxes = (listed.boxes ?? []).flatMap((box) => box.torrents.flatMap((one) => (one.name ? [one.name] : [])));
        const next = nextName(torrent.name, [...onBoxes, ...tried], selection.single);
        const again = await make(next);
        if (!again) return;
        torrent = again;
        tried.push(next);
        if (!selection.single) setName(next);
        setRenamed(`Your boxes already have a different torrent called "${first}", so this one is called "${next}". The old one keeps seeding.`);
      } finally {
        setBusy(false);
      }
    }
  };

  /** Give up on the box taking the upload and try the next one. */
  const skip = (): void => {
    if (!run || run.at >= boxes.length) return;
    const box = boxes[run.at] as Target;
    setProgress((current) => ({ ...current, [box.id]: { status: 'failed', error: 'you skipped it' } }));
    void startBox(run.torrent, run.files, run.at + 1);
  };

  // The upload's box is seeding and the others were handed the torrent: watch
  // them catch up. A box that never finds the data is not asked about for ever.
  const api = run?.api ?? null;
  const watching = seeders !== null && seeders.some((seeder) => seeder.status === 'fetching' || seeder.status === 'waiting');
  const looks = useRef(0);
  const look = useCallback(async (): Promise<void> => {
    if (!api) return;
    try {
      const res = await fetch(api, { cache: 'no-store' });
      const body = (await res.json().catch(() => ({}))) as { seeders?: { label: string; status: string; progress: number; peers: number }[] };
      if (res.ok && Array.isArray(body.seeders) && body.seeders.length > 0) setSeeders(body.seeders);
    } catch {
      // Asked again on the next turn.
    }
  }, [api]);
  useEffect(() => {
    if (!watching) return;
    const timer = setInterval(() => {
      if ((looks.current += 1) <= SPREAD_LOOKS) void look();
    }, 5000);
    return () => clearInterval(timer);
  }, [watching, look]);

  const uploadBox = run && run.at < boxes.length ? (boxes[run.at] as Target) : null;
  const seedingOn = (seeders ?? []).filter((seeder) => seeder.status === 'seeding').length;
  const nobodyTookIt = run !== null && run.at >= boxes.length;

  return (
    <section className="rounded-lg border border-border-subtle bg-bg-secondary p-4" aria-labelledby="seed-my-files">
      <h2 id="seed-my-files" className="text-lg font-medium text-text-primary">
        Seed your own files
      </h2>
      <p className="mt-1 text-sm text-text-secondary">
        Pick files or a folder on this device. A torrent is made from them right here in your browser, which gives you a magnet
        link straight away, and the files are then sent to your own seedbox. It seeds them with no time limit, and nothing is
        charged: the box is yours.
      </p>

      {targets === null ? (
        <p className="mt-3 text-sm text-text-muted">Looking for your seedboxes…</p>
      ) : boxes.length === 0 ? (
        <p className="mt-3 text-sm text-status-warning">
          No seedbox with an HTTP API is connected to this account yet. Connect one under Setup, then come back here. You can still
          make the torrent and seed it from your own client.
        </p>
      ) : (
        <p className="mt-3 text-sm text-text-secondary">
          {boxes.length === 1 ? 'It will seed on ' : `It will seed on all ${boxes.length} of your boxes: `}
          <span className="text-text-primary">{boxes.map((box) => box.label).join(', ')}</span>.
          {boxes.length > 1 ? ' You upload the files once; the other boxes copy them from the first.' : ''}
        </p>
      )}

      <div className="mt-4 flex flex-wrap gap-4">
        <div>
          <label className={label} htmlFor="seed-local-files">
            Choose files
          </label>
          <input id="seed-local-files" type="file" multiple className="mt-1 block text-sm text-text-secondary" onChange={(event) => pick(event.target.files ?? [])} />
        </div>
        <div>
          <label className={label} htmlFor="seed-local-folder">
            Or a whole folder
          </label>
          <input
            id="seed-local-folder"
            type="file"
            multiple
            className="mt-1 block text-sm text-text-secondary"
            {...({ webkitdirectory: '' } as Record<string, string>)}
            onChange={(event) => pick(event.target.files ?? [])}
          />
        </div>
      </div>

      {files.length > 0 ? (
        <div className="mt-3 space-y-3">
          <p className="text-sm text-text-secondary">
            {files.length} {files.length === 1 ? 'file' : 'files'}, {size(selection.totalBytes)}.
          </p>
          {selection.single ? null : (
            <div>
              <label className={label} htmlFor="seed-torrent-name">
                Name of the torrent (the folder people get)
              </label>
              <input
                id="seed-torrent-name"
                className={`${field} mt-1`}
                maxLength={200}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setMade(null);
                  setRun(null);
    setProgress({});
    setSeeders(null);
                }}
              />
            </div>
          )}
          {hashing ? (
            <div>
              <p className="text-xs text-text-muted" role="status">
                Reading your files: {hashing.total > 0 ? Math.floor((hashing.done / hashing.total) * 100) : 0} percent of {size(hashing.total)}
              </p>
              <button type="button" className={`${secondary} mt-2`} onClick={() => stop.current?.abort()}>
                Stop
              </button>
            </div>
          ) : made ? null : (
            <button type="button" className={secondary} onClick={() => void make(selection.single ? selection.suggestedName : name)}>
              Make the torrent
            </button>
          )}
        </div>
      ) : null}

      {made ? (
        <div className="mt-3 rounded-lg border border-border-subtle bg-bg-primary p-3 text-sm text-text-secondary">
          <p className="text-text-primary">
            {made.name}: {made.files.length} {made.files.length === 1 ? 'file' : 'files'}, {size(made.totalBytes)}
          </p>
          <p className="mt-1 break-all text-xs text-text-muted">Infohash: {made.infoHash}</p>
          <p className="mt-1 break-all text-xs text-text-muted">{made.magnet}</p>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <CopyMagnetButton magnetUri={made.magnet} />
            <button type="button" className={secondary} onClick={() => saveFile(made.torrent, `${made.name}.torrent`)}>
              Download the .torrent
            </button>
          </div>
          {run ? null : (
            <button type="button" className={`${primary} mt-3`} disabled={busy || boxes.length === 0} onClick={() => void seed()}>
              {busy ? 'Asking your seedbox…' : boxes.length > 1 ? `Seed it on all ${boxes.length} of my boxes` : 'Seed it on my seedbox'}
            </button>
          )}
        </div>
      ) : null}

      {renamed ? (
        <p className="mt-3 text-sm text-text-secondary" role="status">
          {renamed}
        </p>
      ) : null}

      {error ? (
        <p className="mt-3 text-sm text-status-error" role="status">
          <VaultText text={error} />
        </p>
      ) : null}

      {run ? (
        <div className="mt-4 space-y-3">
          <div className="rounded-lg border border-border-subtle bg-bg-primary p-3">
            <h3 className="text-sm font-semibold text-text-primary" role="status">
              {seeders
                ? `Seeding on ${seedingOn} of ${seeders.length} ${seeders.length === 1 ? 'box' : 'boxes'}, with no time limit`
                : nobodyTookIt
                  ? 'Not seeding: none of your boxes took the upload'
                  : `Not seeding yet: uploading to ${uploadBox?.label ?? 'your seedbox'}`}
            </h3>
            {seeders ? (
              <ul className="mt-2 space-y-1 text-xs text-text-secondary">
                {seeders.map((seeder, index) => (
                  <li key={`${seeder.label}:${index}`}>
                    <span className="text-text-primary">{seeder.label}</span>: {SEEDER_WORDS[seeder.status] ?? seeder.status}
                    {seeder.status === 'fetching' ? ` (${Math.round(seeder.progress)} percent)` : ''}
                    {seeder.status === 'seeding' ? `, ${seeder.peers} ${seeder.peers === 1 ? 'peer' : 'peers'} connected` : ''}
                  </li>
                ))}
              </ul>
            ) : (
              <>
                <p className="mt-1 text-xs text-text-muted">
                  Nobody can download this torrent until the upload below reaches 100 percent. Keep this tab open.
                  {boxes.length > 1 ? ' Your other boxes copy it from this one as soon as it is done.' : ''}
                </p>
                <ul className="mt-2 space-y-1 text-xs text-text-secondary">
                  {boxes.map((box) => {
                    const state = progress[box.id];
                    return (
                      <li key={box.id}>
                        <span className="text-text-primary">{box.label}</span>:{' '}
                        {state?.status === 'failed'
                          ? `would not take the upload (${state.error ?? 'it refused'})`
                          : box.id === uploadBox?.id
                            ? 'receiving your upload'
                            : 'gets a copy when the upload is done'}
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
            {seeders && watching ? (
              <p className="mt-2 text-xs text-text-muted">The other boxes are copying it from the first. This list updates by itself.</p>
            ) : null}
          </div>
          {run.api ? (
            <>
              <UploadFiles
                key={run.api}
                api={run.api}
                own
                finishBody={{ torrent: run.torrent }}
                initialFiles={run.files}
                autoStart
                onSeeding={() => void look()}
              />
              {!seeders && boxes.length > 1 && run.at < boxes.length - 1 ? (
                <button type="button" className={secondary} disabled={busy} onClick={skip}>
                  Upload to a different box instead
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
