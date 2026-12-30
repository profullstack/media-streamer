// RFC 7591 dynamic client registration: public clients only.
import { NextRequest, NextResponse } from 'next/server';
import { registerClient } from '@/lib/mcp-oauth';
import { answer, preflight, readParams } from '@/lib/mcp-oauth/http';
import { getServerClient } from '@/lib/supabase';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const params = await readParams(request);
  return answer(() => registerClient(getServerClient(), params), 201);
}

export function OPTIONS(): NextResponse {
  return preflight();
}
