/**
 * The Seedboxes tabs: creating a torrent has a tab of its own that a link can open.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { is_admin: false } }) }));
vi.mock('./add-torrent', () => ({ AddTorrent: () => <div>add form</div> }));
vi.mock('./seed-my-files', () => ({ SeedMyFiles: () => <div>create form</div> }));
vi.mock('./my-boxes', () => ({ MyBoxes: () => <div>my boxes</div> }));
vi.mock('./seedbox-manager', () => ({ SeedboxManager: () => <div>setup</div> }));
vi.mock('./torlink-status', () => ({ TorlinkStatus: () => <div>status</div> }));
vi.mock('./rent-out', () => ({ RentOut: () => <div>rent out</div> }));
vi.mock('./quick-start', () => ({ QuickStart: () => <div>quick start</div> }));
vi.mock('./hosted-seedbox', () => ({ HostedSeedbox: () => <div>hosted</div> }));

import { SeedboxTabs } from './seedbox-tabs';

function at(search: string): void {
  window.history.replaceState(null, '', `/seedboxes${search}`);
}

beforeEach(() => at(''));
afterEach(() => at(''));

describe('SeedboxTabs', () => {
  it('has a Create torrent tab', () => {
    render(<SeedboxTabs />);
    expect(screen.getByText('quick start')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create torrent' }));
    expect(screen.getByText('create form')).toBeTruthy();
  });

  it('opens on the tab a link names', async () => {
    at('?tab=create');
    render(<SeedboxTabs />);
    expect(await screen.findByText('create form')).toBeTruthy();
  });

  it('points from Add to Create for someone who only has files', () => {
    render(<SeedboxTabs />);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create a torrent from files on this device' }));
    expect(screen.getByText('create form')).toBeTruthy();
  });

  it('ignores a tab this visitor does not have', async () => {
    at('?tab=nonsense');
    render(<SeedboxTabs />);
    expect(await screen.findByText('quick start')).toBeTruthy();
  });
});
