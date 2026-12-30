/**
 * bittorrented.com is offline.
 *
 * Taken down 2026-10-04 at Anthony's request while what the site does (the DHT
 * index, seedboxes, stream resale) is reviewed with counsel. Every page and API
 * answers 503 with a short notice. Nothing is deleted: the database, user
 * accounts, files and logs are all kept exactly as they are.
 *
 * Two kinds of path still pass: the health check (so monitoring can tell
 * "offline on purpose" from "down"), and payment webhooks (so a payment already
 * in flight is still recorded rather than lost). Turning the site back on is
 * `SITE_OFFLINE = false`.
 *
 * Invite only (Anthony, 2026-10-06): instead of a bare notice, a visitor who is not an
 * admin is sent to /invite-only. Signing up is open again, but only with an unused
 * invite code (src/lib/invites.ts; the database refuses any other signup).
 *
 * Live for members (Anthony, 2026-10-12: "its all live its just invite only"): any
 * signed-in account gets the site; only signed-out visitors are sent to /invite-only.
 * Members create invites there.
 */

export const SITE_OFFLINE = true;

// The web manifest too: every page links it, and a 307 to /invite-only for it was two
// wasted requests per page view against a signed-out visitor's allowance.
// The ring descriptor too, so the Profullstack ring can read this site's membership.
// And a member's own Nixamp server fetching a file they handed over: a one-file
// grant, minted only for a signed-in member, is the permission (lib/nixamp/handoff.ts).
// And the customer webhooks API: a member's integration calls it with a btr_ API token,
// which the member gate cannot read, and the route answers 401 to anything but a valid
// token or session itself (lib/webhooks/auth.ts).
// And the OpenSwarm hub record: it is where a client of the open protocol looks first
// (src/lib/openswarm/service.ts hubRecord), so it has to answer a stranger.
// And the house seeder's scheduled pass: its caller is a cron job holding CRON_SECRET,
// which is not a member's token, so the member check here answered it 401 before the
// route could look at the secret. The route refuses anything without it.
const STILL_SERVED = [
  '/api/health',
  '/api/webhooks',
  '/manifest.json',
  '/.well-known/openwebring.json',
  '/api/v1/nixamp/files',
  '/api/v1/webhooks',
  // "Get from logicsrc" (src/lib/logicsrc): the route sends a signed-out visitor to
  // /login and back rather than to a 401. The manifest and webhook skip the proxy.
  '/api/v1/logicsrc/grant',
  '/.well-known/openswarm-hub.json',
  '/api/cron/openswarm-house',
  // The MCP server and its OAuth sign-in (src/lib/mcp-oauth): the caller is ChatGPT or a
  // command line holding its own token, which is not a member's session. Each route refuses
  // what it does not know, and the consent pages send a signed-out person to /login.
  '/mcp',
  '/oauth',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
];

export function stillServed(pathname: string): boolean {
  return STILL_SERVED.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export const INVITE_ONLY_PAGE = '/invite-only';

/**
 * Open to everyone while the site is invite only: the screen itself, signup, the invites
 * API, and the blog (Anthony, 2026-10-14: "for bittorrented.com/blog make it public").
 * The blog is the crawlproof autoblog: it was already public under the members gate and
 * legal mode, and only this list was turning it away. Under the full gate a post a day
 * landed where nobody outside could read it.
 *
 * And the x402 crawl sales page (/crawl, its checkout and return pages under
 * /crawl/): a training crawler or its operator buying a pass has no account
 * here by definition, and a 307 to /invite-only made the page unreachable. The
 * crawl gateway (src/lib/crawl-gateway.ts) answers these paths itself.
 */
/*
 * And robots.txt, the sitemap and the legal pages (2026-11-22, "make a public sitemap.xml on
 * all sites"): the sitemap lists only the pages in this list (src/lib/public-sitemap.ts),
 * none of the member side.
 */
const INVITE_ONLY_OPEN = [
  INVITE_ONLY_PAGE,
  '/signup',
  '/api/invites',
  '/blog',
  '/crawl',
  '/i',
  '/robots.txt',
  '/sitemap.xml',
  '/sitemaps',
  '/terms',
  '/privacy',
  // What a plan costs and what it opens (Anthony, 2026-11-25: "start heavily promoting
  // the paid tier for logged out users too"). Both are sales pages with nothing behind
  // them: buying still takes an account, and an account still takes an invite. The coin
  // list is what the pricing page shows as ways to pay.
  '/pricing',
  '/features',
  '/api/supported-coins',
  // Our own bands' albums as torrents, promoted outside the site (src/lib/own-music). Its
  // list is its own table of works we own, never the index.
  '/free-music',
  // What hiring a seeder costs, linked from outside. Nothing behind it.
  '/hire-a-seeder',
  '/api/public/free-music',
  // Signing up to seed it: no account, the token in the path is the key (src/lib/own-music/seeders).
  '/api/public/music-seeders',
  // Our own seedbox capacity and its per-GB price, shown on /features (src/lib/seedbox/rental).
  '/api/public/seedbox-hosts',
  // Whether signups are open (src/lib/open-signups.ts): /invite-only and /signup ask it.
  '/api/public/signups',
  // The torlink installer people run on their own machines (and `c0mpute plugin
  // install torlink` downloads). Holds no secret (src/lib/seedbox/local-install.ts).
  '/torlink',
];

export function openWhileInviteOnly(pathname: string): boolean {
  return INVITE_ONLY_OPEN.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Pages go to the invite-only screen; the API answers 401, since signing in is
 * what lets a caller through.
 *
 * Open signups (src/lib/open-signups.ts, an /admin switch): the wall stays, since the site
 * is still for members, but it is a plain sign-up or sign-in prompt instead of "invite
 * only". The page at /invite-only reads the same setting and drops the invite wording, so
 * the homepage the ring and ad.network verifiers read is unchanged.
 */
export function offlineResponse(pathname: string, requestUrl: string | URL, signupsOpen = false): Response {
  const headers = { 'cache-control': 'no-store' };
  if (pathname.startsWith('/api/')) {
    const error = signupsOpen
      ? 'Sign in required. Sign in, or create a free account at /signup.'
      : 'BitTorrented is invite only. Sign in, or sign up with an invite.';
    return Response.json({ error }, { status: 401, headers });
  }
  // Absolute: Next.js answers 500 "Invalid URL" for a relative Location from the proxy.
  const location = new URL(INVITE_ONLY_PAGE, requestUrl).toString();
  return new Response(null, { status: 307, headers: { ...headers, location } });
}
