import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TorrentFile } from '@/types';
import { BroadcastWithNixampButton, listenPage, summary } from './broadcast-button';

const files = [{ id: 'f1', name: '01.mp3' }, { id: 'f2', name: '02.mp3' }] as TorrentFile[];
const HOST = 'https://vienna2.chovy.nixamp.com:4321';
const handoff = (over: Record<string, unknown> = {}) => ({ id: 'abcdef0123456789', status: 'importing', counts: { pending: 2 }, files: [], ...over });

let posts: Record<string, unknown>[];
let onPost: (body: Record<string, unknown>) => Response;
let onGet: () => Response;

beforeEach(() => {
  localStorage.clear();
  posts = [];
  onGet = () => Response.json({ handoff: handoff() });
  onPost = () => Response.json({ handoff: handoff(), host: { name: 'vienna2', url: HOST } }, { status: 201 });
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit = {}) => {
    if (init.method !== 'POST') return onGet();
    posts.push(JSON.parse(String(init.body)));
    return onPost(posts[posts.length - 1] as Record<string, unknown>);
  }));
});
afterEach(() => vi.unstubAllGlobals());

const show = () => render(<BroadcastWithNixampButton torrentId="t1" torrentName="Album" audioFiles={files} />);
const click = () => fireEvent.click(screen.getByRole('button', { name: /Broadcast with Nixamp/ }));

describe('Broadcast with Nixamp', () => {
  it('sends everything in one click and follows it until it is on air', async () => {
    show();
    click();
    expect(await screen.findByText('Copying to your server: 0 of 2 songs.')).toBeTruthy();
    expect(posts).toEqual([{ torrentId: 't1', fileIds: ['f1', 'f2'], name: 'Album', publish: true }]);
    onGet = () => Response.json({ handoff: handoff({ status: 'ready', counts: { ready: 2 }, bytes: { done: 10, total: 10 }, station: { state: 'on-air', page: 'https://nixamp.com/music/station/x' } }) });
    expect(await screen.findByText('On air with 2 songs.', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Listen on nixamp.com' }).getAttribute('href')).toBe('https://nixamp.com/music/station/x');
  });

  it('asks about rights only when the site says so, then goes on', async () => {
    onPost = (body) => (body.rights ? Response.json({ handoff: handoff(), host: { url: HOST } }, { status: 201 }) : Response.json({ code: 'rights_needed' }, { status: 409 }));
    show();
    click();
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, put it on air' }));
    expect(await screen.findByText(/Copying to your server/)).toBeTruthy();
    expect(posts[1]).toMatchObject({ rights: true });
  });

  it('picks a running broadcast up again after a reload', async () => {
    localStorage.setItem('nixamp-broadcast:t1', JSON.stringify({ host: HOST, id: 'abcdef0123456789' }));
    show();
    expect(await screen.findByText(/Copying to your server/)).toBeTruthy();
    expect(posts).toEqual([]);
  });

  it('sends songs that did not come over again by itself', async () => {
    onPost = (body) => (body.retry ? Response.json({}) : Response.json({ handoff: handoff({ status: 'partial', counts: { ready: 1, failed: 1 }, files: [{ fileId: 'f2', name: '02.mp3', state: 'failed', reason: 'HTTP 503' }], station: { state: 'on-air' } }), host: { url: HOST } }, { status: 201 }));
    show();
    click();
    await waitFor(() => expect(posts[1]).toEqual({ retry: 'abcdef0123456789', host: HOST, torrentId: 't1', fileIds: ['f2'] }), { timeout: 5000 });
  }, 8000);

  it('says what went wrong and offers another try', async () => {
    onPost = () => Response.json({ error: 'None of your Nixamp servers is answering (server2).' }, { status: 502 });
    show();
    click();
    expect(await screen.findByText(/None of your Nixamp servers is answering/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});

describe('what it says', () => {
  it('never claims on air on its own word, and never links to a server', () => {
    expect(summary(handoff({ status: 'ready', counts: { ready: 2 } }) as never)).toMatchObject({ live: false, settled: true });
    expect(summary(handoff({ status: 'ready', counts: { ready: 2 }, station: { state: 'starting' } }) as never)).toMatchObject({ live: false, settled: false });
    expect(listenPage('https://server2.chovy.nixamp.com:4321/radio')).toBe('https://nixamp.com/music');
    expect(listenPage('javascript:alert(1)')).toBe('https://nixamp.com/music');
  });
});
