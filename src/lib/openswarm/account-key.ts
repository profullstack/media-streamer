/**
 * A member's requester key: one per account, sealed in their own key vault.
 *
 * On this hub a party is a key and consent is a signature, so a member who
 * posts a request from the site needs a key to sign with. It is made the first
 * time they post, and from then on every attestation and offer they sign here
 * carries the same key, which is what their standing is counted against.
 *
 * The public half is stored in clear (it is the member's name on the market).
 * The private half is sealed under the member's vault data key
 * (src/lib/vault), so the server can sign with it only while the member has
 * the vault unlocked, and nothing the server holds can open it otherwise. A
 * locked vault is a 423 with the usual "unlock to resume" message, never a
 * signature made some other way.
 *
 * The table is newer than the generated types, so the client is cast the way
 * src/lib/seedbox/locations.ts does it.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { createServerClient } from '@/lib/supabase';
import { FIELDS, isSealedValue, openValue, sealValue } from '@/lib/vault';
import type { Signature } from './records';
import { registerParty } from './service';
import { generatePrivateKey, publicKeyOf, signRecord } from './signing';

const TABLE = 'openswarm_account_keys';

function db(): SupabaseClient {
  return createServerClient() as unknown as SupabaseClient;
}

interface KeyRow {
  account_id: string;
  public_key: string;
  private_key_sealed: string;
}

export interface RequesterKey {
  /** `ed25519:<64 hex>`, the member's party key on the hub. */
  publicKey: string;
  /** Sign one record. The private key does not leave this module. */
  sign(record: Record<string, unknown> & { type: string }): Signature;
}

async function readRow(accountId: string): Promise<KeyRow | null> {
  const { data, error } = await db().from(TABLE).select('*').eq('account_id', accountId).maybeSingle();
  if (error) throw new Error(`Failed to load the requester key: ${error.message}`);
  return (data as KeyRow | null) ?? null;
}

/** The account's public key, or null before its first request. Needs no vault. */
export async function requesterPublicKey(accountId: string): Promise<string | null> {
  return (await readRow(accountId))?.public_key ?? null;
}

async function open(row: KeyRow): Promise<RequesterKey> {
  // Only a vault seal is ever opened. `openOptional` would also read a value
  // stored under the old server key, and a signing key must never have been
  // readable by the server alone, so anything else here is refused outright.
  if (!isSealedValue(row.private_key_sealed)) throw new Error('the stored requester key is not a vault seal');
  const privateKey = await openValue(row.account_id, FIELDS.openswarmRequesterKey, row.private_key_sealed);
  if (publicKeyOf(privateKey) !== row.public_key) throw new Error('the stored requester key does not match its public key');
  return { publicKey: row.public_key, sign: (record) => signRecord(record, privateKey) };
}

/**
 * The account's requester key, ready to sign, made on first use.
 *
 * Throws VaultLockedError while the member's vault is locked, both for a new
 * key (it cannot be sealed) and for an existing one (it cannot be opened).
 */
export async function requesterKeyFor(accountId: string): Promise<RequesterKey> {
  const existing = await readRow(accountId);
  if (existing) return open(existing);

  const privateKey = generatePrivateKey();
  const publicKey = publicKeyOf(privateKey);
  // Sealed before anything is written: a locked vault stops here with nothing stored.
  const sealed = await sealValue(accountId, FIELDS.openswarmRequesterKey, privateKey);

  const { error } = await db().from(TABLE).insert({ account_id: accountId, public_key: publicKey, private_key_sealed: sealed });
  if (error) {
    // Two first requests at once: the other one won the row, so use its key.
    const winner = await readRow(accountId);
    if (winner) return open(winner);
    throw new Error(`Failed to store the requester key: ${error.message}`);
  }

  // The hub knows the key as a person's, tied to the account it was minted for.
  await registerParty({ key: publicKey, kind: 'human', accountId });
  return { publicKey, sign: (record) => signRecord(record, privateKey) };
}
