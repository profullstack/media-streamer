/**
 * The open-signups rule in the database (supabase/migrations/20261202120000_open_signups.sql),
 * run for real in an in-process Postgres (PGlite) on top of the invite migrations it changes.
 * auth.users and the Supabase roles are stubbed to the columns the trigger reads.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const migration = (name: string) => readFileSync(resolve(__dirname, '../../supabase/migrations', name), 'utf8');

const STUBS = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  create schema extensions;
  create function extensions.uuid_generate_v4() returns uuid language sql as 'select gen_random_uuid()';
  create schema auth;
  create table auth.users (
    id uuid primary key default gen_random_uuid(),
    created_at timestamptz not null default now(),
    raw_user_meta_data jsonb not null default '{}'::jsonb
  );
`;

let db: PGlite;

async function signUp(meta: Record<string, unknown> = {}): Promise<string> {
  const { rows } = await db.query<{ id: string }>('insert into auth.users (raw_user_meta_data) values ($1) returning id', [
    JSON.stringify(meta),
  ]);
  return rows[0].id;
}

async function setOpen(value: unknown, by: string | null = null): Promise<void> {
  await db.query(
    `insert into public.site_settings (key, value, updated_by) values ('open_signups', $1::jsonb, $2)
     on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
    [JSON.stringify(value), by]
  );
}

async function invite(code: string, maxUses: number | null = 1): Promise<void> {
  await db.query('insert into public.invites (code, max_uses) values ($1, $2)', [code, maxUses]);
}

async function useCount(code: string): Promise<number> {
  const { rows } = await db.query<{ use_count: number }>('select use_count from public.invites where code = $1', [code]);
  return rows[0].use_count;
}

describe('open signups in the database', { timeout: 20_000 }, () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(STUBS);
    await db.exec(migration('20261006010000_invite_only_signup.sql'));
    await db.exec(migration('20261006120000_invite_limits.sql'));
    await db.exec(migration('20261202120000_open_signups.sql'));
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  beforeEach(async () => {
    await setOpen(false);
  });

  it('starts closed', async () => {
    await db.exec(`delete from public.site_settings`);
    await db.exec(migration('20261202120000_open_signups.sql'));
    const { rows } = await db.query<{ open: boolean }>('select public.signups_open() as open');
    expect(rows[0].open).toBe(false);
  });

  it('refuses a signup without a code while closed', async () => {
    await expect(signUp()).rejects.toThrow(/invite_required/);
    await expect(signUp({ invite_code: '' })).rejects.toThrow(/invite_required/);
  });

  it('treats a missing row or a non-true value as closed', async () => {
    await setOpen('true'); // the string "true", not JSON true
    await expect(signUp()).rejects.toThrow(/invite_required/);
    await db.exec(`delete from public.site_settings where key = 'open_signups'`);
    await expect(signUp()).rejects.toThrow(/invite_required/);
  });

  it('allows a signup without a code only while open', async () => {
    await setOpen(true);
    const id = await signUp();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    await setOpen(false);
    await expect(signUp()).rejects.toThrow(/invite_required/);
  });

  it('still consumes a code that is given, open or closed', async () => {
    await invite('AAAAABBBBB', 2);
    await signUp({ invite_code: 'AAAAA-BBBBB' });
    expect(await useCount('AAAAABBBBB')).toBe(1);

    await setOpen(true);
    const id = await signUp({ invite_code: 'aaaaa-bbbbb' });
    expect(await useCount('AAAAABBBBB')).toBe(2);
    const { rows } = await db.query('select 1 from public.invite_redemptions where user_id = $1', [id]);
    expect(rows).toHaveLength(1);
  });

  it('still refuses a bad or spent code while open', async () => {
    await setOpen(true);
    await expect(signUp({ invite_code: 'ZZZZZZZZZZ' })).rejects.toThrow(/invite_invalid/);
    await invite('CCCCCDDDDD', 1);
    await signUp({ invite_code: 'CCCCCDDDDD' });
    await expect(signUp({ invite_code: 'CCCCCDDDDD' })).rejects.toThrow(/invite_invalid/);
  });

  it('logs who changed the setting and when', async () => {
    await invite('EEEEEFFFFF');
    const admin = await signUp({ invite_code: 'EEEEEFFFFF' });
    await db.exec('delete from public.site_setting_changes');
    await setOpen(true, admin);
    await setOpen(true, admin); // no change, no row
    await setOpen(false, admin);
    const { rows } = await db.query<{ value: boolean; changed_by: string }>(
      `select value, changed_by from public.site_setting_changes where key = 'open_signups' order by id`
    );
    expect(rows).toEqual([
      { value: true, changed_by: admin },
      { value: false, changed_by: admin },
    ]);
  });

  it('keeps the settings away from anon and authenticated', async () => {
    const { rows } = await db.query<{ anon: boolean; authed: boolean; service: boolean }>(
      `select has_table_privilege('anon', 'public.site_settings', 'select') as anon,
              has_table_privilege('authenticated', 'public.site_settings', 'update') as authed,
              has_table_privilege('service_role', 'public.site_settings', 'update') as service`
    );
    expect(rows[0]).toEqual({ anon: false, authed: false, service: true });
  });
});
