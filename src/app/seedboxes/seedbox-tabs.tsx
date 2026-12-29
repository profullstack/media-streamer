'use client';

/**
 * Seedboxes inner navigation.
 *
 * Left sub-nav for the Seedboxes page: "Setup" (connect/configure the seedbox)
 * and "Torlink status" (live per-torrent progress/speeds/seeding). Mirrors the
 * settings-page tab pattern.
 */

import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { DownloadIcon, MagnetIcon, PlusIcon, SettingsIcon, CreditCardIcon } from '@/components/ui/icons';
import { AddTorrent } from './add-torrent';
import { SeedMyFiles } from './seed-my-files';
import { MyBoxes } from './my-boxes';
import { SeedboxManager } from './seedbox-manager';
import { TorlinkStatus } from './torlink-status';
import { RentOut } from './rent-out';
import { QuickStart } from './quick-start';
import { HostedSeedbox } from './hosted-seedbox';
import { useAuth } from '@/hooks/use-auth';
import { LEGAL_MODE } from '@/lib/legal-mode';

type SeedboxTab = 'start' | 'hosted' | 'setup' | 'add' | 'create' | 'status' | 'rent';

const TABS: { id: SeedboxTab; label: string; icon: typeof SettingsIcon }[] = [
  // First: most people arriving here have no box connected, and often no box.
  { id: 'start', label: 'Quick start', icon: PlusIcon },
  // Our own seedbox, prepaid per GB (src/lib/seedbox/rental). Not "Rent Out", which is admin-only.
  { id: 'hosted', label: 'BitTorrented seedbox', icon: CreditCardIcon },
  { id: 'setup', label: 'Setup', icon: SettingsIcon },
  { id: 'add', label: 'Add', icon: PlusIcon },
  // Make a torrent from files on this device and seed it on your own boxes
  // (./seed-my-files.tsx). Its own tab, and /seedboxes?tab=create: it sat at the
  // bottom of Add at first, and the person it was built for could not find it.
  { id: 'create', label: 'Create torrent', icon: MagnetIcon },
  { id: 'status', label: 'Torlink status', icon: DownloadIcon },
  { id: 'rent', label: 'Rent Out', icon: CreditCardIcon },
];

export function SeedboxTabs(): React.ReactElement {
  const [tab, setTab] = useState<SeedboxTab>('start');
  // Renting a box out is a storefront, which legal mode keeps off for everyone but admins
  // (src/lib/legal-mode.ts): a tab whose every call answers 410 is not a feature.
  const { user } = useAuth();
  const tabs = LEGAL_MODE && user?.is_admin !== true ? TABS.filter((t) => t.id !== 'rent') : TABS;

  // /seedboxes?tab=hosted (the "Rent by the GB" links, and the CoinPay return URL),
  // /seedboxes?tab=create, or any other tab by its id. A tab this visitor does
  // not have (Rent Out for a non-admin) is ignored.
  const tabIds = tabs.map((t) => t.id).join(',');
  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get('tab');
    if (wanted && tabIds.split(',').includes(wanted)) setTab(wanted as SeedboxTab);
  }, [tabIds]);

  return (
    <div className="flex flex-col gap-6 lg:flex-row">
      <nav className="flex gap-2 lg:w-48 lg:shrink-0 lg:flex-col">
        {tabs.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={cn(
              'flex items-center gap-3 rounded-lg px-4 py-3 text-sm font-medium transition-colors',
              tab === id
                ? 'bg-accent-primary/10 text-accent-primary'
                : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
            )}
          >
            <Icon size={20} />
            <span>{label}</span>
          </button>
        ))}
      </nav>

      <div className="min-w-0 flex-1">
        {tab === 'start' && <QuickStart onReady={() => setTab('add')} onRent={() => setTab('hosted')} />}
        {tab === 'hosted' && <HostedSeedbox />}
        {tab === 'setup' && <SeedboxManager />}
        {tab === 'add' && (
          <div className="space-y-4">
            <AddTorrent />
            <p className="text-sm text-text-secondary">
              No torrent yet, just files?{' '}
              <button type="button" className="text-accent-primary hover:underline" onClick={() => setTab('create')}>
                Create a torrent from files on this device
              </button>
              .
            </p>
          </div>
        )}
        {tab === 'create' && <SeedMyFiles />}
        {tab === 'status' && (
          <div className="space-y-6">
            <MyBoxes />
            <TorlinkStatus />
          </div>
        )}
        {tab === 'rent' && <RentOut />}
      </div>
    </div>
  );
}
