// RFC 7009: always 200. Revoking either token ends the whole grant.
import { NextRequest, NextResponse } from 'next/server';
import { revokeToken } from '@/lib/mcp-oauth';
import { answer, preflight, readParams } from '@/lib/mcp-oauth/http';
import { getServerClient } from '@/lib/supabase';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const params = await readParams(request);
  return answer(async () => {
    if (typeof params.token === 'string' && params.token) await revokeToken(getServerClient(), params.token);
    return {};
  });
}

export function OPTIONS(): NextResponse {
  return preflight();
}
