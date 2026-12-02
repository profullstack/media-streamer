import { requireAdminPage } from '@/lib/admin';
import { getAdminPlatformStats } from '@/lib/admin-stats';
import { StatsOverview } from './stats-overview';
import { UpgradeForm } from './upgrade-form';
import { SignupsToggle } from './signups-toggle';
import { getServerClient } from '@/lib/supabase';
import { readOpenSignups, type OpenSignupsState } from '@/lib/open-signups';

export const dynamic = 'force-dynamic';

export default async function AdminPage() {
  await requireAdminPage('/admin');

  let stats: Awaited<ReturnType<typeof getAdminPlatformStats>> | null = null;
  let statsError: string | null = null;
  try {
    stats = await getAdminPlatformStats();
  } catch (error) {
    console.error('[Admin] Failed to load platform stats:', error);
    statsError = error instanceof Error ? error.message : 'Failed to load stats';
  }

  let signups: OpenSignupsState = { open: false, updatedAt: null, updatedBy: null };
  let signupsError: string | null = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    signups = await readOpenSignups(getServerClient() as any);
  } catch (error) {
    console.error('[Admin] Failed to read open_signups:', error);
    signupsError = 'Could not read the signup setting';
  }

  return (
    <div className="space-y-10">
      <section className="rounded-lg border border-border-subtle bg-bg-secondary p-5">
        <SignupsToggle initialOpen={signups.open} updatedAt={signups.updatedAt} error={signupsError} />
      </section>

      {stats ? (
        <StatsOverview stats={stats} />
      ) : (
        <p className="rounded-lg border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-400">
          Stats unavailable: {statsError}
        </p>
      )}

      <section className="rounded-lg border border-border-subtle bg-bg-secondary p-5">
        <UpgradeForm />
      </section>
    </div>
  );
}
