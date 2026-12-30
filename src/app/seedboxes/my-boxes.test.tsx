import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MyBoxes } from './my-boxes';

afterEach(() => vi.unstubAllGlobals());

it('blames a firewall only for a box that is seeding and still gets no peers', async () => {
  const box = (id: string, seeding: number) => ({ id, label: id, kind: 'pool', reachable: true, peerPort: 51413, incomingPeers: 0, seeding, torrents: [] });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ boxes: [box('idle', 0), box('busy', 2)] })));
  render(<MyBoxes />);
  expect(await screen.findByText(/nothing is seeding here yet/)).toBeTruthy();
  expect(screen.getAllByText(/a firewall in front of it is closed/)).toHaveLength(1);
});
