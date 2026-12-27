'use client';

import { useEffect, useState } from 'react';

const offers = [
  {
    id: 'promo-4k',
    name: '4K Media',
    dismissKey: 'promo-4kmedia-dismissed',
    href: 'https://ch4nnels.com/p/4kmedia',
    background: 'bg-gradient-accent',
    message: (
      <>
        Watch everything in 4K — premium IPTV from 4K Media. Use code{' '}
        <strong className="font-semibold">GEORGE10</strong>
      </>
    ),
    cta: 'Get it →',
  },
  {
    id: 'promo-necroiptv',
    name: 'NecroIPTV',
    dismissKey: 'promo-necroiptv-dismissed',
    href: 'https://ch4nnels.com/p/necroiptv',
    background: 'bg-linear-to-r from-[#103548] to-[#12423d]',
    message: (
      <>
        Watch live TV, sports and movies with <strong className="font-semibold">NecroIPTV</strong>.
      </>
    ),
    cta: 'View plans →',
  },
];

type Offer = (typeof offers)[number];

export function PromoBanner(): React.ReactElement | null {
  // Undefined reserves space during hydration. Null means no offers remain.
  const [selected, setSelected] = useState<Offer | null>();

  useEffect(() => {
    const available = offers.filter(({ dismissKey }) => {
      try {
        return window.localStorage.getItem(dismissKey) !== '1';
      } catch {
        return true;
      }
    });
    setSelected(available[Math.floor(Math.random() * available.length)] ?? null);
  }, []);

  if (selected === null) return null;
  // Browsers without JavaScript can follow the server-rendered offer.
  const offer = selected ?? offers[0];

  function dismiss(): void {
    setSelected(null);
    try {
      window.localStorage.setItem(offer.dismissKey, '1');
    } catch {
      // Storage may be blocked. The banner stays closed for this page.
    }
  }

  return (
    <div
      id={offer.id}
      className={`relative z-50 flex items-center justify-center gap-3 px-10 py-2 text-center text-sm text-white ${offer.background} ${selected ? '' : '[@media(scripting:enabled)]:invisible'}`}
    >
      <a
        href={offer.href}
        target="_blank"
        rel="noopener sponsored"
        className="inline-flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5 font-medium hover:underline"
      >
        <span>{offer.message}</span>
        <span className="whitespace-nowrap font-semibold underline">{offer.cta}</span>
      </a>
      <button
        type="button"
        onClick={dismiss}
        aria-label={`Dismiss ${offer.name} promotion`}
        className="absolute right-2 top-1/2 -translate-y-1/2 rounded px-2 py-0.5 text-base leading-none text-white/80 hover:bg-white/15 hover:text-white focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-white/60"
      >
        ×
      </button>
    </div>
  );
}
