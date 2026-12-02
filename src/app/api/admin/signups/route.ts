/**
 * Admin: the open-signups switch (src/lib/open-signups.ts).
 *
 * GET  /api/admin/signups               -> { open, updatedAt, updatedBy }
 * POST /api/admin/signups { open: bool } -> turn signups without an invite on or off
 *
 * Admins only, checked here on the server (checkUserAdmin): 401 without a session, 403 for
 * a member who is not an admin. The database logs every change with the admin's id and
 * the time (public.site_setting_changes).
 */

import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getAuthenticatedUser } from '@/lib/auth';
import { checkUserAdmin } from '@/lib/admin';
import { getServerClient } from '@/lib/supabase';
import { readOpenSignups, writeOpenSignups } from '@/lib/open-signups';

export const dynamic = 'force-dynamic';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClient = SupabaseClient<any>;

const NO_STORE = { 'cache-control': 'no-store' };

type Gate = { adminId: string } | { refuse: NextResponse };

async function gate(request: NextRequest): Promise<Gate> {
  const user = await getAuthenticatedUser(request);
  if (!user) return { refuse: NextResponse.json({ error: 'Sign in required' }, { status: 401, headers: NO_STORE }) };
  if (!(await checkUserAdmin(user.id)).isAdmin) {
    return { refuse: NextResponse.json({ error: 'Admins only' }, { status: 403, headers: NO_STORE }) };
  }
  return { adminId: user.id };
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const g = await gate(request);
  if ('refuse' in g) return g.refuse;
  try {
    return NextResponse.json(await readOpenSignups(getServerClient() as AnyClient), { headers: NO_STORE });
  } catch (error) {
    console.error('[AdminSignups] read failed:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Could not read the setting' }, { status: 500, headers: NO_STORE });
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const g = await gate(request);
  if ('refuse' in g) return g.refuse;
  const body = (await request.json().catch(() => ({}))) as { open?: unknown };
  if (typeof body.open !== 'boolean') {
    return NextResponse.json({ error: 'open must be true or false' }, { status: 400, headers: NO_STORE });
  }
  try {
    const state = await writeOpenSignups(getServerClient() as AnyClient, body.open, g.adminId);
    console.info(`[AdminSignups] open_signups=${body.open} by ${g.adminId}`);
    return NextResponse.json(state, { headers: NO_STORE });
  } catch (error) {
    console.error('[AdminSignups] write failed:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Could not save the setting' }, { status: 500, headers: NO_STORE });
  }
}
