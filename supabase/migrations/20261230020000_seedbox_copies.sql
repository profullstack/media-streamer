-- Every torrent one of our seedboxes seeds is seeded by all of them
-- (src/lib/seedbox/copies). Additive: two new tables, service role only.
--
-- seedbox_pool_keeps: torrents an owner uploaded to our pool to seed for good.
-- A paid request (openswarm_house_leases) and a renter's torrent
-- (seedbox_rental_torrents) already have a row saying they are wanted; a free
-- upload had none. The .torrent is kept so another box can start from it.
--
-- seedbox_copies: what the propagation pass knows about one torrent on one box.
--   copy     the pass put it there, so the pass may delete it
--   present  it was there by somebody else's hand: never deleted by the pass
--   gone     a free upload somebody took off this box: not put back
--   failed   the box did not take it, or it never got going: tried again later

create table if not exists public.seedbox_pool_keeps (
  infohash    text primary key check (infohash ~ '^[0-9a-f]{40}$'),
  account_id  uuid references auth.users(id) on delete set null,
  name        text,
  torrent_b64 text not null check (char_length(torrent_b64) between 1 and 1000000),
  created_at  timestamptz not null default now()
);

create table if not exists public.seedbox_copies (
  host_id       uuid not null references public.seedbox_rental_hosts(id) on delete cascade,
  infohash      text not null check (infohash ~ '^[0-9a-f]{40}$'),
  state         text not null check (state in ('copy', 'present', 'gone', 'failed')),
  size_bytes    bigint not null default 0 check (size_bytes >= 0),
  missing_since timestamptz,
  state_at      timestamptz not null default now(),
  primary key (host_id, infohash)
);

create index if not exists seedbox_copies_infohash_idx on public.seedbox_copies (infohash);

alter table public.seedbox_pool_keeps enable row level security;
alter table public.seedbox_copies enable row level security;
revoke all on public.seedbox_pool_keeps, public.seedbox_copies from anon, authenticated;
grant all on public.seedbox_pool_keeps, public.seedbox_copies to service_role;
