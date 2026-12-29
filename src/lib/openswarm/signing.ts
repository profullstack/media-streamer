/**
 * Signing OpenSwarm records with a key this server holds for a moment.
 *
 * The hub only ever verified (records.ts). Two things now sign here: a member's
 * requester key, opened from their key vault for the length of one request
 * (account-key.ts), and the house seeder's key from the environment
 * (house/). Both sign the same bytes a wire client would, so the hub's own
 * `verifiedBy` is the only verifier there is.
 *
 * A private key is the 32-byte Ed25519 seed as 64 lowercase hex characters. It
 * is never written with the `ed25519:` prefix, which in this family always
 * means a PUBLIC key: keeping the two shapes apart is what stops one being
 * stored or logged where the other was meant.
 */
import { createPrivateKey, createPublicKey, randomBytes, sign as signBytes, type KeyObject } from 'node:crypto';
import { OpenSwarmRecordError, signingMessage, type Signature } from './records';

const SEED_PATTERN = /^[0-9a-f]{64}$/;
/** PKCS#8 DER prefix for an Ed25519 private key, so node can import a raw seed. */
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function isPrivateKey(value: unknown): value is string {
  return typeof value === 'string' && SEED_PATTERN.test(value);
}

function keyObject(privateKey: string): KeyObject {
  // The message never carries the key: a bad env value must not end up in a log.
  if (!isPrivateKey(privateKey)) throw new OpenSwarmRecordError('a signing key is 64 hex characters');
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, Buffer.from(privateKey, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
}

/** A fresh signing key. 32 random bytes are a valid Ed25519 seed. */
export function generatePrivateKey(): string {
  return randomBytes(32).toString('hex');
}

/** The `ed25519:<64 hex>` public key a private key signs as. */
export function publicKeyOf(privateKey: string): string {
  const raw = createPublicKey(keyObject(privateKey)).export({ format: 'der', type: 'spki' }).subarray(-32);
  return `ed25519:${raw.toString('hex')}`;
}

/**
 * One signature entry over a record, exactly as `verifiedBy` checks it: the
 * domain prefix, the record's type, then the canonical bytes without `sigs`.
 */
export function signRecord(record: Record<string, unknown> & { type: string }, privateKey: string): Signature {
  const sig = signBytes(null, signingMessage(record.type, record), keyObject(privateKey)).toString('base64');
  return { alg: 'ed25519', key: publicKeyOf(privateKey), sig };
}
