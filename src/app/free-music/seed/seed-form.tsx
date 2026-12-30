'use client';

/**
 * Sign up to seed, then see what our checks see. The token that answers a
 * sign-up is the only key to the seeder; it is kept in this browser and shown
 * as a link to keep.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { formatBytes } from '@/lib/openswarm/stats';

export interface SeedChoice {
  artist: string;
  genre: string | null;
  bytes: number;
  infohash: string;
}

interface Status {
  status: string;
  address: string | null;
  torrents: number;
  bytes: number;
  note: string | null;
  lastCheckAt: string | null;
  balanceUsd: number;
  earnedUsd: number;
  paidUsd: number;
  year: { from: string | null; until: string | null; ratio: number; earned: boolean } | null;
}

const KEY = 'bt-music-seeder';
const API = '/api/public/music-seeders';
const field = 'w-full rounded-lg border border-border bg-bg-secondary px-3 py-2 text-text-primary placeholder:text-text-muted';
const button = 'rounded-lg bg-accent-primary px-4 py-2 font-medium text-white hover:bg-accent-primary/90 disabled:opacity-60';
const quiet = 'rounded-lg border border-border px-4 py-2 text-sm font-medium text-text-primary hover:bg-bg-hover disabled:opacity-60';

async function call<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(
    `${API}${path}`,
    body === undefined
      ? { cache: 'no-store' }
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }
  );
  const data = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !data) throw new Error(data?.error ?? 'That did not work just now. Try again in a minute.');
  return data;
}

function MySeeder({ token, onGone }: { token: string; onGone: () => void }): React.ReactElement {
  const [status, setStatus] = useState<Status | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setStatus(await call<Status>(`/${token}`));
    } catch (error) {
      setSaid(error instanceof Error ? error.message : 'Could not load');
    }
  }, [token]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 30_000);
    return () => clearInterval(timer);
  }, [load]);

  const act = async (action: 'check' | 'here' | 'stop'): Promise<void> => {
    if (action === 'stop' && !window.confirm('Stop this seeder? Its place goes to somebody else.')) return;
    setBusy(action);
    setSaid(action === 'check' ? 'Connecting to your client. This takes up to 30 seconds.' : null);
    try {
      if (action === 'check') setSaid((await call<{ detail: string }>(`/${token}`, { action })).detail);
      else setStatus(await call<Status>(`/${token}`, { action }));
      if (action === 'stop') onGone();
    } catch (error) {
      setSaid(error instanceof Error ? error.message : 'That did not work');
    } finally {
      setBusy(null);
    }
  };

  const link = `https://bittorrented.com/free-music/seed#${token}`;
  return (
    <section className="space-y-4 rounded-lg border border-border-subtle bg-bg-secondary p-4">
      <h2 className="text-lg font-semibold text-text-primary">Your seeder</h2>
      {status ? (
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-text-muted">State</dt>
            <dd className="text-text-primary">
              {status.status === 'seeding'
                ? 'Seeding, last check passed'
                : status.status === 'failing'
                  ? 'Last check failed'
                  : status.status === 'stopped'
                    ? 'Stopped'
                    : 'Waiting for its first check'}
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">Address we check</dt>
            <dd className="break-all text-text-primary">{status.address ?? 'Not known yet'}</dd>
          </div>
          <div>
            <dt className="text-text-muted">Chosen</dt>
            <dd className="text-text-primary">
              {status.torrents} torrents, {formatBytes(status.bytes)}
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">Balance</dt>
            <dd className="text-text-primary">
              ${status.balanceUsd.toFixed(4)} (paid out so far ${status.paidUsd.toFixed(2)})
            </dd>
          </div>
        </dl>
      ) : null}
      {status?.year ? (
        <p className="text-sm text-text-secondary">
          Free Catalog pass:{' '}
          {status.year.earned
            ? 'your year is complete. We will email your pass.'
            : status.year.until
              ? `${Math.round(status.year.ratio * 100)}% of checks passed so far, year complete on ${status.year.until.slice(0, 10)}.`
              : 'your year starts at the first check that passes.'}
        </p>
      ) : null}
      {status?.note ? <p className="text-sm text-text-secondary">Last check: {status.note}</p> : null}
      {status && !status.address ? (
        <div className="space-y-2 text-sm text-text-secondary">
          <p>Run this on the machine that seeds, so we know its address:</p>
          <code className="block break-all rounded bg-bg-primary p-3 text-xs text-text-primary">
            curl -4 -X POST https://bittorrented.com{API}/{token}
          </code>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <button type="button" className={button} disabled={busy !== null || !status?.address} onClick={() => void act('check')}>
          {busy === 'check' ? 'Checking' : 'Check me now'}
        </button>
        <button type="button" className={quiet} disabled={busy !== null} onClick={() => void act('stop')}>
          Stop
        </button>
      </div>
      {said ? (
        <p role="status" className="text-sm text-text-primary">
          {said}
        </p>
      ) : null}
      <p className="text-xs text-text-muted">
        Keep this private link, it is the only way back to your balance: <span className="break-all">{link}</span>
      </p>
    </section>
  );
}

export function SeedForm({
  choices,
  everythingBytes,
  keptUsd,
  minPayoutUsd,
  pays,
}: {
  choices: SeedChoice[];
  everythingBytes: number;
  keptUsd: number;
  minPayoutUsd: number;
  pays: boolean;
}): React.ReactElement {
  const [token, setToken] = useState<string | null>(null);
  const [mode, setMode] = useState<'all' | 'some'>('all');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // A button beside one discography brings it along (?pick=<infohash>).
    const pick = new URLSearchParams(window.location.search).get('pick');
    const wanted = choices.find((choice) => choice.infohash === pick);
    if (wanted) {
      setMode('some');
      setPicked(new Set([wanted.artist]));
    }
    const fromLink = window.location.hash.slice(1);
    const kept = /^[\w-]{20,64}$/.test(fromLink) ? fromLink : localStorage.getItem(KEY);
    if (kept) {
      localStorage.setItem(KEY, kept);
      setToken(kept);
    }
  }, [choices]);

  const shown = useMemo(() => {
    const text = filter.trim().toLowerCase();
    return text ? choices.filter((choice) => `${choice.artist} ${choice.genre ?? ''}`.toLowerCase().includes(text)) : choices;
  }, [choices, filter]);
  const some = choices.filter((choice) => picked.has(choice.artist));
  const bytes = mode === 'all' ? everythingBytes : some.reduce((sum, choice) => sum + choice.bytes, 0);
  const monthly = everythingBytes ? (keptUsd * bytes) / everythingBytes : 0;
  const wait = monthly > 0 ? Math.ceil((minPayoutUsd / monthly) * 30) : 0;
  const magnets = `/api/public/free-music?format=magnets&kind=discography${mode === 'some' ? `&artists=${encodeURIComponent(some.map((choice) => choices.indexOf(choice)).join(','))}` : ''}`;

  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const made = await call<{ token: string }>('', {
        email: form.get('email'),
        network: form.get('network'),
        payoutAddress: form.get('payoutAddress'),
        port: Number(form.get('port')),
        here: form.get('where') === 'here',
        infohashes: mode === 'all' ? 'all' : some.map((choice) => choice.infohash),
      });
      localStorage.setItem(KEY, made.token);
      setToken(made.token);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'That did not work');
    } finally {
      setBusy(false);
    }
  };

  if (token) {
    return (
      <MySeeder
        token={token}
        onGone={() => {
          localStorage.removeItem(KEY);
          window.history.replaceState(null, '', window.location.pathname);
          setToken(null);
        }}
      />
    );
  }

  return (
    <form onSubmit={(event) => void submit(event)} className="space-y-6 rounded-lg border border-border-subtle bg-bg-secondary p-4">
      <fieldset className="space-y-3">
        <legend className="text-lg font-semibold text-text-primary">1. Choose what to seed</legend>
        <label className="flex items-center gap-2 text-text-primary">
          <input type="radio" name="mode" checked={mode === 'all'} onChange={() => setMode('all')} /> Everything (
          {formatBytes(everythingBytes)})
        </label>
        <label className="flex items-center gap-2 text-text-primary">
          <input type="radio" name="mode" checked={mode === 'some'} onChange={() => setMode('some')} /> Only the bands I pick
        </label>
        {mode === 'some' ? (
          <div className="space-y-2">
            <input
              type="search"
              aria-label="Filter bands"
              placeholder="Band or genre"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              className={field}
            />
            <ul className="max-h-72 overflow-y-auto rounded-lg border border-border-subtle p-2">
              {shown.map((choice) => (
                <li key={choice.artist}>
                  <label className="flex items-center gap-2 rounded px-2 py-1 text-sm text-text-primary hover:bg-bg-hover">
                    <input
                      type="checkbox"
                      checked={picked.has(choice.artist)}
                      onChange={(event) => {
                        const next = new Set(picked);
                        if (event.target.checked) next.add(choice.artist);
                        else next.delete(choice.artist);
                        setPicked(next);
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate">{choice.artist}</span>
                    <span className="text-xs text-text-muted">{formatBytes(choice.bytes)}</span>
                  </label>
                </li>
              ))}
            </ul>
            <p className="text-sm text-text-muted">
              {some.length} {some.length === 1 ? 'band' : 'bands'}, {formatBytes(bytes)}
            </p>
          </div>
        ) : null}
        {pays && bytes ? (
          <p className="text-sm text-text-primary">
            About ${monthly.toFixed(2)} a month for you. The first ${minPayoutUsd.toFixed(2)} payout takes about{' '}
            {wait < 45 ? `${wait} days` : `${Math.ceil(wait / 30)} months`}
            {wait > 90 ? ', so choose more bands or take everything' : ''}.
          </p>
        ) : null}
        {mode === 'all' || some.length ? (
          <p className="text-sm text-text-secondary">
            Add them to your client:{' '}
            <a href={magnets} target="_blank" rel="noreferrer" className="text-accent-primary hover:underline">
              magnet links, one per line
            </a>
            . Most clients take the whole list pasted at once.
          </p>
        ) : null}
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-lg font-semibold text-text-primary">2. Where your client runs</legend>
        <label className="flex items-center gap-2 text-text-primary">
          <input type="radio" name="where" value="here" defaultChecked /> On this internet connection (not behind a VPN)
        </label>
        <label className="flex items-center gap-2 text-text-primary">
          <input type="radio" name="where" value="elsewhere" /> On a server or seedbox
        </label>
        <label className="block space-y-1 text-sm text-text-secondary">
          <span>Port for incoming connections (in your client&apos;s connection settings)</span>
          <input name="port" type="number" min={1} max={65535} required placeholder="51413" className={field} />
        </label>
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-lg font-semibold text-text-primary">
          3. {pays ? 'Where to pay you' : 'Where to pay you once it opens'}
        </legend>
        <select name="network" aria-label="Pay me in" className={field} defaultValue="USDC_POL">
          <option value="USDC_POL">USDC on Polygon</option>
          <option value="USDC_SOL">USDC on Solana</option>
        </select>
        <input
          name="payoutAddress"
          required
          aria-label="Wallet address"
          placeholder="Your wallet address"
          autoComplete="off"
          className={field}
        />
        <input
          name="email"
          type="email"
          required
          aria-label="Email"
          placeholder="Email, for the payment notice"
          autoComplete="email"
          className={field}
        />
        <p className="text-xs text-text-muted">Paid once your balance reaches ${minPayoutUsd.toFixed(2)}.</p>
      </fieldset>

      {error ? (
        <p role="alert" className="text-sm text-status-error">
          {error}
        </p>
      ) : null}
      <button type="submit" disabled={busy || (mode === 'some' && !some.length)} className={button}>
        {busy ? 'Signing up' : 'Start seeding'}
      </button>
    </form>
  );
}
