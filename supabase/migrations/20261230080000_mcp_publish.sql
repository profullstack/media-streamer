-- OAuth 2.1 for the MCP server at /mcp (ChatGPT, Claude, our CLI), and the releases it
-- publishes to /free-music. Additive. Service role only; codes and tokens are stored as
-- SHA-256 hashes. Reads and writes: src/lib/mcp-oauth, src/lib/own-music/publish.

create table if not exists public.mcp_oauth_clients (
  client_id     text primary key,
  client_name   text not null check (char_length(client_name) between 1 and 200),
  redirect_uris text[] not null check (cardinality(redirect_uris) between 1 and 20),
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz
);

-- The command line's own client: device sign-in only, so its redirect is never used.
insert into public.mcp_oauth_clients (client_id, client_name, redirect_uris)
values ('bittorrented-music-cli', 'bittorrented-music command line', array['https://bittorrented.com/oauth/device'])
on conflict (client_id) do nothing;

create table if not exists public.mcp_oauth_codes (
  code_hash      text primary key,
  client_id      text not null references public.mcp_oauth_clients(client_id) on delete cascade,
  user_id        uuid not null references auth.users(id) on delete cascade,
  redirect_uri   text not null,
  code_challenge text not null,
  expires_at     timestamptz not null,
  used_at        timestamptz
);

create table if not exists public.mcp_oauth_tokens (
  id                 uuid primary key default gen_random_uuid(),
  client_id          text not null references public.mcp_oauth_clients(client_id) on delete cascade,
  user_id            uuid not null references auth.users(id) on delete cascade,
  access_hash        text not null unique,
  refresh_hash       text not null unique,
  access_expires_at  timestamptz not null,
  refresh_expires_at timestamptz not null,
  created_at         timestamptz not null default now(),
  last_used_at       timestamptz,
  revoked_at         timestamptz
);
create index if not exists mcp_oauth_tokens_user_idx on public.mcp_oauth_tokens (user_id);

create table if not exists public.mcp_oauth_device_codes (
  device_hash    text primary key,
  user_code_hash text not null unique,
  user_id        uuid references auth.users(id) on delete cascade,
  status         text not null default 'pending' check (status in ('pending', 'approved', 'denied', 'consumed')),
  expires_at     timestamptz not null
);

create table if not exists public.music_releases (
  id         uuid primary key default gen_random_uuid(),
  account_id uuid not null references auth.users(id) on delete cascade,
  artist     text not null,
  title      text not null,
  songs      integer not null default 0,
  status     text not null default 'working' check (status in ('working', 'live', 'failed')),
  step       text not null default 'starting',
  error      text,
  infohash   text check (infohash ~ '^[0-9a-f]{40}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists music_releases_account_idx on public.music_releases (account_id, created_at desc);
-- Two calls for the same release at once: the second is refused, not published twice.
create unique index if not exists music_releases_one_at_a_time on public.music_releases (lower(artist), lower(title)) where status = 'working';

do $$ declare t text; begin
  foreach t in array array['mcp_oauth_clients', 'mcp_oauth_codes', 'mcp_oauth_tokens', 'mcp_oauth_device_codes', 'music_releases'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;
