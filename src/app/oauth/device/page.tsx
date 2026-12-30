/** Approve the command line: it shows a code, the person confirms the same code here. */
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { requireAdminUser } from '@/lib/admin';
import { getCurrentUser } from '@/lib/auth';
import { isUserCode } from '@/lib/mcp-oauth';
import { DecideButtons } from '../decide-buttons';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Connect a terminal', robots: { index: false, follow: false }, referrer: 'no-referrer' };

export default async function DevicePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }): Promise<React.ReactElement> {
  const raw = (await searchParams).user_code;
  const letters = (typeof raw === 'string' ? raw : '').toUpperCase().replace(/[^A-Z]/g, '');
  const code = `${letters.slice(0, 4)}-${letters.slice(4)}`;
  const user = await getCurrentUser();
  if (!user) redirect(`/login?redirect=${encodeURIComponent(`/oauth/device${letters ? `?user_code=${code}` : ''}`)}`);
  const canAllow = await requireAdminUser(user.id);

  return (
    <main className="flex min-h-screen items-center justify-center bg-bg-primary p-4">
      <div className="w-full max-w-md space-y-4 rounded-lg border border-border-subtle bg-bg-secondary p-6 text-sm text-text-secondary">
        <p className="font-semibold text-accent-primary">BitTorrented</p>
        <h1 className="text-xl font-bold text-text-primary">Connect a terminal</h1>
        {isUserCode(code) ? (
          <>
            <p className="font-mono text-2xl tracking-widest text-text-primary">{code}</p>
            <p>
              Allow it only if you just ran <code>bittorrented-music login</code> and it shows this code. It will be able to publish music as{' '}
              <strong className="text-text-primary">{user.email}</strong>.
            </p>
            {canAllow ? null : <p role="alert">This account may not publish on BitTorrented.</p>}
            <DecideButtons ask={{ user_code: code }} canAllow={canAllow} />
          </>
        ) : (
          <form className="space-y-3">
            <label htmlFor="user_code">The code your terminal shows</label>
            <input id="user_code" name="user_code" required maxLength={9} autoComplete="off" placeholder="ABCD-EFGH" className="w-full rounded-lg border border-border bg-bg-primary px-3 py-2 font-mono uppercase text-text-primary" />
            <button type="submit" className="rounded-lg bg-accent-primary px-4 py-2 font-medium text-white hover:bg-accent-primary/90">Continue</button>
          </form>
        )}
      </div>
    </main>
  );
}
