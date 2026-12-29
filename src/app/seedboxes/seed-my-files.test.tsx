/**
 * Seedboxes → Add → "Seed your own files", in a browser's shoes: it says which
 * boxes will seed, makes the torrent before anything is sent, and then uploads
 * to the member's own box with the .torrent carried along to finish.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SeedMyFiles } from './seed-my-files';

const API = '/api/seedbox/own-seed/own-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

let calls: { url: string; method: string; body: unknown }[];
let targets: { status: number; body: unknown };

function view(infohash: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    infohash,
    magnet: `magnet:?xt=urn:btih:${infohash}`,
    name: 'talk.mp3',
    totalBytes: 300_000,
    blocked: null,
    state: 'open',
    progress: 0,
    files: [{ index: 0, path: 'talk.mp3', length: 300_000, have: 0 }],
    where: 'Home box',
    chunkBytes: 4 * 1024 * 1024,
    seeders: [],
    ...overrides,
  };
}

beforeEach(() => {
  calls = [];
  targets = {
    status: 200,
    body: {
      targets: [
        { id: 'own-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', label: 'Home box', kind: 'own' },
        { id: 'pool-cccccccc-cccc-4ccc-8ccc-cccccccccccc', label: 'Vienna, AT (vienna-1)', kind: 'pool' },
      ],
    },
  };
  let infohash = '';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = init.method ?? 'GET';
      const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : init.body instanceof Blob ? `blob:${init.body.size}` : null;
      calls.push({ url, method, body });
      if (url === '/api/seedbox/own-seed' && method === 'GET') return Response.json(targets.body, { status: targets.status });
      if (url === '/api/seedbox/own-seed' && method === 'POST') {
        infohash = 'd'.repeat(40);
        return Response.json({ targetId: 'own-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', api: `${API}/${infohash}`, view: view(infohash) });
      }
      if (method === 'PUT') return Response.json({ ok: true, have: 300_000 });
      if (url.endsWith('/finish')) {
        return Response.json(
          view(infohash, {
            state: 'seeding',
            progress: 100,
            seeders: [
              { label: 'Home box', status: 'seeding', progress: 100, peers: 0 },
              { label: 'Vienna, AT (vienna-1)', status: 'seeding', progress: 100, peers: 1 },
            ],
          })
        );
      }
      return Response.json(view(infohash));
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SeedMyFiles', () => {
  it('makes the torrent first, then uploads to my box and seeds on every box with no time limit', async () => {
    render(<SeedMyFiles />);
    expect(await screen.findByText(/It will seed on all 2 of your boxes/)).toBeTruthy();
    expect(screen.getByText('Home box, Vienna, AT (vienna-1)')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Choose files'), { target: { files: [new File([new Uint8Array(300_000).fill(3)], 'talk.mp3')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Make the torrent' }));
    // The magnet and the .torrent are there before anything has left the device.
    expect(await screen.findByText(/^Infohash: [0-9a-f]{40}$/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download the .torrent' })).toBeTruthy();
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Seed it on all 2 of my boxes' }));
    expect(await screen.findByText(/is seeding this torrent with no time limit/)).toBeTruthy();
    expect(screen.getByText('Seeding on 2 of 2 boxes')).toBeTruthy();

    const posted = calls.find((call) => call.method === 'POST' && call.url === '/api/seedbox/own-seed');
    const torrent = Buffer.from(String((posted?.body as { torrent: string }).torrent), 'base64').toString('latin1');
    expect(torrent).toContain('4:name8:talk.mp3');
    expect(calls.filter((call) => call.method === 'PUT').map((call) => [call.url, call.body])).toEqual([[`${API}/${'d'.repeat(40)}/files/0?offset=0`, 'blob:300000']]);
    // Finish carries the .torrent again: nothing about an upload is kept on our side.
    const finish = calls.find((call) => call.url.endsWith('/finish'));
    expect((finish?.body as { torrent: string }).torrent).toBe((posted?.body as { torrent: string }).torrent);
  });

  it('says to connect a box when the account has none, and still makes the torrent', async () => {
    targets = { status: 200, body: { targets: [] } };
    render(<SeedMyFiles />);
    expect(await screen.findByText(/No seedbox with an HTTP API is connected/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Choose files'), { target: { files: [new File([new Uint8Array(300_000).fill(3)], 'talk.mp3')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Make the torrent' }));
    await screen.findByText(/^Infohash: [0-9a-f]{40}$/);
    expect((screen.getByRole('button', { name: 'Seed it on my seedbox' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('passes on what a locked vault says', async () => {
    targets = { status: 423, body: { error: 'Unlock your key vault to use your seedboxes.' } };
    render(<SeedMyFiles />);
    await waitFor(() => expect(screen.getByText(/Unlock your key vault/)).toBeTruthy());
  });
});
