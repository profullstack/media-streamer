'use client';

/**
 * Seedboxes -> BitTorrented seedbox: capacity on our own server, prepaid per GB.
 *
 * Accept the rental terms, buy a GB pack, add magnets, download finished files. Every
 * call goes through /api/seedbox/rental; the host itself is never reachable from here.
 */

import { useCallback, useEffect, useState } from 'react';
import { DMCA_CONTACT_EMAIL, RENTAL_TERMS, RENTAL_TERMS_VERSION } from '@/lib/seedbox/rental/terms';
import { formatGb, formatRate, formatUsd } from '@/lib/seedbox/rental/pricing';
import { COINPAY_ORIGIN, isCoinPayPaymentUrl } from '@/lib/seedbox/rental/checkout-url';
import { cn } from '@/lib/utils';
import { VaultText } from '@/components/vault-text';

interface Overview {
  hosts: { id: string; label: string; region: string; priceUsdPerGb: number; available: boolean }[];
  balance: { gbPurchased: number; gbUsed: number; remainingGb: number };
  termsVersion: string;
  termsAccepted: boolean;
  packs: { gb: number; priceUsd: number }[];
  priceUsdPerGb: number | null;
}

interface Torrent {
  id: string;
  name: string | null;
  status: 'active' | 'paused' | 'complete' | 'conflict' | 'removed';
  progress: number;
  peers: number;
  speed: number;
  sizeBytes: number | null;
  charged: boolean;
  ready: boolean;
}

interface FileEntry {
  path: string;
  size: number;
}

const card = 'rounded-xl border border-border-subtle bg-bg-secondary p-5';
const primary =
  'rounded-lg bg-accent-primary px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-primary/90 disabled:opacity-50';
const secondary =
  'rounded-lg border border-border-default px-3 py-1.5 text-xs font-medium text-text-secondary hover:border-accent-primary disabled:opacity-50';

function size(bytes: number | null): string {
  return bytes == null ? '' : formatGb(bytes / 1e9);
}

function statusText(t: Torrent): string {
  switch (t.status) {
    case 'complete':
      return t.charged ? `Finished, ${size(t.sizeBytes)} charged` : 'Finished';
    case 'paused':
      return 'Paused: out of GB';
    case 'conflict':
      return 'Refused: its name clashes with another download on the server';
    default:
      return `${Math.round(t.progress)}% · ${t.peers} peers`;
  }
}

async function json<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Failed (${res.status})`);
  return body;
}

function Files({ torrentId }: { torrentId: string }): React.ReactElement {
  const [files, setFiles] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void fetch(`/api/seedbox/rental/torrents/${encodeURIComponent(torrentId)}/files`, { cache: 'no-store' })
      .then((res) => json<{ files: FileEntry[] }>(res))
      .then((body) => setFiles(body.files))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [torrentId]);
  if (error) return <p className="mt-2 text-xs text-status-error"><VaultText text={error} /></p>;
  if (!files) return <p className="mt-2 text-xs text-text-muted">Loading files…</p>;
  return (
    <ul className="mt-2 flex flex-col gap-1">
      {files.map((f) => (
        <li key={f.path || 'file'} className="flex items-center justify-between gap-3 text-xs">
          <span className="min-w-0 truncate text-text-primary" title={f.path}>
            {f.path || 'File'}
          </span>
          <a
            className="shrink-0 text-accent-primary hover:underline"
            href={`/api/seedbox/rental/torrents/${encodeURIComponent(torrentId)}/files?path=${encodeURIComponent(f.path)}`}
          >
            Download ({size(f.size)})
          </a>
        </li>
      ))}
    </ul>
  );
}

export function HostedSeedbox(): React.ReactElement {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [torrents, setTorrents] = useState<Torrent[]>([]);
  const [agree, setAgree] = useState(false);
  const [magnet, setMagnet] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setOverview(await json<Overview>(await fetch('/api/seedbox/rental', { cache: 'no-store' })));
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : String(e) });
    }
  }, []);

  const loadTorrents = useCallback(async () => {
    try {
      const body = await json<{ torrents: Torrent[] }>(await fetch('/api/seedbox/rental/torrents', { cache: 'no-store' }));
      setTorrents(body.torrents);
    } catch {
      // The next poll tries again.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!overview?.termsAccepted) return;
    void loadTorrents();
    const timer = setInterval(() => void loadTorrents(), 10_000);
    return () => clearInterval(timer);
  }, [overview?.termsAccepted, loadTorrents]);

  const run = useCallback(async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    setMessage(null);
    try {
      const text = await fn();
      if (text) setMessage({ ok: true, text });
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  }, []);

  const acceptTerms = () =>
    run('terms', async () => {
      await json(
        await fetch('/api/seedbox/rental/terms', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ version: RENTAL_TERMS_VERSION }),
        })
      );
      await load();
    });

  const buy = (gb: number) =>
    run(`buy-${gb}`, async () => {
      const body = await json<{ paymentUrl: string }>(
        await fetch('/api/seedbox/rental/checkout', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ gb }),
        })
      );
      // Only ever CoinPay's own payment page, rebuilt from its path on the fixed origin.
      if (!isCoinPayPaymentUrl(body.paymentUrl)) throw new Error('Checkout is not available right now');
      const target = new URL(new URL(body.paymentUrl).pathname, COINPAY_ORIGIN);
      window.location.assign(target.toString());
    });

  const add = () =>
    run('add', async () => {
      await json(
        await fetch('/api/seedbox/rental/torrents', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ magnet: magnet.trim() }),
        })
      );
      setMagnet('');
      await loadTorrents();
      return 'Added. It shows below with its progress.';
    });

  const remove = (id: string) =>
    run(`rm-${id}`, async () => {
      await json(await fetch(`/api/seedbox/rental/torrents/${encodeURIComponent(id)}`, { method: 'DELETE' }));
      await loadTorrents();
    });

  if (!overview) return <p className="text-sm text-text-muted">Loading…</p>;
  const available = overview.hosts.some((h) => h.available);
  const remaining = overview.balance.remainingGb;

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h2 className="text-lg font-semibold text-text-primary">BitTorrented seedbox</h2>
        <p className="mt-1 text-sm text-text-secondary">
          Capacity on our server, prepaid per GB downloaded
          {overview.priceUsdPerGb != null ? ` (${formatRate(overview.priceUsdPerGb)} per GB)` : ''}. Add a magnet, the
          server downloads it, and you download the finished files here. Each download is charged at its full size when
          it finishes.
        </p>
      </div>

      {message ? (
        <p className={cn('text-sm', message.ok ? 'text-status-success' : 'text-status-error')}>{message.text}</p>
      ) : null}

      <section className={card} id="rental-terms">
        <h3 className="font-semibold text-text-primary">Rental terms</h3>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-text-secondary">
          {RENTAL_TERMS.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
        <p className="mt-3 text-sm text-text-secondary">
          Copyright or takedown notices:{' '}
          <a className="text-accent-primary hover:underline" href={`mailto:${DMCA_CONTACT_EMAIL}?subject=Takedown%20notice`}>
            {DMCA_CONTACT_EMAIL}
          </a>
          . Full terms at{' '}
          <a className="text-accent-primary hover:underline" href="/terms#seedbox-rental">
            /terms
          </a>
          .
        </p>
        {overview.termsAccepted ? (
          <p className="mt-3 text-xs text-status-success">You accepted these terms (version {overview.termsVersion}).</p>
        ) : (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-text-primary">
              <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
              I will only download content I have the right to download and share.
            </label>
            <button type="button" className={primary} disabled={!agree || busy !== null} onClick={() => void acceptTerms()}>
              Accept terms
            </button>
          </div>
        )}
      </section>

      {overview.termsAccepted ? (
        <>
          <section className={card}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="font-semibold text-text-primary">Your GB</h3>
              <span className={cn('text-xl font-bold', remaining > 0 ? 'text-text-primary' : 'text-status-error')}>
                {formatGb(remaining)} left
              </span>
            </div>
            <p className="mt-1 text-xs text-text-muted">
              {formatGb(overview.balance.gbPurchased)} bought, {formatGb(overview.balance.gbUsed)} used. Paid in crypto
              through CoinPay. Your balance updates once the payment confirms.
            </p>
            {available ? (
              <div className="mt-4 flex flex-wrap gap-2">
                {overview.packs.map((p) => (
                  <button
                    key={p.gb}
                    type="button"
                    className={primary}
                    disabled={busy !== null}
                    onClick={() => void buy(p.gb)}
                  >
                    {p.gb} GB for {formatUsd(p.priceUsd)}
                  </button>
                ))}
              </div>
            ) : (
              <p className="mt-3 text-sm text-text-muted">No capacity is open right now. Check back soon.</p>
            )}
          </section>

          <section className={card}>
            <h3 className="font-semibold text-text-primary">Add a torrent</h3>
            <textarea
              value={magnet}
              onChange={(e) => setMagnet(e.target.value)}
              placeholder="magnet:?xt=urn:btih:… or the 40 character hash on its own"
              rows={3}
              className="mt-3 w-full resize-y rounded-lg border border-border bg-bg-tertiary px-3 py-2 font-mono text-xs text-text-primary"
            />
            <div className="mt-3 flex items-center gap-3">
              <button
                type="button"
                className={primary}
                disabled={busy !== null || !magnet.trim() || remaining <= 0 || !available}
                onClick={() => void add()}
              >
                Add to the seedbox
              </button>
              {remaining <= 0 ? <span className="text-xs text-text-muted">Buy GB to add torrents.</span> : null}
            </div>
          </section>

          <section className={card}>
            <h3 className="font-semibold text-text-primary">Your downloads</h3>
            {torrents.length === 0 ? (
              <p className="mt-2 text-sm text-text-muted">Nothing yet.</p>
            ) : (
              <ul className="mt-3 flex flex-col gap-3">
                {torrents.map((t) => (
                  <li key={t.id} className="rounded-lg border border-border-default bg-bg-tertiary p-3">
                    <div className="flex items-center justify-between gap-3">
                      <span className="min-w-0 truncate text-sm font-medium text-text-primary" title={t.name ?? ''}>
                        {t.name ?? 'Fetching details…'}
                      </span>
                      <span className="flex shrink-0 gap-2">
                        {t.ready ? (
                          <button type="button" className={secondary} onClick={() => setOpen(open === t.id ? null : t.id)}>
                            {open === t.id ? 'Hide files' : 'Files'}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className={secondary}
                          disabled={busy !== null}
                          onClick={() => void remove(t.id)}
                        >
                          Remove
                        </button>
                      </span>
                    </div>
                    <div className="mt-2 h-1.5 overflow-hidden rounded bg-bg-primary">
                      <div
                        className={cn('h-full', t.ready ? 'bg-green-500' : 'bg-accent-primary')}
                        style={{ width: `${Math.round(t.progress)}%` }}
                      />
                    </div>
                    <p className="mt-1 text-xs text-text-muted">{statusText(t)}</p>
                    {open === t.id ? <Files torrentId={t.id} /> : null}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
