/**
 * Open signups: an admin switch that lets anyone register without an invite.
 *
 * Anthony, 2026-12-02: "let's also have an /admin toggle for openinvites where you don't
 * need an invite. and opensignups or whatever". Off is the invite-only site of
 * src/lib/site-offline.ts and src/lib/invites.ts, exactly as before; on, a signup needs
 * no code (one that is given is still checked and consumed).
 *
 * The setting is the `open_signups` row of public.site_settings
 * (supabase/migrations/20261202120000_open_signups.sql), and the database enforces it:
 * the a_consume_invite_on_signup trigger asks signups_open(). This module reads it for
 * the pages and the gate, and writes it for /api/admin/signups. Every read fails closed:
 * an error, a missing row or anything but JSON true is "invite only".
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { getServerClient } from '@/lib/supabase';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClient = SupabaseClient<any>;

export const OPEN_SIGNUPS_KEY = 'open_signups';

/** How long the proxy and pages reuse one answer. A flip shows everywhere within this. */
const CACHE_MS = 15_000;
/** A slow database answers "invite only" rather than holding up the page. */
const READ_TIMEOUT_MS = 3000;
/** After a read that failed, how soon the next request tries again. */
const FAILED_READ_RETRY_MS = 2000;

export interface OpenSignupsState {
  open: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

interface SettingRow {
  value: unknown;
  updated_at: string | null;
  updated_by: string | null;
}

/** The setting as stored, straight from the database. Throws on a query error. */
export async function readOpenSignups(client: AnyClient): Promise<OpenSignupsState> {
  const { data, error } = await client
    .from('site_settings')
    .select('value, updated_at, updated_by')
    .eq('key', OPEN_SIGNUPS_KEY)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const row = data as SettingRow | null;
  return { open: row?.value === true, updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null };
}

/** Turn signups on or off; the database logs who and when (site_setting_changes). */
export async function writeOpenSignups(client: AnyClient, open: boolean, adminId: string): Promise<OpenSignupsState> {
  const updatedAt = new Date().toISOString();
  const { error } = await client
    .from('site_settings')
    .upsert({ key: OPEN_SIGNUPS_KEY, value: open, updated_at: updatedAt, updated_by: adminId }, { onConflict: 'key' });
  if (error) throw new Error(error.message);
  cached = { open, until: Date.now() + CACHE_MS };
  return { open, updatedAt, updatedBy: adminId };
}

let cached: { open: boolean; until: number } | null = null;

/** Forget the cached answer (tests). */
export function resetOpenSignupsCache(): void {
  cached = null;
}

/**
 * Whether anyone may sign up without an invite, cached for 15 seconds. Fails closed:
 * no database, an error or a missing row all answer false.
 */
export async function signupsOpen(client?: AnyClient): Promise<boolean> {
  if (cached && cached.until > Date.now()) return cached.open;
  // A read that fails keeps the last answer that was actually read: a slow database is
  // not somebody switching signups off. With nothing read yet, it is still "invite only".
  let open = cached?.open ?? false;
  try {
    const read = readOpenSignups(client ?? (getServerClient() as AnyClient));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), READ_TIMEOUT_MS);
    });
    try {
      open = (await Promise.race([read, timeout])).open;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Keep `open` as it was; ask again soon rather than after the full cache time.
    cached = { open, until: Date.now() + FAILED_READ_RETRY_MS };
    return open;
  }
  cached = { open, until: Date.now() + CACHE_MS };
  return open;
}
