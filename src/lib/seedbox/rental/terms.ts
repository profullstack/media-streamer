/**
 * Rental terms for the BitTorrented seedbox (capacity on our own box, paid per GB).
 *
 * One source for the copy shown before purchase, on the rental tab and on /terms, and
 * for the version a member's acceptance is stored against. Bump the version whenever
 * the wording changes in substance: members then accept again before buying more.
 */

export const RENTAL_TERMS_VERSION = '2026-12-02';

/** Where takedown notices go: the address /terms already gives for legal matters. */
export const DMCA_CONTACT_EMAIL = 'legal@bittorrented.com';

export const RENTAL_TERMS: readonly string[] = [
  'You rent disk space and bandwidth on a BitTorrented server, paid per GB downloaded. We do not sell, choose or supply any content.',
  'Only download and share content you have the legal right to download and share: your own work, public domain works, or content under a licence that allows it.',
  'We act on copyright and takedown notices. Files named in a valid notice are removed, and we may share account details where the law requires it.',
  'Abuse ends the rental without a refund. That includes infringing content, malware, and anything that harms the server, the network or other renters.',
  'Prepaid GB are not refundable and are charged at the full size of each download when it completes.',
  'Finished files stay on the server for a limited time. Download what you want to keep.',
];
