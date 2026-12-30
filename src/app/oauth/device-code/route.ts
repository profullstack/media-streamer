// RFC 8628: the command line asks for a code to show.
import { NextRequest, NextResponse } from 'next/server';
import { startDevice } from '@/lib/mcp-oauth';
import { answer, preflight, readParams } from '@/lib/mcp-oauth/http';
import { getServerClient } from '@/lib/supabase';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const params = await readParams(request);
  return answer(() => startDevice(getServerClient(), params.client_id));
}

export function OPTIONS(): NextResponse {
  return preflight();
}
