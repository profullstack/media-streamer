'use client';

/**
 * "Rent ours": BitTorrented seedbox capacity, prepaid per GB.
 *
 * Replaces the third-party server offers on /seedboxes and /features. One card per
 * host from /api/public/seedbox-hosts: region, free space and the per-GB price. The
 * price is per GB downloaded, never per title.
 */

import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { GB_PACKS, formatRate, formatUsd, packPriceUsd } from '@/lib/seedbox/rental/pricing';

interface Host {
  id: string;
  label: string;
  region: string;
  priceUsdPerGb: number;
  freeGb: number | null;
  available: boolean;
}

const disk = (gb: number): string => (gb >= 1000 ? `${Math.round(gb / 100) / 10} TB` : `${Math.round(gb)} GB`);

interface RentalOffersProps {
  /** Fewer words: for a page where this is an aside. */
  compact?: boolean;
  /** Called by the "Rent" button; without it the button links to the rental tab. */
  onRent?: () => void;
  className?: string;
}

export function RentalOffers({ compact = false, onRent, className }: RentalOffersProps): React.ReactElement | null {
  const [hosts, setHosts] = useState<Host[] | null>(null);

  useEffect(() => {
    let alive = true;
    void fetch('/api/public/seedbox-hosts')
      .then((res) => (res.ok ? res.json() : { hosts: [] }))
      .then((body: { hosts?: Host[] }) => {
        if (alive) setHosts(body.hosts ?? []);
      })
      .catch(() => {
        if (alive) setHosts([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (compact && hosts !== null && hosts.length === 0) return null;

  return (
    <section className={cn('rounded-xl border border-border-subtle bg-bg-secondary p-5', className)}>
      <h3 className="font-semibold text-text-primary">
        {compact ? 'No box? Rent ours by the GB' : 'Rent a BitTorrented seedbox, or use your own box'}
      </h3>
      <p className="mt-1 text-sm text-text-secondary">
        Prepaid per GB downloaded, nothing monthly. Add magnets here, the server downloads them, and you download the
        finished files from this site. For content you have the right to download and share.
      </p>

      {hosts === null ? <p className="mt-4 text-sm text-text-muted">Loading…</p> : null}
      {hosts !== null && hosts.length === 0 ? (
        <p className="mt-4 text-sm text-text-muted">No capacity is open right now. Any Linux box you can SSH into works too.</p>
      ) : null}

      {hosts && hosts.length > 0 ? (
        <ul className="mt-4 grid gap-3 sm:grid-cols-2">
          {hosts.map((h) => (
            <li
              key={h.id}
              className="flex flex-col gap-1 rounded-lg border border-border-default bg-bg-tertiary p-4"
            >
              <span className="flex items-baseline justify-between gap-2">
                <span className="font-semibold text-text-primary">{h.label}</span>
                <span className="text-sm font-semibold text-accent-primary">{formatRate(h.priceUsdPerGb)} per GB</span>
              </span>
              <span className="text-xs text-text-muted">
                {[h.region, h.freeGb != null ? `${disk(h.freeGb)} disk` : null].filter(Boolean).join(' · ')}
              </span>
              <span className="text-xs text-text-muted">{GB_PACKS[0]} GB costs {formatUsd(packPriceUsd(GB_PACKS[0], h.priceUsdPerGb))}.</span>
              {h.available ? (
                onRent ? (
                  <button
                    type="button"
                    onClick={onRent}
                    className="mt-2 self-start rounded-lg bg-accent-primary px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-primary/90"
                  >
                    Rent by the GB
                  </button>
                ) : (
                  <a
                    href="/seedboxes?tab=hosted"
                    className="mt-2 self-start rounded-lg bg-accent-primary px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-primary/90"
                  >
                    Rent by the GB
                  </a>
                )
              ) : (
                <span className="mt-2 text-xs font-medium text-text-muted">Opening soon</span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
