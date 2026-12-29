-- Where each of an account's torrents lives, when the account has several seedboxes.
--
-- A send picks one seedbox (at random unless the owner named one) and records it
-- here. One row per account and infohash: a torrent is on exactly one of the
-- account's boxes, never two (2026-12-29: "just need to maintain a list and no
-- need for dups", "torrents don't need redundancy"). Progress and playback look
-- the box up here instead of assuming the default one.
--
-- Service role only: no policies. The app reads and writes it on the owner's behalf.

create table if not exists public.account_seedbox_torrents (
  account_id uuid not null,
  infohash   text not null check (infohash ~ '^[0-9a-f]{40}$'),
  seedbox_id uuid not null references public.account_seedbox_configs(id) on delete cascade,
  name       text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (account_id, infohash)
);

create index if not exists account_seedbox_torrents_seedbox_idx
  on public.account_seedbox_torrents (seedbox_id);

alter table public.account_seedbox_torrents enable row level security;

revoke all on public.account_seedbox_torrents from anon, authenticated;
grant all on public.account_seedbox_torrents to service_role;
