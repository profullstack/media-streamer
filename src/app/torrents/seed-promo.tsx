'use client';

/**
 * Our own music, promoted on the torrents list: a banner on top, and a button
 * beside each of its discographies.
 *
 * Anthony, 2026-12-30: "a 'get paid to seed' button / promo headline / banner
 * next to my AI music". Pay is only mentioned while it is on offer, which the
 * public list says itself (`paidSeeding.open`): until then the banner gives the
 * music away and nothing here promises money. Discographies only, because an
 * album holds the same songs again and is not paid for.
 */
import { useEffect, useState } from 'react';
import Link from 'next/link';

export interface OwnMusic {
  artists: number;
  songs: number;
  discographies: Set<string>;
  /** The page to sign up on, or null while seeding is not paid. */
  seedUrl: string | null;
}

interface Answer {
  totals?: { artists?: number; songs?: number };
  torrents?: { infohash?: string; kind?: string }[];
  paidSeeding?: { open?: boolean; url?: string };
}

export function readOwnMusic(answer: Answer): OwnMusic | null {
  const torrents = Array.isArray(answer.torrents) ? answer.torrents : [];
  if (!torrents.length) return null;
  const url = answer.paidSeeding?.url ?? '/free-music/seed';
  return {
    artists: Number(answer.totals?.artists ?? 0),
    songs: Number(answer.totals?.songs ?? 0),
    discographies: new Set(torrents.filter((one) => one.kind === 'discography' && one.infohash).map((one) => String(one.infohash).toLowerCase())),
    // Our own page only, whatever the answer says.
    seedUrl: answer.paidSeeding?.open === true && /^\/[a-z]/.test(url) ? url : null,
  };
}

export function useOwnMusic(): OwnMusic | null {
  const [music, setMusic] = useState<OwnMusic | null>(null);
  useEffect(() => {
    let gone = false;
    fetch('/api/public/free-music')
      .then((res) => (res.ok ? (res.json() as Promise<Answer>) : null))
      .then((answer) => {
        if (!gone && answer) setMusic(readOwnMusic(answer));
      })
      .catch(() => {
        // No banner is the right banner when the list cannot be read.
      });
    return () => {
      gone = true;
    };
  }, []);
  return music;
}

export function SeedBanner({ music }: { music: OwnMusic | null }): React.ReactElement | null {
  if (!music) return null;
  const count = `${music.artists.toLocaleString('en-US')} artists, ${music.songs.toLocaleString('en-US')} songs`;
  return (
    <section
      aria-label="Our own music"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-accent-primary/40 bg-accent-primary/10 px-4 py-3"
    >
      <div className="min-w-0">
        <h2 className="font-semibold text-text-primary">{music.seedUrl ? 'Get paid to seed our AI music' : 'Free AI music, all ours to give away'}</h2>
        <p className="text-sm text-text-secondary">
          {music.seedUrl
            ? `${count}. Seed them for a share of our monthly pool, and the whole catalog for a year earns our $29 Catalog pass.`
            : `${count}. Download, listen and share.`}
        </p>
      </div>
      <Link href={music.seedUrl ?? '/free-music'} className="btn-primary shrink-0 px-3 py-1.5 text-sm">
        {music.seedUrl ? 'Choose what to seed' : 'Browse the music'}
      </Link>
    </section>
  );
}

/** Beside a row of the list; nothing unless it is ours and seeding it is paid. */
export function SeedButton({ music, infohash, name }: { music: OwnMusic | null; infohash: string; name: string }): React.ReactElement | null {
  if (!music?.seedUrl || !music.discographies.has(infohash.toLowerCase())) return null;
  return (
    <Link
      href={`${music.seedUrl}?pick=${infohash.toLowerCase()}`}
      aria-label={`Get paid to seed ${name}`}
      className="shrink-0 rounded-full border border-accent-primary/50 px-3 py-1 text-xs font-medium text-accent-primary hover:bg-accent-primary/10"
    >
      Get paid to seed
    </Link>
  );
}
