/**
 * An error or notice that may mention the key vault. Server messages say
 * "Settings > Key vault" as plain text (src/lib/vault/errors.ts); this renders
 * that phrase as a link to the Key vault tab, so a locked-vault message is one
 * click from the fix (2026-12-04: "and its not a link either").
 */

import type React from 'react';

export const KEY_VAULT_HREF = '/settings?tab=vault';

const PHRASE = /Settings\s*>\s*Key vault/i;

export function VaultText({ text }: { text: string }): React.ReactElement {
  const m = PHRASE.exec(text);
  if (!m) {
    // A vault message without the phrase still gets a way to the fix.
    if (/key vault/i.test(text)) {
      return (
        <>
          {text}{' '}
          <a href={KEY_VAULT_HREF} className="underline">
            Open Key vault
          </a>
        </>
      );
    }
    return <>{text}</>;
  }
  return (
    <>
      {text.slice(0, m.index)}
      <a href={KEY_VAULT_HREF} className="underline">
        {m[0]}
      </a>
      {text.slice(m.index + m[0].length)}
    </>
  );
}
