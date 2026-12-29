'use client';

/**
 * Seedboxes → Add: seed your own files.
 *
 * The form above this takes a torrent somebody already made. This one starts
 * from files on the device: it makes the torrent here in the browser
 * (src/lib/torrent-create), shows its magnet, and sends the files to the
 * member's own seedbox, which seeds them with no time limit. Every other box
 * the account has is then handed the same torrent, so it starts life with as
 * many seeders as the member has boxes.
 *
 * Nothing is paid for: the boxes are the member's own. Paying somebody else's
 * box to hold a torrent is /swarm.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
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

function size(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(bytes >= 10 * 1024 ** 2 ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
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
  // The upload once a box has taken it: the API to send to, and the files and torrent it was started with.
  const [upload, setUpload] = useState<{ api: string; files: Picked[]; torrent: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
    setUpload(null);
    setError(null);
  };

  const make = useCallback(async (): Promise<void> => {
    const control = new AbortController();
    stop.current = control;
    setMade(null);
    setUpload(null);
    setError(null);
    setHashing({ done: 0, total: selection.totalBytes });
    try {
      let shown = 0;
      setMade(
        await createTorrent(selection.sources, {
          name: selection.single ? selection.suggestedName : name,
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
        })
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setHashing(null);
    }
  }, [name, selection]);

  const seed = useCallback(async (): Promise<void> => {
    if (!made) return;
    setBusy(true);
    setError(null);
    try {
      const torrent = toBase64(made.torrent);
      const res = await fetch('/api/seedbox/own-seed', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ torrent }),
      });
      const body = (await res.json().catch(() => ({}))) as { api?: string; error?: string };
      if (!res.ok || !body.api) throw new Error(body.error ?? `Failed (${res.status})`);
      setUpload({ api: body.api, files, torrent });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [files, made]);

  const boxes = targets ?? [];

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
          {boxes.length > 1 ? ' The files are uploaded to one, and the others copy them from it.' : ''}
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
                  setUpload(null);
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
            <button type="button" className={secondary} onClick={() => void make()}>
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
          {upload ? null : (
            <button type="button" className={`${primary} mt-3`} disabled={busy || boxes.length === 0} onClick={() => void seed()}>
              {busy ? 'Asking your seedbox…' : boxes.length > 1 ? `Seed it on all ${boxes.length} of my boxes` : 'Seed it on my seedbox'}
            </button>
          )}
        </div>
      ) : null}

      {error ? (
        <p className="mt-3 text-sm text-status-error" role="status">
          <VaultText text={error} />
        </p>
      ) : null}

      {upload ? (
        <div className="mt-4">
          <UploadFiles api={upload.api} own finishBody={{ torrent: upload.torrent }} initialFiles={upload.files} autoStart />
        </div>
      ) : null}
    </section>
  );
}
