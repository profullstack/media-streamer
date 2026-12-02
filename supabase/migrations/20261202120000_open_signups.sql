-- Open signups switch (Anthony, 2026-12-02): "let's also have an /admin toggle for
-- openinvites where you don't need an invite. and opensignups or whatever".
--
-- One site setting, open_signups. Off (the default, and what a missing row means) is
-- the invite-only rule of 20261006010000_invite_only_signup.sql exactly as before.
-- On, an account may be made without an invite code. A code that IS given is still
-- validated and consumed, so invite_redemptions and the invite bonus keep working.
--
-- Admins flip it from /admin through /api/admin/signups (service role, after
-- checkUserAdmin). Every change is logged with who and when.

create table if not exists public.site_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) on delete set null
);

create table if not exists public.site_setting_changes (
  id bigint generated always as identity primary key,
  key text not null,
  value jsonb not null,
  changed_by uuid references auth.users (id) on delete set null,
  changed_at timestamptz not null default now()
);

create index if not exists site_setting_changes_key_idx on public.site_setting_changes (key, changed_at desc);

-- Only the service role (our API routes, after the admin check) reads or writes them.
alter table public.site_settings enable row level security;
alter table public.site_setting_changes enable row level security;
revoke all on public.site_settings from public, anon, authenticated;
revoke all on public.site_setting_changes from public, anon, authenticated;
grant all on public.site_settings to service_role;
grant all on public.site_setting_changes to service_role;

-- The audit trail is written by the database, so no caller can change a setting
-- without leaving a row behind.
create or replace function public.log_site_setting_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.value is not distinct from old.value then
    return new;
  end if;
  insert into public.site_setting_changes (key, value, changed_by, changed_at)
  values (new.key, new.value, new.updated_by, new.updated_at);
  return new;
end;
$$;

drop trigger if exists site_settings_log on public.site_settings;
create trigger site_settings_log
  after insert or update on public.site_settings
  for each row execute function public.log_site_setting_change();

-- Off until an admin turns it on.
insert into public.site_settings (key, value) values ('open_signups', 'false'::jsonb)
on conflict (key) do nothing;

-- True only for an explicit JSON true; a missing row or any other value is "closed".
create or replace function public.signups_open()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select value = 'true'::jsonb from public.site_settings where key = 'open_signups'), false)
$$;

-- As in 20261006120000_invite_limits.sql, except that a signup without a code is let
-- through while signups are open. A code that is given is checked and consumed either way.
create or replace function public.consume_invite_on_signup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code text := public.normalize_invite_code(new.raw_user_meta_data ->> 'invite_code');
  v_id uuid;
begin
  if v_code = '' then
    if public.signups_open() then
      return new;
    end if;
    raise exception 'invite_required: an invite code is required to sign up' using errcode = 'P0001';
  end if;
  update public.invites
     set use_count = use_count + 1, used_by = new.id, used_at = now()
   where code = v_code
     and (expires_at is null or expires_at > now())
     and (max_uses is null or use_count < max_uses)
  returning id into v_id;
  if v_id is null then
    raise exception 'invite_invalid: that invite code is unknown, expired or used up' using errcode = 'P0001';
  end if;
  insert into public.invite_redemptions (invite_id, user_id) values (v_id, new.id);
  return new;
end;
$$;

revoke all on function public.signups_open() from public, anon, authenticated;
revoke all on function public.log_site_setting_change() from public, anon, authenticated;
revoke all on function public.consume_invite_on_signup() from public, anon, authenticated;
grant execute on function public.signups_open() to service_role;

notify pgrst, 'reload schema';
