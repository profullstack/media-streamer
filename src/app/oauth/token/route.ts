// Authorization code (PKCE), device code and refresh token grants.
import { NextRequest, NextResponse } from 'next/server';
import { DEVICE_GRANT, exchangeCode, exchangeDeviceCode, OAuthError, refreshTokens } from '@/lib/mcp-oauth';
import { answer, preflight, readParams } from '@/lib/mcp-oauth/http';
import { getServerClient } from '@/lib/supabase';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const params = await readParams(request);
  return answer(async () => {
    const db = getServerClient();
    if (params.grant_type === 'authorization_code') return exchangeCode(db, params);
    if (params.grant_type === 'refresh_token') return refreshTokens(db, params);
    if (params.grant_type === DEVICE_GRANT) return exchangeDeviceCode(db, params);
    throw new OAuthError('unsupported_grant_type', 'Unsupported grant type');
  });
}

export function OPTIONS(): NextResponse {
  return preflight();
}
