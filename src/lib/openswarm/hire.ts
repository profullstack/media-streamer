/**
 * Hiring a seeder from the site.
 *
 * The hub has always been able to register a signed attestation and an offer;
 * what it never had was a person's way in. This is that: a member names a
 * torrent they may share, on what basis, and for how long, and this turns the
 * answer into the same records a wire client would post, signed with the
 * member's own requester key (./account-key.ts), and then into a CoinPay
 * payment for exactly what `quoteOffer` says.
 *
 * The offer's life is the hub's, unchanged:
 *
 *   unpaid   created here; nothing can be seeded against it
 *   pending  the payment settled (markOfferPaid, from the one CoinPay webhook)
 *   active   enough seeders hold slots (takeLease moves it)
 *   settled  its term ran out (settleExpiredOffers)
 *   voided   its attestation was voided
 *
 * and the market lists it from `pending` on, once the attestation's claim
 * window has passed. Nothing here invents a state.
 *
 * What a form cannot do, and says so: a private swarm is named by a file key
 * and signed by its publisher, neither of which a .torrent or a magnet carries,
 * so requests from here are public. And a README is a file inside the swarm on
 * this hub; here it is written from the member's description, because a
 * torrent somebody already made cannot have one added to it.
 */
import { isCoinPayPaymentUrl } from '@/lib/seedbox/rental/checkout-url';
import { processEnv, type EnvReader } from '@/lib/seedbox/rental/hosts';
import { DMCA_CONTACT_EMAIL } from '@/lib/seedbox/rental/terms';
import { toMagnet } from '@/lib/seedbox/magnet-input';
import { parseMagnet } from '@/lib/seedbox/shares/magnet';
import { lookupTorrent } from '@/lib/seedbox/torrent-lookup';
import { MAX_TORRENT_BYTES, readTorrent, torrentSizeBytes } from '@/lib/seedbox/torrent-file';
import { getCoinPayPortalClient } from '@/lib/coinpayportal/client';
import type { CryptoBlockchain } from '@/lib/coinpayportal/types';
import { requesterKeyFor, requesterPublicKey, type RequesterKey } from './account-key';
import { hirePriceFor, houseMaxBytes, housePolicy } from './house/policy';
import { OPENSWARM_VERSION, fromMicros, sha256Hex, toMicros } from './records';
import {
  CLAIM_WINDOW_HOURS,
  claimHoursFor,
  HubError,
  MAX_OFFER_DAYS,
  bindOfferPayment,
  claimsOnInfohash,
  createOffer,
  getAttestation,
  getOffer,
  listOffersFor,
  markOfferPaid,
  offerPaymentId,
  publicOrigin,
  quoteOffer,
  registerAttestation,
  type RequesterOffer,
} from './service';
import { BASES, type Basis } from './types';
import { supabaseUploadRepo } from './uploads/repository';

/** The `metadata.type` an offer's CoinPay payment carries (src/lib/coinpayportal/grant-webhooks.ts). */
export const OFFER_PAYMENT_TYPE = 'pay2seed_offer';

/** The hub's own default: a proof every six hours. */
const PROOF_EVERY_HOURS = 6;
/** One copy per torrent on our pool, so a request from here asks for one seeder. */
const SEEDERS = { min: 1, max: 1 } as const;
/**
 * Smaller than this and the minimum budget would need a rate per GiB-month that
 * does not fit the offer's price column.
 */
export const MIN_HIRE_BYTES = 1024 * 1024;
const MAX_TRACKERS = 20;

/**
 * What the member agrees to before anything is signed. The wording is the
 * hub's own rules (the header of service.ts, `acceptsTakedown` in
 * registerAttestation, voidAttestation), said to a person.
 */
export function consentText(claimHours: number = CLAIM_WINDOW_HOURS, openHours: number = claimHoursFor('open-license')): string {
  const hours = (count: number): string => `${count} ${count === 1 ? 'hour' : 'hours'}`;
  const wait =
    openHours === claimHours
      ? `It waits ${hours(claimHours)} before it is listed, and in that time or later a notice can void it. `
      : `${openHours > 0 ? `A claim on an open licence or the public domain waits ${hours(openHours)} before it is listed` : 'A claim on an open licence or the public domain is listed as soon as it is paid for'}; ` +
        `any other claim waits ${hours(claimHours)} first. A notice can void it at any time, before or after. `;
  return (
    'I am the one putting this on the swarm, and I may share it on the basis I chose. ' +
    'My claim is signed with my key and is public. ' +
    wait +
    'I accept takedown: a voided claim takes every offer and lease on it with it.'
  );
}

export const BASIS_WORDS: Record<Basis, string> = {
  own: 'Their own work',
  licensed: 'Licensed for redistribution',
  'open-license': 'Open licence',
  'public-domain': 'Public domain',
  personal: 'Personal backup',
};

type CreatePayment = (params: {
  amount: number;
  blockchain: CryptoBlockchain;
  description?: string;
  metadata?: Record<string, string>;
  webhookUrl?: string;
  redirectUrl?: string;
}) => Promise<{ payment: { id: string }; paymentUrl: string }>;

export interface HireDeps {
  env?: EnvReader;
  createPayment?: CreatePayment;
  now?: () => Date;
  /** The member's signing key. Defaults to their vault-sealed requester key. */
  keyFor?: (accountId: string) => Promise<RequesterKey>;
  /** What the site knows about an infohash. Defaults to the index, the crawl and our seedboxes. */
  lookup?: (infohash: string) => Promise<KnownTorrent | null>;
  /** Keep the .torrent a request was posted with. Defaults to the uploads table. */
  keepTorrent?: (row: { offerId: string; infohash: string; accountId: string; torrentBase64: string }) => Promise<void>;
}

/**
 * The largest .torrent kept with a request: what a seedbox can be handed
 * (./uploads/service.ts MAX_UPLOAD_TORRENT_BYTES; not imported, because that
 * module reaches the hosts and this one must stay loadable without them).
 */
const KEEP_TORRENT_BYTES = 700 * 1024;

/** A request once the torrent has been read and every field checked. */
export interface HireRequest {
  infohash: string;
  name: string | null;
  sizeBytes: number;
  /** `torrent`: read from the file, exact. `declared`: the member's word, checked on the host. */
  /** `torrent`: read from the file, exact. `index`: looked up by infohash. `declared`: the member's word. All are checked on the host. */
  sizeFrom: 'torrent' | 'index' | 'declared';
  trackers: string[];
  description: string;
  basis: Basis;
  license: string | null;
  days: number;
}

export interface HireQuote {
  infohash: string;
  name: string | null;
  sizeBytes: number;
  sizeFrom: HireRequest['sizeFrom'];
  days: number;
  priceUsdPerGibMonth: string;
  /** True when the rate was raised so the request reaches the minimum budget. */
  priceRaised: boolean;
  budgetUsd: string;
  feeUsd: string;
  totalUsd: string;
  /** What CoinPay is asked for: the total, rounded up to the cent. */
  chargeUsd: number;
  claimHours: number;
  /** Whether our own seedboxes take a request like this, and if not, why. */
  house: { takes: boolean; reason: string | null };
}

const LOW_FEE: CryptoBlockchain[] = ['SOL', 'USDC_SOL', 'POL', 'USDC_POL'];

/** The total in whole cents, rounded up: never less than the quote, at most a cent more. */
export function chargeUsd(totalUsd: string): number {
  return Number((toMicros(totalUsd) + 9_999n) / 10_000n) / 100;
}

/** What an offer was quoted at: its own stored fee, so a later change of the hub's cut never reprices it. */
function offerTotalUsd(offer: { budgetUsd: string; feeUsd: string }): string {
  return fromMicros(toMicros(offer.budgetUsd) + toMicros(offer.feeUsd));
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/** Announce URLs worth publishing with an offer: real tracker schemes, no duplicates, a bounded list. */
function cleanTrackers(candidates: string[]): string[] {
  const kept = new Set<string>();
  for (const candidate of candidates) {
    const url = candidate.trim();
    if (url.length <= 300 && /^(udp|https?|wss?):\/\/[^\s]+$/i.test(url)) kept.add(url);
    if (kept.size >= MAX_TRACKERS) break;
  }
  return [...kept];
}

function magnetTrackers(magnet: string): string[] {
  const out: string[] = [];
  for (const [key, value] of new URLSearchParams(magnet.slice(magnet.indexOf('?') + 1))) {
    if (/^tr(\.\d+)?$/i.test(key)) out.push(value);
  }
  return out;
}

/** A torrent the site already knows: see src/lib/seedbox/torrent-lookup.ts. */
export interface KnownTorrent {
  infohash: string;
  name: string | null;
  sizeBytes: number;
}

/**
 * Look up the torrent a request names, when it names one by magnet or hash.
 * A .torrent file says its own size, so nothing is looked up for one. Null
 * when the input names nothing or nobody knows the torrent.
 */
export async function knownTorrentFor(
  body: unknown,
  lookup: (infohash: string) => Promise<KnownTorrent | null> = lookupTorrent
): Promise<KnownTorrent | null> {
  const input = (body ?? {}) as Record<string, unknown>;
  if (typeof input.torrent === 'string' && input.torrent.trim()) return null;
  const pasted = toMagnet(input.magnet);
  const infohash = pasted ? parseMagnet(pasted)?.infohash : null;
  return infohash ? lookup(infohash).catch(() => null) : null;
}

/**
 * Read and check a request. Every refusal is a sentence the form can show.
 */
export function readHireRequest(body: unknown, known: KnownTorrent | null = null): HireRequest {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  if (input.visibility !== undefined && input.visibility !== 'public') {
    throw new HubError(
      'A private swarm is named by its file key and signed by its publisher, which a .torrent or a magnet does not carry. Requests from this form are public.'
    );
  }
  const basis = input.basis as Basis;
  if (!BASES.includes(basis)) throw new HubError(`Choose a basis: ${BASES.join(', ')}`);
  if (basis === 'personal') throw new HubError('A personal backup is for a private swarm, and requests from this form are public.');
  const license = text(input.license);
  if (license && !/^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/.test(license)) {
    throw new HubError('Give the licence as its SPDX identifier, for example CC-BY-4.0');
  }
  if (basis === 'open-license' && !license) throw new HubError('An open licence basis names its licence (an SPDX identifier, for example CC-BY-4.0)');

  const description = text(input.description);
  if (description.length < 3) throw new HubError('Say in a line what this is');
  if (description.length > 280) throw new HubError('Keep the description to 280 characters');

  const days = Number(input.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_OFFER_DAYS) throw new HubError(`Days is a whole number from 1 to ${MAX_OFFER_DAYS}`);

  let request: Pick<HireRequest, 'infohash' | 'name' | 'sizeBytes' | 'sizeFrom' | 'trackers'>;
  if (typeof input.torrent === 'string' && input.torrent.trim()) {
    // Four base64 characters carry three bytes; refuse an oversized upload before decoding it.
    if (input.torrent.length > Math.ceil(MAX_TORRENT_BYTES / 3) * 4 + 16) throw new HubError('That file is too large to be a .torrent');
    const bytes = Buffer.from(input.torrent, 'base64');
    const torrent = readTorrent(bytes);
    const size = torrent ? torrentSizeBytes(bytes) : null;
    if (!torrent || size === null) throw new HubError('That file could not be read as a .torrent');
    request = { infohash: torrent.infoHash, name: torrent.name, sizeBytes: size, sizeFrom: 'torrent', trackers: cleanTrackers(torrent.trackers) };
  } else {
    // A magnet link, or just the infohash: a hash is turned into a magnet here.
    const pasted = toMagnet(input.magnet);
    if (!pasted) throw new HubError('Upload a .torrent, or paste a magnet link or an infohash');
    const magnet = parseMagnet(pasted);
    if (!magnet) throw new HubError('Could not read the infohash from that magnet link');
    // What we already know about this torrent beats what was typed: it is the
    // size on record, not somebody's estimate. Only for the same torrent.
    const looked = known && known.infohash === magnet.infohash ? known : null;
    const size = looked ? looked.sizeBytes : Number(input.sizeBytes);
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw new HubError('We could not find how big this torrent is, and a magnet or a hash does not say: give its size');
    }
    request = {
      infohash: magnet.infohash,
      name: magnet.name ?? looked?.name ?? null,
      sizeBytes: size,
      sizeFrom: looked ? 'index' : 'declared',
      trackers: cleanTrackers(magnetTrackers(pasted)),
    };
  }
  if (request.sizeBytes < MIN_HIRE_BYTES) throw new HubError('The smallest request is 1 MiB');

  return { ...request, description, basis, license: license || null, days };
}

function priced(request: HireRequest, env: EnvReader): { priceUsdPerGibMonth: string; raised: boolean; quote: ReturnType<typeof quoteOffer> } {
  const price = hirePriceFor({ sizeBytes: request.sizeBytes, days: request.days }, env);
  const quote = quoteOffer({
    attestation: '',
    sizeBytes: request.sizeBytes,
    days: request.days,
    seeders: SEEDERS,
    priceUsdPerGibMonth: price.priceUsdPerGibMonth,
  });
  return { ...price, quote };
}

/** What a request would cost and who would seed it. Pure: nothing is stored or signed. */
export function quoteHire(request: HireRequest, env: EnvReader = processEnv): HireQuote {
  const { priceUsdPerGibMonth, raised, quote } = priced(request, env);
  const verdict = housePolicy(
    { visibility: 'public', basis: request.basis, subject: { infohashV1: request.infohash }, sizeBytes: request.sizeBytes },
    env
  );
  return {
    infohash: request.infohash,
    name: request.name,
    sizeBytes: request.sizeBytes,
    sizeFrom: request.sizeFrom,
    days: request.days,
    priceUsdPerGibMonth,
    priceRaised: raised,
    budgetUsd: quote.budgetUsd,
    feeUsd: quote.feeUsd,
    totalUsd: quote.totalUsd,
    chargeUsd: chargeUsd(quote.totalUsd),
    claimHours: claimHoursFor(request.basis),
    house: {
      takes: verdict.ok,
      reason: verdict.ok
        ? null
        : request.sizeBytes > houseMaxBytes(env)
          ? // In the units the form shows the size in (it calls them GB), so the two numbers compare.
            `Our seedboxes take requests up to ${Math.round(houseMaxBytes(env) / 1024 ** 3)} GB.`
          : 'Our seedboxes only take requests under an open licence or in the public domain.',
    },
  };
}

/**
 * The README a listing is built from. On the wire it is a file inside the
 * swarm; a request made here writes it from the form, and `readmeSha256` is
 * the hash of this text.
 */
function readmeFor(request: HireRequest): string {
  const basis = `${BASIS_WORDS[request.basis]}${request.license ? ` (${request.license})` : ''}`;
  return [
    `# ${request.description}`,
    '',
    request.description,
    '',
    `- Basis: ${basis}`,
    `- Infohash: ${request.infohash}`,
    `- Size: ${request.sizeBytes} bytes`,
    `- Notices: ${DMCA_CONTACT_EMAIL}`,
    '',
  ].join('\n');
}

/**
 * Turn an unpaid offer into a CoinPay payment for the quoted total, for the
 * requester who owns it. The one CoinPay webhook settles it (handleOfferWebhook).
 */
export async function checkoutOffer(
  offerId: string,
  requesterKey: string,
  options: { blockchain?: unknown } = {},
  deps: HireDeps = {}
): Promise<{ paymentUrl: string; offerId: string; amountUsd: number; totalUsd: string }> {
  const now = (deps.now ?? (() => new Date()))();
  const offer = await getOffer(offerId);
  // Someone else's offer answers exactly like a missing one.
  if (!offer || offer.requesterKey !== requesterKey) throw new HubError('no such offer', 404);
  if (offer.status === 'voided') throw new HubError('that offer was voided', 409);
  if (offer.status !== 'unpaid') throw new HubError('that offer is already funded', 409);
  if (Date.parse(offer.expiresAt) <= now.getTime()) throw new HubError('that offer has expired', 409);
  const attestation = await getAttestation(offer.attestationId);
  if (!attestation || attestation.status === 'voided') throw new HubError('that attestation was voided', 409);

  const totalUsd = offerTotalUsd(offer);
  const amountUsd = chargeUsd(totalUsd);
  const blockchain =
    typeof options.blockchain === 'string' && (LOW_FEE as string[]).includes(options.blockchain)
      ? (options.blockchain as CryptoBlockchain)
      : 'SOL';
  const base = publicOrigin();
  const createPayment = deps.createPayment ?? ((params) => getCoinPayPortalClient().createPayment(params));
  let payment: Awaited<ReturnType<CreatePayment>>;
  try {
    payment = await createPayment({
      amount: amountUsd,
      blockchain,
      // Capacity and time only: a payment description never names what is seeded.
      description: `BitTorrented: hire a seeder for ${offer.days} days`,
      metadata: { type: OFFER_PAYMENT_TYPE, offerId: offer.id },
      // CoinPay delivers to the business's one webhook whatever this says.
      webhookUrl: `${base}/api/webhooks/coinpayportal`,
      redirectUrl: `${base}/swarm?offer=${encodeURIComponent(offer.id)}`,
    });
  } catch (error) {
    console.error('[openswarm] offer checkout failed', error instanceof Error ? error.message : error);
    throw new HubError('Checkout is not available right now', 502);
  }
  if (!isCoinPayPaymentUrl(payment.paymentUrl)) throw new HubError('Checkout is not available right now', 502);
  await bindOfferPayment(offer.id, payment.payment.id);
  return { paymentUrl: payment.paymentUrl, offerId: offer.id, amountUsd, totalUsd };
}

/**
 * An offer's payment, from the one CoinPay webhook (metadata.type =
 * pay2seed_offer). `markOfferPaid` only moves an `unpaid` offer, so a replayed
 * event, or confirmed followed by forwarded, funds it once.
 *
 * A payment funds the offer when it is the one our checkout made for it, or
 * when it carries at least the offer's price. The second rule is for a member
 * who opened two payment pages and paid the first; the two together are what
 * stop a small payment that merely names a large offer from funding it.
 */
export async function handleOfferWebhook(payload: {
  type: string;
  paymentId: string;
  amountUsd?: string | number | null;
  metadata?: Record<string, unknown> | null;
}): Promise<{ handled: boolean; action: string; grantId?: string }> {
  const offerId = typeof payload.metadata?.offerId === 'string' ? payload.metadata.offerId : '';
  switch (payload.type) {
    case 'payment.confirmed':
    case 'payment.forwarded': {
      const offer = offerId ? await getOffer(offerId) : null;
      if (!offer) return { handled: false, action: 'grant_not_found' };
      if (offer.status === 'voided') {
        // Either a replay for an offer that was funded and later voided, or money
        // arriving for one voided before it was paid. The second needs a person.
        console.error('[openswarm] a payment event arrived for a voided offer; check whether it needs a refund', offer.id);
        return { handled: true, action: 'offer_voided', grantId: offer.id };
      }
      if (offer.status !== 'unpaid') return { handled: true, action: 'already_paid', grantId: offer.id };
      const bound = (await offerPaymentId(offer.id)) === payload.paymentId;
      const paid = Number(payload.amountUsd);
      const enough = Number.isFinite(paid) && paid + 0.005 >= chargeUsd(offerTotalUsd(offer));
      if (!bound && !enough) {
        console.error('[openswarm] a payment names an offer it does not cover', offer.id);
        return { handled: false, action: 'payment_does_not_cover_offer', grantId: offer.id };
      }
      const funded = await markOfferPaid(offer.id, payload.paymentId);
      // Checkout refuses an expired offer, but a payment page opened just before
      // the term ran out can still be paid. The money is recorded; nobody can seed it.
      if (funded && Date.parse(offer.expiresAt) <= Date.now()) {
        console.error('[openswarm] a payment arrived for an offer past its term and needs a refund', offer.id);
      }
      // Nothing moved: another delivery of the same event got there first.
      return { handled: true, action: funded ? 'paid' : 'already_paid', grantId: offer.id };
    }
    case 'payment.failed':
    case 'payment.expired':
      // The offer stays unpaid; the member can open a new payment from their list.
      return { handled: true, action: 'expired', ...(offerId ? { grantId: offerId } : {}) };
    default:
      return { handled: true, action: `ignored:${payload.type}` };
  }
}

/**
 * Post a request: consent, attestation, offer, payment page.
 *
 * Throws VaultLockedError (a 423 at the route) while the member's key vault is
 * locked, before anything is registered.
 */
export async function postHire(
  accountId: string,
  body: unknown,
  deps: HireDeps = {}
): Promise<{ offerId: string; attestationId: string; quote: HireQuote; paymentUrl: string | null; paymentError: string | null }> {
  const env = deps.env ?? processEnv;
  const asked = readHireRequest(body, await knownTorrentFor(body, deps.lookup));
  if ((body as { consent?: unknown } | null)?.consent !== true) throw new HubError('Agree to the terms of the claim before it is signed');

  // A locked vault stops here, before anything is registered.
  const key = await (deps.keyFor ?? requesterKeyFor)(accountId);

  // Before a cent is asked for: a public infohash has one honoured claim, so a
  // second member's claim on it could never be listed.
  const claims = await claimsOnInfohash(asked.infohash);
  if (claims.some((claim) => claim.requesterKey !== key.publicKey)) {
    throw new HubError('This torrent already has a claim on the market from another key, so a second one could not be listed.', 409);
  }

  // The member's own earlier claim on the same torrent stands, basis and all,
  // and a new offer joins it. Quoting on that basis keeps "will our seedboxes
  // take it" true to what is actually signed.
  const standing = claims[0];
  const request: HireRequest = standing ? { ...asked, basis: standing.basis, license: standing.license } : asked;
  const quote = quoteHire(request, env);

  // Nobody pays for a request no seeder will take. Our own seedboxes are the
  // only seeder connected to this hub today and there is no refund path yet, so
  // a request outside what they accept (./house/policy.ts) would be money taken
  // for nothing. It is refused here, before anything is signed or charged. Lift
  // this once another seeder is connected or refunds exist.
  if (!quote.house.takes) {
    throw new HubError(
      `${quote.house.reason ?? 'Our seedboxes cannot take this request.'} No other seeder is connected yet, so it was not posted and nothing was charged.`,
      409
    );
  }

  let attestationId = standing?.id;
  if (!attestationId) {
    const readme = readmeFor(request);
    const record: Record<string, unknown> & { type: string } = {
      openswarm: OPENSWARM_VERSION,
      type: 'pay2seed.attestation',
      requester: key.publicKey,
      visibility: 'public',
      basis: request.basis,
      ...(request.license ? { license: request.license } : {}),
      description: request.description,
      subject: { infohashV1: request.infohash },
      readme,
      readmeSha256: sha256Hex(readme),
      // Where a notice goes: the hub's own legal address, which knows the
      // account behind the key. The member's address is not published.
      notice: `mailto:${DMCA_CONTACT_EMAIL}`,
      acceptsTakedown: true,
      createdAt: (deps.now ?? (() => new Date()))().toISOString(),
    };
    attestationId = (await registerAttestation({ ...record, sigs: [key.sign(record)] })).id;
  }

  const { offer } = await createOffer(
    {
      attestation: attestationId,
      sizeBytes: request.sizeBytes,
      days: request.days,
      seeders: SEEDERS,
      priceUsdPerGibMonth: quote.priceUsdPerGibMonth,
      proof: { everyHours: PROOF_EVERY_HOURS },
      trackers: request.trackers,
    },
    key.publicKey,
    { sign: key.sign }
  );

  // A request posted with its .torrent keeps it, so the member can upload the
  // files to the seedbox instead of waiting on a swarm that may be nobody: a
  // torrent made on this device a minute ago has no other source
  // (./uploads/service.ts). Failing to keep it costs only that way in, so it
  // never fails the request.
  const posted = (body as { torrent?: unknown } | null)?.torrent;
  if (typeof posted === 'string' && posted.trim()) {
    const bytes = Buffer.from(posted, 'base64');
    if (bytes.length <= KEEP_TORRENT_BYTES) {
      await (deps.keepTorrent ?? ((row) => supabaseUploadRepo.save(row)))({
        offerId: offer.id,
        infohash: request.infohash,
        accountId,
        torrentBase64: bytes.toString('base64'),
      }).catch((error: unknown) => {
        console.error('[openswarm] could not keep the .torrent for an offer', offer.id, error instanceof Error ? error.message : error);
      });
    }
  }

  // The request exists from here. A payment page that cannot be made is not a
  // reason to lose it: the member pays from their list when CoinPay is back.
  try {
    const checkout = await checkoutOffer(offer.id, key.publicKey, { blockchain: (body as { blockchain?: unknown }).blockchain }, deps);
    return { offerId: offer.id, attestationId, quote, paymentUrl: checkout.paymentUrl, paymentError: null };
  } catch (error) {
    if (!(error instanceof HubError)) throw error;
    return { offerId: offer.id, attestationId, quote, paymentUrl: null, paymentError: error.message };
  }
}

export type RequestState = 'unpaid' | 'waiting' | 'listed' | 'seeded' | 'ended' | 'voided';

export interface MyRequest {
  offerId: string;
  description: string | null;
  infohash: string | null;
  basis: Basis;
  sizeBytes: number;
  days: number;
  state: RequestState;
  /** Leases with a proven period behind them, and leases still fetching. */
  seeders: number;
  fetching: number;
  claimWindowEndsAt: string | null;
  expiresAt: string;
  chargeUsd: number;
}

/** Where a request stands, in the words the page uses. */
export function requestState(entry: RequesterOffer, now: Date): Pick<MyRequest, 'state' | 'seeders' | 'fetching'> {
  const seeders = entry.leases.filter((status) => status === 'proven').length;
  const fetching = entry.leases.filter((status) => status === 'fetching').length;
  const { offer, attestation } = entry;
  let state: RequestState;
  if (offer.status === 'voided' || attestation.status === 'voided') state = 'voided';
  else if (offer.status === 'settled' || Date.parse(offer.expiresAt) <= now.getTime()) state = 'ended';
  else if (offer.status === 'unpaid') state = 'unpaid';
  else if (attestation.status === 'claimed') state = 'waiting';
  else if (seeders > 0) state = 'seeded';
  else state = 'listed';
  return { state, seeders, fetching };
}

/** The member's own requests, newest first. Needs no vault: the public key is enough to look. */
export async function listMyRequests(accountId: string, deps: HireDeps = {}): Promise<{ publicKey: string | null; requests: MyRequest[] }> {
  const publicKey = await requesterPublicKey(accountId);
  if (!publicKey) return { publicKey: null, requests: [] };
  const now = (deps.now ?? (() => new Date()))();
  const requests = (await listOffersFor(publicKey)).map((entry) => ({
    offerId: entry.offer.id,
    description: entry.attestation.description,
    infohash: entry.attestation.subject.infohashV1 ?? null,
    basis: entry.attestation.basis,
    sizeBytes: entry.offer.sizeBytes,
    days: entry.offer.days,
    ...requestState(entry, now),
    claimWindowEndsAt: entry.attestation.claimWindowEndsAt,
    expiresAt: entry.offer.expiresAt,
    chargeUsd: chargeUsd(offerTotalUsd(entry.offer)),
  }));
  return { publicKey, requests };
}
