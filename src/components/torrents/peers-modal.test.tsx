import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Peer } from '@/lib/torrent-peers/types';
import { PeersModal } from './peers-modal';

const peer = (over: Partial<Peer>): Peer => ({
  key: 'k', role: 'seeder', ours: false, name: null, region: null, address: null, hostname: null, client: null,
  progress: null, connections: null, downloadSpeed: null, uploaded: null, seedUntil: null, note: null, ...over,
});

afterEach(() => vi.unstubAllGlobals());

describe('PeersModal', () => {
  it('lists our seedbox under Seeders and strangers under Leechers', async () => {
    const report = {
      fetchedAt: new Date(0).toISOString(), boxesDown: [], swarmAsked: true, trackersAsked: 5, trackersAnswered: 4, notShown: 0,
      peers: [
        peer({ key: '1', ours: true, name: 'vienna-1', region: 'Vienna, AT', client: 'torlink', progress: 100, connections: 6, seedUntil: 'never' }),
        peer({ key: '2', role: 'leecher', address: '7.7.7.7:2000', client: 'Transmission 4', progress: 12 }),
      ],
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => report })));
    render(<PeersModal torrentId="t" role="seeder" onClose={() => undefined} />);
    expect(await screen.findByText('vienna-1')).toBeTruthy();
    expect(screen.getByText('Our seedbox')).toBeTruthy();
    expect(screen.queryByText('7.7.7.7:2000')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Leechers (1)' }));
    expect(screen.getByText('7.7.7.7:2000')).toBeTruthy();
    expect(screen.getByText('12%')).toBeTruthy();
  });

  it('says so when the peers cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({ error: 'Could not read the peers' }) })));
    render(<PeersModal torrentId="t" role="leecher" onClose={() => undefined} />);
    expect(await screen.findByText('Could not read the peers')).toBeTruthy();
  });
});
