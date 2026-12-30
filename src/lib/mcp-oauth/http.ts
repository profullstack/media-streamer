/** What the /oauth endpoints share: reading a form or JSON body, and answering OAuth errors. */
import { NextRequest, NextResponse } from 'next/server';
import { CORS_HEADERS, OAuthError } from './index';

const HEADERS = { ...CORS_HEADERS, 'cache-control': 'no-store', pragma: 'no-cache' };

export async function readParams(request: NextRequest): Promise<Record<string, unknown>> {
  if ((request.headers.get('content-type') ?? '').includes('application/json')) {
    const body: unknown = await request.json().catch(() => null);
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  }
  return Object.fromEntries(new URLSearchParams(await request.text()));
}

export async function answer(work: () => Promise<unknown>, status = 200): Promise<NextResponse> {
  try {
    return NextResponse.json(await work(), { status, headers: HEADERS });
  } catch (error) {
    if (error instanceof OAuthError) return NextResponse.json(error.body(), { status: error.status, headers: HEADERS });
    console.error('[oauth] failed:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'server_error' }, { status: 500, headers: HEADERS });
  }
}

export function preflight(): NextResponse {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

/** A decision taken on our own page: the browser names our origin on a POST, and no other site can fake it. */
export function fromOurPage(request: NextRequest, origin: string): boolean {
  return request.headers.get('origin') === origin;
}
