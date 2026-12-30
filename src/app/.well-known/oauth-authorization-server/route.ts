import { NextResponse } from 'next/server';
import { CORS_HEADERS, authorizationServerMetadata } from '@/lib/mcp-oauth';

export const dynamic = 'force-dynamic';

export function GET(): NextResponse {
  return NextResponse.json(authorizationServerMetadata(), { headers: { ...CORS_HEADERS, 'cache-control': 'public, max-age=3600' } });
}

export function OPTIONS(): NextResponse {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
