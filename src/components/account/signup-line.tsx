'use client';

/** "Create your account" for a signed-out visitor, true to the signups switch (src/lib/open-signups.ts). */
import { useEffect, useState } from 'react';
import Link from 'next/link';

export function SignupLine({ back }: { back: string }): React.ReactElement {
  // Null until it is known: neither wording is claimed before the answer.
  const [open, setOpen] = useState<boolean | null>(null);
  useEffect(() => {
    fetch('/api/public/signups')
      .then((res) => res.json())
      .then((body: { open?: unknown }) => setOpen(body.open === true))
      .catch(() => {});
  }, []);
  return (
    <>
      {open === null ? '' : open ? 'Signups are open, no invite needed. ' : 'Accounts are invite only. Have an invite? '}
      <Link href="/signup" className="text-accent-primary hover:underline">
        Create your account
      </Link>
      {' · '}
      <Link href={`/login?redirect=${encodeURIComponent(back)}`} className="text-accent-primary hover:underline">
        Sign in
      </Link>
    </>
  );
}
