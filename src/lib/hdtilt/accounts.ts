/**
 * Repository for `hdtilt_accounts`.
 *
 * Uses the service-role Supabase client (bypasses RLS) and scopes every query
 * by an explicit userId. Tokens are the user's own hdtilt OAuth tokens: they are
 * stored server-side only in this table (RLS restricts reads to the owner and
 * the service role) and are never returned to the browser.
 */

import { createServerClient } from '@/lib/supabase';

const TABLE = 'hdtilt_accounts';

export interface HdtiltAccount {
  id: string;
  userId: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  connectedAt: string;
  lastSyncedAt: string | null;
  libraryVersion: string | null;
}

interface DbRow {
  id: string;
  user_id: string;
  access_token: string;
  refresh_token: string | null;
  expires_at: number | null;
  connected_at: string;
  last_synced_at: string | null;
  library_version: string | null;
}

function rowToAccount(row: DbRow): HdtiltAccount {
  return {
    id: row.id,
    userId: row.user_id,
    accessToken: row.access_token,
    refreshToken: row.refresh_token,
    expiresAt: row.expires_at,
    connectedAt: row.connected_at,
    lastSyncedAt: row.last_synced_at,
    libraryVersion: row.library_version,
  };
}

export async function getHdtiltAccount(userId: string): Promise<HdtiltAccount | null> {
  const supabase = createServerClient();
  const { data, error } = await supabase
    .from(TABLE)
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to read hdtilt account: ${error.message}`);
  }
  return data ? rowToAccount(data as DbRow) : null;
}

export interface SaveHdtiltAccountInput {
  userId: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
}

/** Create or replace the user's single hdtilt connection. */
export async function saveHdtiltAccount(input: SaveHdtiltAccountInput): Promise<HdtiltAccount> {
  const supabase = createServerClient();
  const { data, error } = await supabase
    .from(TABLE)
    .upsert(
      {
        user_id: input.userId,
        access_token: input.accessToken,
        refresh_token: input.refreshToken,
        expires_at: input.expiresAt,
        connected_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' }
    )
    .select('*')
    .single();

  if (error || !data) {
    throw new Error(`Failed to save hdtilt account: ${error?.message ?? 'no data'}`);
  }
  return rowToAccount(data as DbRow);
}

export interface UpdateHdtiltTokensInput {
  userId: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
}

/** Refresh the stored tokens in place after a refresh-token grant. */
export async function updateHdtiltTokens(input: UpdateHdtiltTokensInput): Promise<void> {
  const supabase = createServerClient();
  const { error } = await supabase
    .from(TABLE)
    .update({
      access_token: input.accessToken,
      refresh_token: input.refreshToken,
      expires_at: input.expiresAt,
    })
    .eq('user_id', input.userId);

  if (error) {
    throw new Error(`Failed to update hdtilt tokens: ${error.message}`);
  }
}

export async function markHdtiltSynced(input: {
  userId: string;
  libraryVersion: string | null;
}): Promise<void> {
  const supabase = createServerClient();
  const { error } = await supabase
    .from(TABLE)
    .update({
      last_synced_at: new Date().toISOString(),
      library_version: input.libraryVersion,
    })
    .eq('user_id', input.userId);

  if (error) {
    throw new Error(`Failed to mark hdtilt synced: ${error.message}`);
  }
}

export async function deleteHdtiltAccount(userId: string): Promise<void> {
  const supabase = createServerClient();
  const { error } = await supabase.from(TABLE).delete().eq('user_id', userId);
  if (error) {
    throw new Error(`Failed to delete hdtilt account: ${error.message}`);
  }
}
