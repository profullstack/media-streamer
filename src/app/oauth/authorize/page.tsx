/** The page ChatGPT, Claude and other MCP clients send a person to: who is asking, and for what. */
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { requireAdminUser } from '@/lib/admin';
import { getCurrentUser } from '@/lib/auth';
import { checkAuthorize } from '@/lib/mcp-oauth';
import { getServerClient } from '@/lib/supabase';
import { DecideButtons } from '../decide-buttons';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Connect an app', robots: { index: false, follow: false }, referrer: 'no-referrer' };

export default async function AuthorizePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }): Promise<React.ReactElement> {
  const query = await searchParams;
  const ask = Object.fromEntries(Object.entries(query).flatMap(([key, value]) => (typeof value === 'string' ? [[key, value]] : [])));
  const check = await checkAuthorize(getServerClient(), ask);
  if (!check.ok && 'redirect' in check) redirect(check.redirect);
  // Asked only once the request is known to be real, so a bad link shows its error, not a sign-in.
  const user = check.ok ? await getCurrentUser() : null;
  if (check.ok && !user) redirect(`/login?redirect=${encodeURIComponent(`/oauth/authorize?${new URLSearchParams(ask)}`)}`);
  const canAllow = user ? await requireAdminUser(user.id) : false;

  return (
    <main className="flex min-h-screen items-center justify-center bg-bg-primary p-4">
      <div className="w-full max-w-md space-y-4 rounded-lg border border-border-subtle bg-bg-secondary p-6 text-sm text-text-secondary">
        <p className="font-semibold text-accent-primary">BitTorrented</p>
        {check.ok ? (
          <>
            <h1 className="break-words text-xl font-bold text-text-primary">Connect {check.client.client_name}</h1>
            <p>
              Signed in as <strong className="text-text-primary">{user?.email}</strong>.
            </p>
            {canAllow ? (
              <>
                <p>It will be able to publish music in your name on the public page bittorrented.com/free-music, seeded by our seedboxes, and to read your releases.</p>
                <p>
                  Allow it only if you just added this app yourself. You go back to <strong className="text-text-primary">{new URL(check.redirectUri).host}</strong>.
                </p>
              </>
            ) : (
              <p role="alert">This account may not publish on BitTorrented, so there is nothing to connect. Sign in with the account that runs the site.</p>
            )}
            <DecideButtons ask={ask} canAllow={canAllow} />
          </>
        ) : (
          <>
            <h1 className="text-xl font-bold text-text-primary">That request is not valid</h1>
            <p role="alert">{'description' in check ? check.description : ''}</p>
          </>
        )}
      </div>
    </main>
  );
}
