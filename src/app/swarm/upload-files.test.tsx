/**
 * The upload panel in a browser's shoes: who sees it, that it sends a file in
 * chunks from where the seedbox says it is, carries on after being told it lost
 * its place, and only then asks for seeding.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Picked } from '@/lib/torrent-create/select';
import { UploadFiles } from './upload-files';

const HASH = 'c'.repeat(40);

function view(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    offerId: 'sha256:offer',
    infohash: HASH,
    magnet: `magnet:?xt=urn:btih:${HASH}&dn=clip.mp4&tr=http%3A%2F%2Ftracker.test%2Fannounce`,
    name: 'clip.mp4',
    totalBytes: 10,
    blocked: null,
    state: 'open',
    progress: 0,
    files: [{ index: 0, path: 'clip.mp4', length: 10, have: 0 }],
    where: 'Vienna, AT',
    chunkBytes: 4,
    ...overrides,
  };
}

const picked = (name: string, size: number): Picked => ({ file: new Blob([new Uint8Array(size)]), name, relativePath: name });

let calls: { url: string; method: string; size: number }[];
let answer: (url: string, method: string, call: number) => Response;

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = init.method ?? 'GET';
      calls.push({ url, method, size: init.body instanceof Blob ? init.body.size : 0 });
      return answer(url, method, calls.length);
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('UploadFiles', () => {
  it('shows nothing to anyone but the owner', async () => {
    answer = () => Response.json({ error: 'no such offer' }, { status: 404 });
    const { container } = render(<UploadFiles offerId="sha256:offer" />);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(container.innerHTML).toBe('');
  });

  it('says why nothing can be sent yet, and still gives the magnet', async () => {
    answer = () => Response.json(view({ state: null, files: [], blocked: { code: 'unpaid', text: 'Pay for this request first.' } }));
    render(<UploadFiles offerId="sha256:offer" />);
    expect(await screen.findByText('Pay for this request first.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /copy magnet link/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /upload to the seedbox/i })).toBeNull();
  });

  it('sends the file in chunks from where the seedbox is, then asks it to seed', async () => {
    let have = 0;
    answer = (url, method) => {
      if (method === 'PUT') {
        const offset = Number(new URL(url, 'http://x').searchParams.get('offset'));
        have = offset + Math.min(4, 10 - offset);
        return Response.json({ ok: true, have });
      }
      if (url.endsWith('/finish')) return Response.json(view({ state: 'seeding', progress: 100, files: [{ index: 0, path: 'clip.mp4', length: 10, have: 10 }] }));
      return Response.json(view());
    };
    render(<UploadFiles offerId="sha256:offer" initialFiles={[picked('clip.mp4', 10)]} autoStart />);

    expect(await screen.findByText(/has every file and is seeding/i)).toBeTruthy();
    const puts = calls.filter((call) => call.method === 'PUT');
    expect(puts.map((call) => new URL(call.url, 'http://x').searchParams.get('offset'))).toEqual(['0', '4', '8']);
    expect(puts.map((call) => call.size)).toEqual([4, 4, 2]);
    expect(puts[0]?.url).toContain('/api/openswarm/uploads/sha256%3Aoffer/files/0');
    expect(calls[calls.length - 1]).toMatchObject({ method: 'POST', url: '/api/openswarm/uploads/sha256%3Aoffer/finish' });
  });

  it('carries on from what the seedbox holds when it is told it lost its place', async () => {
    let puts = 0;
    answer = (url, method) => {
      if (method === 'PUT') {
        puts += 1;
        const offset = Number(new URL(url, 'http://x').searchParams.get('offset'));
        // The first chunk had landed before: the seedbox already holds 8 bytes.
        if (puts === 1) return Response.json({ error: 'offset beyond what is on disk', have: 8 }, { status: 409 });
        return Response.json({ ok: true, have: Math.min(10, offset + 4) });
      }
      if (url.endsWith('/finish')) return Response.json(view({ state: 'seeding', progress: 100 }));
      return Response.json(view({ files: [{ index: 0, path: 'clip.mp4', length: 10, have: 2 }] }));
    };
    render(<UploadFiles offerId="sha256:offer" initialFiles={[picked('clip.mp4', 10)]} autoStart />);
    expect(await screen.findByText(/has every file and is seeding/i)).toBeTruthy();
    expect(calls.filter((call) => call.method === 'PUT').map((call) => new URL(call.url, 'http://x').searchParams.get('offset'))).toEqual(['2', '8']);
  });

  it('names the files it was not given instead of sending the wrong ones', async () => {
    answer = () =>
      Response.json(
        view({
          name: 'album',
          files: [
            { index: 0, path: 'album/one.flac', length: 10, have: 0 },
            { index: 1, path: 'album/two.flac', length: 7, have: 0 },
          ],
        })
      );
    render(<UploadFiles offerId="sha256:offer" initialFiles={[picked('one.flac', 10)]} />);
    expect(await screen.findByText(/album\/two\.flac/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /upload to the seedbox/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it('stops on a refusal and says what the seedbox said', async () => {
    answer = (_url, method) =>
      method === 'PUT' ? Response.json({ error: 'The seedbox does not have room for this right now.' }, { status: 507 }) : Response.json(view());
    render(<UploadFiles offerId="sha256:offer" initialFiles={[picked('clip.mp4', 10)]} />);
    fireEvent.click(await screen.findByRole('button', { name: /upload to the seedbox/i }));
    // A dropped connection is retried; an answer that will not change is not.
    expect(await screen.findByText(/does not have room/i)).toBeTruthy();
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
  });

  it('asks for the .torrent when the request was posted without one', async () => {
    answer = (_url, method) =>
      method === 'POST'
        ? Response.json(view())
        : Response.json(view({ state: null, files: [], blocked: { code: 'no-torrent', text: 'We do not have the .torrent for this request.' } }));
    render(<UploadFiles offerId="sha256:offer" />);
    const input = (await screen.findByLabelText(/the \.torrent file for this request/i)) as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['d4:infod4:name1:xee'], 'x.torrent')] } });
    expect(await screen.findByRole('button', { name: /upload to the seedbox/i })).toBeTruthy();
    expect(calls.find((call) => call.method === 'POST')?.url).toBe('/api/openswarm/uploads/sha256%3Aoffer');
  });

  it('sends smaller pieces when the link keeps dropping, so it still moves', async () => {
    const MB = 1024 * 1024;
    const length = 2 * MB;
    let have = 0;
    // Anything over 300 KB is lost on the way, as on a bad link.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = String(input);
        const size = init.body instanceof Blob ? init.body.size : 0;
        calls.push({ url, method: init.method ?? 'GET', size });
        if (init.method === 'PUT') {
          if (size > 300 * 1024) throw new TypeError('Failed to fetch');
          have = Number(new URL(url, 'http://x').searchParams.get('offset')) + size;
          return Response.json({ ok: true, have });
        }
        const files = [{ index: 0, path: 'clip.mp4', length, have }];
        return Response.json(view({ totalBytes: length, chunkBytes: 4 * MB, files, ...(url.endsWith('/finish') ? { state: 'seeding' } : {}) }));
      })
    );
    render(<UploadFiles offerId="sha256:offer" initialFiles={[picked('clip.mp4', length)]} autoStart />);
    expect(await screen.findByText(/has every file and is seeding/i, {}, { timeout: 8000 })).toBeTruthy();
    expect(have).toBe(length);
    expect(calls.filter((call) => call.method === 'PUT')[0]?.size).toBe(MB);
  }, 15000);
});
