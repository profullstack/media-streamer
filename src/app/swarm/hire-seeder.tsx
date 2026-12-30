'use client';

/**
 * /swarm: hire a seeder.
 *
 * The way a person posts to the market. Name a torrent you may share (a
 * .torrent, a magnet and its size, or files on this device that a torrent is
 * made from right here), say on what basis and for how long, read the price,
 * agree, and pay. The server signs the claim and the offer with the
 * member's own key, which is sealed in their key vault, so a locked vault is
 * answered here with a link to unlock it.
 *
 * Everything goes through /api/openswarm/hire. Nothing is committed by asking
 * for a quote, and the quote says before any money moves whether our own
 * seedboxes would take the request.
 *
 * Files on this device are the one source with no swarm behind it: the torrent
 * is made in the browser (src/lib/torrent-create), so nobody else has the data.
 * A request posted that way does not leave the page for the payment. The
 * payment opens in another tab and the files upload from this one as soon as
 * it settles (./upload-files.tsx).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { COINPAY_ORIGIN, isCoinPayPaymentUrl } from '@/lib/seedbox/rental/checkout-url';
import { VaultText } from '@/components/vault-text';
import { DEFAULT_MAGNET_TRACKERS, toMagnet } from '@/lib/seedbox/magnet-input';
import { CopyMagnetButton } from '@/components/torrents/copy-magnet-button';
import { createTorrent, toBase64, type CreatedTorrent } from '@/lib/torrent-create/create';
import { pickedFrom, sourcesFrom, type Picked } from '@/lib/torrent-create/select';
import { UploadFiles } from './upload-files';

interface BasisChoice {
  basis: string;
  words: string;
  postable: boolean;
  houseTakes: boolean;
}

interface Quote {
  infohash: string;
  name: string | null;
  sizeBytes: number;
  sizeFrom: 'torrent' | 'index' | 'declared';
  days: number;
  priceUsdPerGibMonth: string;
  priceRaised: boolean;
  budgetUsd: string;
  feeUsd: string;
  totalUsd: string;
  chargeUsd: number;
  claimHours: number;
  house: { takes: boolean; reason: string | null };
}

interface MyRequest {
  offerId: string;
  description: string | null;
  sizeBytes: number;
  days: number;
  state: 'unpaid' | 'waiting' | 'listed' | 'seeded' | 'ended' | 'voided';
  seeders: number;
  fetching: number;
  claimWindowEndsAt: string | null;
  expiresAt: string;
  chargeUsd: number;
}

interface Overview {
  requests: MyRequest[];
  consent: string;
  claimHours: number;
  maxDays: number;
  bases: BasisChoice[];
}

const UNITS: Record<string, number> = { MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };

const card = 'rounded-lg border border-border-subtle bg-bg-secondary p-4';
const field =
  'w-full rounded-lg border border-border-default bg-bg-primary px-3 py-2 text-sm text-text-primary placeholder:text-text-muted';
const label = 'block text-xs font-medium text-text-muted';
const primary =
  'rounded-lg bg-accent-primary px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-primary/90 disabled:opacity-50';
const secondary =
  'rounded-lg border border-border-default px-3 py-1.5 text-xs font-medium text-text-secondary hover:border-accent-primary disabled:opacity-50';

function size(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  if (gib >= 10) return `${Math.round(gib)} GB`;
  if (gib >= 0.1) return `${gib.toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

function when(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

/** Where a request stands, in a sentence. */
function stateText(request: Pick<MyRequest, 'state' | 'seeders' | 'fetching' | 'claimWindowEndsAt' | 'expiresAt'>): string {
  switch (request.state) {
    case 'unpaid':
      return 'Not paid yet. Nothing is seeded until it is.';
    case 'waiting':
      return `Paid. Waiting out the claim window until ${when(request.claimWindowEndsAt)}.`;
    case 'listed':
      return request.fetching > 0 ? 'Paid. A seedbox has taken it and is fetching it.' : 'Paid. A seedbox picks it up within a few minutes.';
    case 'seeded':
      return `Being seeded by ${request.seeders} until ${when(request.expiresAt)}.`;
    case 'voided':
      return 'Voided. The claim was voided, and every offer and lease on it with it.';
    default:
      return 'Ended.';
  }
}

/** A .torrent as base64, without the data: prefix the API would have to strip. */
function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read that file'));
    reader.onload = () => resolve(String(reader.result ?? '').replace(/^data:[^,]*,/, ''));
    reader.readAsDataURL(file);
  });
}

async function json<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Failed (${res.status})`);
  return body;
}

/** Only ever CoinPay's own payment page, rebuilt from its path on the fixed origin. */
function paymentHref(paymentUrl: string): string {
  if (!isCoinPayPaymentUrl(paymentUrl)) throw new Error('Checkout is not available right now');
  return new URL(new URL(paymentUrl).pathname, COINPAY_ORIGIN).toString();
}

function goToPayment(paymentUrl: string): void {
  window.location.assign(paymentHref(paymentUrl));
}

/** Hand the browser a file it made itself. */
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

interface Known {
  found: boolean;
  infohash: string;
  name?: string | null;
  sizeBytes?: number;
  fileCount?: number | null;
  source?: 'index' | 'crawl' | 'seedbox';
}

const KNOWN_FROM: Record<string, string> = {
  index: 'our index',
  crawl: 'the DHT index',
  seedbox: 'one of our seedboxes, which already holds it',
};

export function HireSeeder(): React.ReactElement {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [source, setSource] = useState<'torrent' | 'magnet' | 'files'>('torrent');
  const [file, setFile] = useState<File | null>(null);
  // Files on this device: what was picked, what the torrent will be called, and the torrent once it is made.
  const [localFiles, setLocalFiles] = useState<Picked[]>([]);
  const [torrentName, setTorrentName] = useState('');
  const [made, setMade] = useState<CreatedTorrent | null>(null);
  const [hashing, setHashing] = useState<{ done: number; total: number } | null>(null);
  const hashStop = useRef<AbortController | null>(null);
  // A request just posted from local files: its payment page and the files to send once it is paid.
  const [posted, setPosted] = useState<{ offerId: string; payHref: string | null; files: Picked[] } | null>(null);
  const [magnet, setMagnet] = useState('');
  // What the site already knows about the pasted magnet or hash (name, size),
  // so the member is only asked for a size when nobody has it on record.
  const [known, setKnown] = useState<Known | null>(null);
  const [looking, setLooking] = useState(false);
  const [sizeValue, setSizeValue] = useState('');
  const [sizeUnit, setSizeUnit] = useState('GB');
  const [description, setDescription] = useState('');
  const [basis, setBasis] = useState('open-license');
  const [license, setLicense] = useState('');
  const [days, setDays] = useState('30');
  const [agree, setAgree] = useState(false);
  const [needsAgree, setNeedsAgree] = useState(false);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setOverview(await json<Overview>(await fetch('/api/openswarm/hire', { cache: 'no-store' })));
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : String(e) });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // A quote is for exactly what was typed: any edit withdraws it and the agreement with it.
  const edited = useCallback(() => {
    setQuote(null);
    setAgree(false);
    setNeedsAgree(false);
  }, []);

  const request = useCallback(async (): Promise<Record<string, unknown>> => {
    const common = { description, basis, license: license.trim() || undefined, visibility: 'public', days: Number(days) };
    if (source === 'torrent') {
      if (!file) throw new Error('Choose a .torrent file');
      return { ...common, torrent: await readAsBase64(file) };
    }
    if (source === 'files') {
      if (!made) throw new Error('Make the torrent from your files first');
      return { ...common, torrent: toBase64(made.torrent) };
    }
    // On record: the server looks the size up again itself, so none is sent.
    if (known?.found) return { ...common, magnet: magnet.trim() };
    return { ...common, magnet: magnet.trim(), sizeBytes: Math.round(Number(sizeValue) * (UNITS[sizeUnit] ?? 0)) };
  }, [source, file, made, magnet, known, sizeValue, sizeUnit, description, basis, license, days]);

  const selection = sourcesFrom(localFiles);

  /** A new selection: the torrent made from the old one no longer describes it. */
  const pickLocal = (files: Iterable<File>): void => {
    hashStop.current?.abort();
    const next = pickedFrom(files);
    setLocalFiles(next);
    setTorrentName(sourcesFrom(next).suggestedName);
    setMade(null);
    edited();
  };

  // Look the torrent up shortly after a magnet or a hash is pasted.
  useEffect(() => {
    setKnown(null);
    if (source !== 'magnet' || !toMagnet(magnet)) {
      setLooking(false);
      return;
    }
    let cancelled = false;
    setLooking(true);
    const timer = setTimeout(() => {
      fetch(`/api/openswarm/lookup?q=${encodeURIComponent(magnet.trim())}`, { cache: 'no-store' })
        .then((res) => (res.ok ? (res.json() as Promise<Known>) : null))
        .then((found) => {
          if (!cancelled) setKnown(found);
        })
        .catch(() => {
          // Could not ask: the size field stays, as it always was.
        })
        .finally(() => {
          if (!cancelled) setLooking(false);
        });
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [source, magnet]);

  const run = useCallback(async (key: string, work: () => Promise<string | void>) => {
    setBusy(key);
    setMessage(null);
    try {
      const done = await work();
      if (done) setMessage({ ok: true, text: done });
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  }, []);

  const post = (payload: Record<string, unknown>) =>
    fetch('/api/openswarm/hire', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });

  const getQuote = () =>
    run('quote', async () => {
      const body = await json<{ quote: Quote }>(await post({ ...(await request()), quoteOnly: true }));
      setQuote(body.quote);
    });

  const makeTorrent = () =>
    run('make', async () => {
      const control = new AbortController();
      hashStop.current = control;
      setMade(null);
      edited();
      setHashing({ done: 0, total: selection.totalBytes });
      try {
        let shown = 0;
        const torrent = await createTorrent(selection.sources, {
          name: selection.single ? selection.suggestedName : torrentName,
          trackers: DEFAULT_MAGNET_TRACKERS,
          createdBy: 'BitTorrented',
          creationDate: Date.now() / 1000,
          signal: control.signal,
          // A re-render per piece would cost more than the hashing.
          onProgress: (done, total) => {
            const now = Date.now();
            if (done === total || now - shown > 200) {
              shown = now;
              setHashing({ done, total });
            }
          },
        });
        setMade(torrent);
      } finally {
        setHashing(null);
      }
    });

  const submit = () => {
    // Nothing is signed without the box ticked: say so, rather than a dead button.
    if (!agree) {
      setNeedsAgree(true);
      return;
    }
    return run('submit', async () => {
      const body = await json<{ offerId: string; paymentUrl: string | null; paymentError: string | null }>(
        await post({ ...(await request()), consent: agree })
      );
      await load();
      setQuote(null);
      setAgree(false);
      if (source === 'files') {
        // Stay here: leaving for the payment page would drop the files this tab holds.
        setPosted({ offerId: body.offerId, payHref: body.paymentUrl ? paymentHref(body.paymentUrl) : null, files: localFiles });
        return;
      }
      if (!body.paymentUrl) return `Your request is saved, but the payment page could not be opened (${body.paymentError ?? 'try again'}). Pay for it from the list below.`;
      goToPayment(body.paymentUrl);
    });
  };

  const pay = (offerId: string) =>
    run(`pay-${offerId}`, async () => {
      const body = await json<{ paymentUrl: string }>(
        await fetch(`/api/openswarm/pay2seed/offers/${encodeURIComponent(offerId)}/checkout`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      );
      goToPayment(body.paymentUrl);
    });

  const chosen = overview?.bases.find((choice) => choice.basis === basis);

  return (
    <section className={card} aria-labelledby="hire-a-seeder">
      <h2 id="hire-a-seeder" className="text-lg font-medium text-text-primary">
        Hire a seeder
      </h2>
      <p className="mt-1 text-sm text-text-secondary">
        Pay to keep a torrent you may share online. You say what it is and on what basis you may share it, the claim is
        signed with your key, and a seeder is paid from your budget for every period it proves it still holds the
        data. What a proof here is: the hub asks its own seedbox whether it holds and seeds the torrent.
      </p>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <span className={label}>The torrent</span>
          <div className="mt-1 flex gap-4 text-sm text-text-secondary">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="hire-source"
                checked={source === 'torrent'}
                onChange={() => {
                  setSource('torrent');
                  edited();
                }}
              />
              A .torrent file
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="hire-source"
                checked={source === 'magnet'}
                onChange={() => {
                  setSource('magnet');
                  edited();
                }}
              />
              A magnet link or an infohash
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="hire-source"
                checked={source === 'files'}
                onChange={() => {
                  setSource('files');
                  edited();
                }}
              />
              Files on this device
            </label>
          </div>
        </div>

        {source === 'torrent' ? (
          <div className="sm:col-span-2">
            <label className={label} htmlFor="hire-file">
              .torrent file (its exact size and infohash are read from it)
            </label>
            <input
              id="hire-file"
              ref={fileInput}
              type="file"
              accept=".torrent,application/x-bittorrent"
              className="mt-1 block w-full text-sm text-text-secondary"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                edited();
              }}
            />
          </div>
        ) : source === 'files' ? (
          <div className="space-y-3 sm:col-span-2">
            <p className="text-xs text-text-muted">
              A torrent is made from the files right here in your browser, which gives you its magnet link straight away. Nothing
              is uploaded to make it. Once the request is paid, the files are sent to our seedbox, which seeds them.{' '}
              <a href="/seedboxes?tab=create" className="text-accent-primary hover:underline">
                Have your own seedbox? Seeding there is free
              </a>
              .
            </p>
            <div className="flex flex-wrap gap-4">
              <div>
                <label className={label} htmlFor="hire-local-files">
                  Choose files
                </label>
                <input
                  id="hire-local-files"
                  type="file"
                  multiple
                  className="mt-1 block text-sm text-text-secondary"
                  onChange={(event) => pickLocal(event.target.files ?? [])}
                />
              </div>
              <div>
                <label className={label} htmlFor="hire-local-folder">
                  Or a whole folder
                </label>
                <input
                  id="hire-local-folder"
                  type="file"
                  multiple
                  className="mt-1 block text-sm text-text-secondary"
                  {...({ webkitdirectory: '' } as Record<string, string>)}
                  onChange={(event) => pickLocal(event.target.files ?? [])}
                />
              </div>
            </div>
            {localFiles.length > 0 ? (
              <>
                <p className="text-sm text-text-secondary">
                  {localFiles.length} {localFiles.length === 1 ? 'file' : 'files'}, {size(selection.totalBytes)}.
                </p>
                {selection.single ? null : (
                  <div>
                    <label className={label} htmlFor="hire-torrent-name">
                      Name of the torrent (the folder people get)
                    </label>
                    <input
                      id="hire-torrent-name"
                      className={`${field} mt-1`}
                      maxLength={200}
                      value={torrentName}
                      onChange={(event) => {
                        setTorrentName(event.target.value);
                        setMade(null);
                        edited();
                      }}
                    />
                  </div>
                )}
                {hashing ? (
                  <div>
                    <p className="text-xs text-text-muted" role="status">
                      Reading your files: {hashing.total > 0 ? Math.floor((hashing.done / hashing.total) * 100) : 0} percent of{' '}
                      {size(hashing.total)}
                    </p>
                    <button type="button" className={`${secondary} mt-2`} onClick={() => hashStop.current?.abort()}>
                      Stop
                    </button>
                  </div>
                ) : made ? null : (
                  <button type="button" className={secondary} disabled={busy !== null} onClick={makeTorrent}>
                    Make the torrent
                  </button>
                )}
              </>
            ) : null}
            {made ? (
              <div className="rounded-lg border border-border-subtle bg-bg-primary p-3 text-sm text-text-secondary">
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
                <p className="mt-2 text-xs text-text-muted">
                  The link works once somebody seeds the files: you, in your own client with the .torrent, or our seedbox when you
                  post and pay for the request below.
                </p>
              </div>
            ) : null}
          </div>
        ) : (
          <>
            <div className="sm:col-span-2">
              <label className={label} htmlFor="hire-magnet">
                Magnet link or infohash
              </label>
              <input
                id="hire-magnet"
                className={`${field} mt-1`}
                value={magnet}
                placeholder="magnet:?xt=urn:btih:... or the 40 character hash on its own"
                onChange={(event) => {
                  setMagnet(event.target.value);
                  edited();
                }}
              />
            </div>
            {looking ? (
              <p className="text-xs text-text-muted sm:col-span-2">Looking this torrent up…</p>
            ) : known?.found ? (
              <p className="text-sm text-text-secondary sm:col-span-2">
                Found: <span className="text-text-primary">{known.name ?? 'an unnamed torrent'}</span>, {size(known.sizeBytes ?? 0)}
                {known.fileCount ? `, ${known.fileCount} ${known.fileCount === 1 ? 'file' : 'files'}` : ''}. The size is from{' '}
                {KNOWN_FROM[known.source ?? 'index']}, so you do not need to give it.
              </p>
            ) : (
              <div className="sm:col-span-2">
                <label className={label} htmlFor="hire-size">
                  Size (we do not have this torrent on record, and a magnet or a hash does not say; a seeder that finds more
                  than 5 percent over this fails the period)
                </label>
                <div className="mt-1 flex gap-2">
                  <input
                    id="hire-size"
                    className={field}
                    inputMode="decimal"
                    value={sizeValue}
                    placeholder="4.7"
                    onChange={(event) => {
                      setSizeValue(event.target.value);
                      edited();
                    }}
                  />
                  <select
                    aria-label="Size unit"
                    className={`${field} w-24`}
                    value={sizeUnit}
                    onChange={(event) => {
                      setSizeUnit(event.target.value);
                      edited();
                    }}
                  >
                    {Object.keys(UNITS).map((unit) => (
                      <option key={unit}>{unit}</option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </>
        )}

        <div className="sm:col-span-2">
          <label className={label} htmlFor="hire-description">
            What it is, in a line (shown on the market)
          </label>
          <input
            id="hire-description"
            className={`${field} mt-1`}
            maxLength={280}
            value={description}
            onChange={(event) => {
              setDescription(event.target.value);
              edited();
            }}
          />
        </div>

        <div>
          <label className={label} htmlFor="hire-basis">
            On what basis you may share it
          </label>
          <select
            id="hire-basis"
            className={`${field} mt-1`}
            value={basis}
            onChange={(event) => {
              setBasis(event.target.value);
              edited();
            }}
          >
            {(overview?.bases ?? []).map((choice) => (
              <option key={choice.basis} value={choice.basis} disabled={!choice.postable}>
                {choice.words}
                {choice.postable ? '' : ' (private swarms only)'}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={label} htmlFor="hire-license">
            Licence (SPDX identifier{basis === 'open-license' ? ', required' : ', optional'})
          </label>
          <input
            id="hire-license"
            className={`${field} mt-1`}
            value={license}
            placeholder="CC-BY-4.0"
            onChange={(event) => {
              setLicense(event.target.value);
              edited();
            }}
          />
        </div>

        <div>
          <label className={label} htmlFor="hire-days">
            Days to keep it (1 to {overview?.maxDays ?? 365})
          </label>
          <input
            id="hire-days"
            className={`${field} mt-1`}
            inputMode="numeric"
            value={days}
            onChange={(event) => {
              setDays(event.target.value);
              edited();
            }}
          />
        </div>

        <fieldset>
          <legend className={label}>Visibility</legend>
          <div className="mt-2 flex flex-col gap-1 text-sm text-text-secondary">
            <label className="flex items-center gap-2">
              <input type="radio" name="hire-visibility" checked readOnly />
              Public, readable by anyone
            </label>
            <label className="flex items-center gap-2 text-text-muted">
              <input type="radio" name="hire-visibility" disabled />
              Private, ciphertext only
            </label>
            <p className="text-xs text-text-muted">
              A private swarm is named by its file key and signed by its publisher, which a .torrent or a magnet does
              not carry, so it cannot be posted from this form.
            </p>
          </div>
        </fieldset>
      </div>

      {chosen && !chosen.houseTakes ? (
        <p className="mt-3 text-sm text-status-warning">
          Our seedboxes only take requests under an open licence or in the public domain. A request on this basis is
          listed for other seeders, and none are connected to this hub yet, so it may never be seeded.
        </p>
      ) : null}

      <div className="mt-4">
        <button type="button" className={secondary} disabled={busy !== null} onClick={getQuote}>
          {busy === 'quote' ? 'Working it out…' : 'Show the price'}
        </button>
      </div>

      {quote ? (
        <div className="mt-4 rounded-lg border border-border-subtle bg-bg-primary p-4 text-sm text-text-secondary">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-3">
            <div>
              <dt className="text-text-muted">Size</dt>
              <dd>
                {size(quote.sizeBytes)}
                {quote.sizeFrom === 'declared' ? ' (as you gave it)' : quote.sizeFrom === 'index' ? ' (on record)' : ''}
              </dd>
            </div>
            <div>
              <dt className="text-text-muted">Kept for</dt>
              <dd>{quote.days} days</dd>
            </div>
            <div>
              <dt className="text-text-muted">Per GiB-month</dt>
              <dd>${quote.priceUsdPerGibMonth}</dd>
            </div>
            <div>
              <dt className="text-text-muted">Budget for the seeder</dt>
              <dd>${quote.budgetUsd}</dd>
            </div>
            <div>
              <dt className="text-text-muted">Our part, 20% of what you pay</dt>
              <dd>${quote.feeUsd}</dd>
            </div>
            <div>
              <dt className="text-text-muted">You pay</dt>
              <dd className="font-medium text-text-primary">${quote.chargeUsd.toFixed(2)}</dd>
            </div>
          </dl>
          <p className="mt-2 break-all text-xs text-text-muted">Infohash: {quote.infohash}</p>
          {quote.priceRaised ? (
            <p className="mt-2 text-xs text-text-muted">
              The price is $1 a month per torrent for anything up to 100 GB, so the rate per GiB-month is higher for a small one. Fewer than 30 days costs the same as 30.
            </p>
          ) : null}
          <p className="mt-2 text-xs text-text-muted">
            {quote.claimHours > 0
              ? `The term starts when the claim window ends, ${quote.claimHours} hours after you post.`
              : 'The term starts when you post, and seeding starts within minutes of the payment settling.'}{' '}
            A period that is not proven is not paid for; paying back what a request did not spend is not automatic yet.
          </p>
          {quote.house.takes ? null : (
            <p className="mt-2 text-status-warning">
              {quote.house.reason} No other seeder is connected yet, so this request cannot be posted.
            </p>
          )}

          <label className="mt-3 flex items-start gap-2 text-text-primary">
            <input type="checkbox" className="mt-1" checked={agree} onChange={(event) => setAgree(event.target.checked)} />
            <span>{overview?.consent}</span>
          </label>
          <p className="mt-2 text-xs text-text-muted">
            The tracker addresses in the torrent are published with the request, so a seeder can find the swarm.
          </p>
          <button type="button" className={`${primary} mt-3`} disabled={busy !== null || !quote.house.takes} onClick={submit}>
            {busy === 'submit' ? 'Signing…' : 'Sign and go to payment'}
          </button>
          {/* A grey button must say why, right where it is: the reason above scrolls out of sight. */}
          {quote.house.takes ? null : (
            <p className="mt-2 text-sm text-status-warning">You cannot pay for this one: {quote.house.reason}</p>
          )}
          {needsAgree && !agree ? (
            <p role="alert" className="mt-2 text-sm text-status-error">
              Tick the box above to agree first, then press the button again.
            </p>
          ) : null}
        </div>
      ) : null}

      {message ? (
        <p className={`mt-3 text-sm ${message.ok ? 'text-text-secondary' : 'text-status-error'}`} role="status">
          <VaultText text={message.text} />
        </p>
      ) : null}

      {posted ? (
        <div className="mt-4 space-y-3 rounded-lg border border-border-subtle bg-bg-primary p-4 text-sm text-text-secondary">
          <p className="font-medium text-text-primary">Your request is posted. Two things are left.</p>
          <p>
            1.{' '}
            {posted.payHref ? (
              <a href={posted.payHref} target="_blank" rel="noreferrer" className="text-accent-primary hover:underline">
                Pay for it (opens in a new tab)
              </a>
            ) : (
              'Pay for it from the list below (the payment page could not be opened just now).'
            )}
          </p>
          <p>2. Keep this tab open. Your files start uploading to our seedbox as soon as the payment settles.</p>
          <UploadFiles offerId={posted.offerId} initialFiles={posted.files} autoStart />
        </div>
      ) : null}

      <h3 className="mt-6 text-sm font-medium text-text-primary">Your requests</h3>
      {overview && overview.requests.length ? (
        <ul className="mt-2 space-y-2">
          {overview.requests.map((mine) => (
            <li key={mine.offerId} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-subtle p-3 text-sm">
              <div className="min-w-0">
                <a href={`/swarm/${encodeURIComponent(mine.offerId)}`} className="font-medium text-text-primary hover:underline">
                  {mine.description || 'An unnamed swarm'}
                </a>
                <p className="text-xs text-text-muted">
                  {size(mine.sizeBytes)} for {mine.days} days. {stateText(mine)}
                  {mine.state === 'listed' || mine.state === 'waiting' ? (
                    <>
                      {' '}
                      <a href={`/swarm/${encodeURIComponent(mine.offerId)}#upload`} className="text-accent-primary hover:underline">
                        Made it yourself? Upload the files.
                      </a>
                    </>
                  ) : null}
                </p>
              </div>
              {mine.state === 'unpaid' ? (
                <button type="button" className={secondary} disabled={busy !== null} onClick={() => pay(mine.offerId)}>
                  {busy === `pay-${mine.offerId}` ? 'Opening…' : `Pay $${mine.chargeUsd.toFixed(2)}`}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-sm text-text-muted">{overview ? 'You have not posted a request yet.' : 'Loading…'}</p>
      )}
    </section>
  );
}
