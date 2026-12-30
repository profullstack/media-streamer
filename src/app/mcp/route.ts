/**
 * The MCP server ChatGPT, Claude and other agents add as https://bittorrented.com/mcp.
 * Stateless JSON-RPC over streamable HTTP; sign-in is src/lib/mcp-oauth.
 *
 * It publishes our own music (src/lib/own-music/publish), so every call needs an account
 * that is an admin now, not only when it signed in.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAdminUser } from '@/lib/admin';
import { CORS_HEADERS, resolveAccessToken, resourceMetadataUrl, SCOPE, siteOrigin } from '@/lib/mcp-oauth';
import { listMusic } from '@/lib/own-music';
import { listReleases, PublishError, readInput, startRelease, type Release } from '@/lib/own-music/publish';
import { getServerClient } from '@/lib/supabase';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const security = [{ type: 'oauth2', scopes: [SCOPE] }];

/** ChatGPT's shape for an attached file. Its tool scan wants exactly these four, two of them required. */
const FILE = {
  type: 'object',
  properties: { download_url: { type: 'string' }, file_id: { type: 'string' }, mime_type: { type: 'string' }, file_name: { type: 'string' } },
  required: ['download_url', 'file_id'],
  additionalProperties: false,
};

const TOOLS = [
  {
    name: 'publish_release',
    title: 'Publish music as a torrent',
    description:
      'Publish an album or single to bittorrented.com/free-music as a torrent, seeded for good by BitTorrented\'s own seedboxes. Use it when the person asks to publish, release or seed their own songs, for example ones they made in Suno and downloaded. Pass the audio files attached to the chat in `songs` (or direct https links in `song_urls`), in track order. A suno.com link does not work: the song has to be downloaded and attached. This makes the music public for anybody to download and it cannot be fully taken back once others have copies, so first show the artist, title and track list and get a yes. Answers at once with an id; then call release_status until it is live, about a minute per album.',
    inputSchema: {
      type: 'object',
      properties: {
        artist: { type: 'string', description: 'The band or artist name, not the Suno account name.' },
        title: { type: 'string', description: 'Title of the album, or of the single.' },
        songs: { type: 'array', items: FILE, description: 'The attached audio files, in track order: MP3, WAV, FLAC, M4A or OGG, up to 200 MB each and 40 in all.' },
        song_urls: { type: 'array', items: { type: 'string' }, description: 'Direct https links to audio files, for songs that are not attached.' },
        song_titles: { type: 'array', items: { type: 'string' }, description: 'One title per song, in the same order. Left out, the file names are used.' },
        cover: { ...FILE, description: 'Cover picture attached or made in the chat (JPG, PNG or WebP).' },
        genre: { type: 'string' },
        year: { type: 'string', description: 'Four digits. This year when left out.' },
        i_own_this: { type: 'boolean', description: 'True only when the person confirmed they own the music and want it given away free. Suno songs count when made on a paid plan.' },
      },
      required: ['artist', 'title', 'i_own_this'],
      additionalProperties: false,
    },
    annotations: { title: 'Publish music as a torrent', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    securitySchemes: security,
    _meta: {
      securitySchemes: security,
      'openai/fileParams': ['songs', 'cover'],
      'openai/toolInvocation/invoking': 'Publishing…',
      'openai/toolInvocation/invoked': 'Publishing started',
    },
  },
  {
    name: 'release_status',
    title: 'Check a release',
    description: 'Where a release is: fetching, uploading, live or failed, and once live its page, magnet link and infohash. Without an id it lists the latest 20 releases published this way.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The id publish_release answered with.' } }, additionalProperties: false },
    annotations: { title: 'Check a release', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    securitySchemes: security,
    _meta: { securitySchemes: security },
  },
  {
    name: 'find_music',
    title: 'Search the free music',
    description: 'Search what is already on bittorrented.com/free-music by band, album or genre: magnet links, infohashes and sizes. Use it to check whether a title is taken or to get the link of an earlier release.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
    annotations: { title: 'Search the free music', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    securitySchemes: security,
    _meta: { securitySchemes: security },
  },
];

const page = (artist: string): string => `${siteOrigin()}/free-music?q=${encodeURIComponent(artist)}`;

async function described(release: Release): Promise<Record<string, unknown>> {
  const base = { id: release.id, artist: release.artist, title: release.title, songs: release.songs, status: release.status };
  if (release.status === 'failed') return { ...base, error: release.error };
  if (release.status !== 'live' || !release.infohash) return { ...base, doing: release.step, next: 'Call release_status again in 15 seconds.' };
  const row = (await listMusic()).find((one) => one.infohash === release.infohash);
  return {
    ...base,
    page: page(release.artist),
    torrent_file: `${siteOrigin()}/free-music/torrent/${release.infohash}.torrent`,
    magnet: row?.magnet ?? null,
    infohash: release.infohash,
    promote: `New: ${release.artist} - ${release.title}. Free to download as a torrent: ${page(release.artist)}`,
  };
}

async function call(accountId: string, name: unknown, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (name === 'publish_release') return described(await startRelease(accountId, readInput(args)));
  if (name === 'release_status') {
    const id = typeof args.id === 'string' ? args.id : '';
    if (id && !/^[0-9a-f-]{36}$/i.test(id)) throw new PublishError('That is not a release id.');
    const found = await listReleases(accountId, id || undefined);
    if (id && !found[0]) throw new PublishError('No release with that id on this account.');
    return id && found[0] ? described(found[0]) : { releases: await Promise.all(found.map(described)) };
  }
  if (name === 'find_music') {
    const words = String(args.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const hits = (await listMusic()).filter((one) => words.every((word) => `${one.name} ${one.genre ?? ''}`.toLowerCase().includes(word)));
    return { found: hits.length, music: hits.slice(0, 25).map((one) => ({ name: one.name, kind: one.kind, songs: one.songs, bytes: one.sizeBytes, infohash: one.infohash, magnet: one.magnet, page: page(one.artist) })) };
  }
  throw new PublishError('No such tool.');
}

const HEADERS = { ...CORS_HEADERS, 'cache-control': 'no-store', 'access-control-expose-headers': 'www-authenticate, mcp-session-id' };
/** Claude's client refuses a list without all three. */
const listed = { resultType: 'complete', ttlMs: 300_000, cacheScope: 'private' };

function challenge(): NextResponse {
  return NextResponse.json(
    { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Sign in to BitTorrented to use this' } },
    { status: 401, headers: { ...HEADERS, 'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl()}", scope="${SCOPE}"` } }
  );
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const accountId = await resolveAccessToken(getServerClient(), request.headers.get('authorization'));
  if (!accountId) return challenge();

  const message = (await request.json().catch(() => null)) as { id?: string | number; method?: unknown; params?: Record<string, unknown> } | null;
  if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.method !== 'string') {
    return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one JSON-RPC request' } }, { status: 400, headers: HEADERS });
  }
  if (message.id === undefined || message.id === null) return new NextResponse(null, { status: 202, headers: HEADERS });
  const answer = (result: unknown): NextResponse => NextResponse.json({ jsonrpc: '2.0', id: message.id, result }, { headers: HEADERS });
  const params = message.params ?? {};

  switch (message.method) {
    case 'initialize':
      return answer({
        protocolVersion: VERSIONS.includes(String(params.protocolVersion)) ? params.protocolVersion : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'bittorrented', title: 'BitTorrented', version: '1.0.0', websiteUrl: siteOrigin() },
        instructions:
          'Publishes the signed-in owner\'s own music to bittorrented.com/free-music as torrents. Take the attached audio files, agree artist, title and track order with the person, call publish_release, then release_status until live, and give them the page link and magnet. If they also have a posting tool such as myna, offer to announce the page link.',
      });
    case 'ping':
      return answer({});
    case 'tools/list':
      return answer({ tools: TOOLS, ...listed });
    case 'resources/list':
      return answer({ resources: [], ...listed });
    case 'resources/templates/list':
      return answer({ resourceTemplates: [], ...listed });
    case 'prompts/list':
      return answer({ prompts: [], ...listed });
    case 'tools/call': {
      const refuse = (text: string): NextResponse => answer({ content: [{ type: 'text', text }], isError: true });
      if (!(await requireAdminUser(accountId))) return refuse('This account may not publish on BitTorrented.');
      try {
        const args = params.arguments && typeof params.arguments === 'object' ? (params.arguments as Record<string, unknown>) : {};
        const result = await call(accountId, params.name, args);
        return answer({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
      } catch (error) {
        if (error instanceof PublishError) return refuse(error.message);
        console.error('[mcp] call failed:', error instanceof Error ? error.message : error);
        return refuse('Something went wrong on our side. Try again.');
      }
    }
    default:
      return NextResponse.json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }, { headers: HEADERS });
  }
}

/** A browser gets the page that says what this is; a client asking for a stream is told there is none. */
export function GET(request: NextRequest): NextResponse {
  if (request.headers.get('accept')?.includes('text/html')) return NextResponse.redirect(`${siteOrigin()}/free-music`, 302);
  return new NextResponse(null, { status: 405, headers: { ...HEADERS, allow: 'POST, OPTIONS' } });
}

export function OPTIONS(): NextResponse {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
