/**
 * POST /mcp/files: the bytes of one song or cover, for the command line, which has files on
 * a disk and no public link to them. Answers {id: "upload:…"} to name in publish_release.
 */
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebStream } from 'node:stream/web';
import { NextRequest, NextResponse } from 'next/server';
import { requireAdminUser } from '@/lib/admin';
import { resolveAccessToken } from '@/lib/mcp-oauth';
import { MAX_SONG_BYTES, newUpload, PublishError } from '@/lib/own-music/publish';
import { getServerClient } from '@/lib/supabase';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const accountId = await resolveAccessToken(getServerClient(), request.headers.get('authorization'));
  if (!accountId) return NextResponse.json({ error: 'Sign in first' }, { status: 401 });
  if (!(await requireAdminUser(accountId))) return NextResponse.json({ error: 'This account may not publish on BitTorrented' }, { status: 403 });
  if (!request.body) return NextResponse.json({ error: 'Send the file as the request body' }, { status: 400 });
  let path = '';
  try {
    const upload = await newUpload(accountId);
    path = upload.path;
    let bytes = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        done(bytes > MAX_SONG_BYTES ? new PublishError('That file is over 200 MB') : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(request.body as WebStream), cap, createWriteStream(path));
    return NextResponse.json({ id: upload.id, bytes }, { status: 201 });
  } catch (error) {
    if (path) await rm(path, { force: true });
    const known = error instanceof PublishError;
    if (!known) console.error('[mcp] upload failed:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: known ? error.message : 'The upload did not finish' }, { status: known ? 413 : 500 });
  }
}
