import { cleanup, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SeedBanner, SeedButton, readOwnMusic } from './seed-promo';

vi.mock('next/link', () => ({ default: (props: ComponentProps<'a'>) => <a {...props} /> }));

const DISCOGRAPHY = 'a'.repeat(40);
const ALBUM = 'b'.repeat(40);
const answer = {
  totals: { artists: 138, songs: 1071 },
  torrents: [
    { infohash: DISCOGRAPHY, kind: 'discography' },
    { infohash: ALBUM, kind: 'album' },
  ],
};

afterEach(cleanup);

describe('our own music on the torrents list', () => {
  it('says nothing about pay until seeding is paid', () => {
    for (const paidSeeding of [undefined, { open: false, url: '/free-music/seed' }]) {
      const music = readOwnMusic({ ...answer, paidSeeding });
      render(
        <>
          <SeedBanner music={music} />
          <SeedButton music={music} infohash={DISCOGRAPHY} name="Band" />
        </>
      );
      expect(screen.getByText('138 artists, 1,071 songs. Download, listen and share.')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Browse the music' })).toHaveAttribute('href', '/free-music');
      expect(document.body.textContent).not.toMatch(/paid|earn|\$/i);
      cleanup();
    }
  });

  it('offers it on the banner and beside our discographies, and on nothing else', () => {
    const music = readOwnMusic({ ...answer, paidSeeding: { open: true } });
    render(
      <>
        <SeedBanner music={music} />
        <SeedButton music={music} infohash={DISCOGRAPHY.toUpperCase()} name="Band" />
        <SeedButton music={music} infohash={ALBUM} name="Album" />
        <SeedButton music={music} infohash={'c'.repeat(40)} name="Somebody else's" />
      </>
    );
    expect(screen.getByRole('heading', { name: 'Get paid to seed our AI music' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Get paid to seed Band' })).toHaveAttribute('href', `/free-music/seed?pick=${DISCOGRAPHY}`);
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  it('shows no banner without a list, and never links off the site', () => {
    expect(readOwnMusic({})).toBeNull();
    for (const url of ['https://evil.test/', '//evil.test/']) expect(readOwnMusic({ ...answer, paidSeeding: { open: true, url } })?.seedUrl).toBeNull();
  });
});
