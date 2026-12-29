-- Hire a seeder: what the pay2seed hub (20260906030000_pay2seed_hub.sql) was
-- missing to work end to end on our own seedboxes. Additive only.
--
--   openswarm_account_keys   one requester key per account. The public half is
--                            in clear; the private half is sealed in the
--                            member's key vault (src/lib/vault), so no key the
--                            server holds can open it.
--   openswarm_house_leases   which of our seedbox hosts holds the torrent for a
--                            lease the house seeder took (src/lib/openswarm/house):
--                            lease -> host -> infohash, with what was last
--                            verified. One row per lease, one physical copy per
--                            torrent (2026-12-29: "torrents don't need redundancy").
--
-- Service role only: no policies. The app reads and writes both on the owner's
-- or the house's behalf.

create table if not exists public.openswarm_account_keys (
  account_id         uuid primary key references auth.users(id) on delete cascade,
  public_key         text not null unique check (public_key ~ '^ed25519:[0-9a-f]{64}$'),
  -- Always a vault seal (ss2:...). The check is what keeps a plaintext or an old
  -- server-key value from ever being stored here by mistake.
  private_key_sealed text not null check (private_key_sealed like 'ss2:%'),
  created_at         timestamptz not null default now()
);

alter table public.openswarm_account_keys enable row level security;

revoke all on public.openswarm_account_keys from anon, authenticated;
grant all on public.openswarm_account_keys to service_role;

create table if not exists public.openswarm_house_leases (
  lease_id          text primary key references public.openswarm_leases(id) on delete cascade,
  offer_id          text not null references public.openswarm_offers(id) on delete cascade,
  host_id           uuid not null references public.seedbox_rental_hosts(id) on delete restrict,
  infohash          text not null check (infohash ~ '^[0-9a-f]{40}$'),
  -- The per-torrent seed time sent to the host's torlink, in seconds. The
  -- daemons default to two hours, which would stop a lease's torrent the same
  -- afternoon it was taken.
  seed_time_seconds bigint not null check (seed_time_seconds > 0),
  -- Bytes found on the host for this torrent, once measured. Compared with the
  -- offer's size_bytes: more than 5 percent over fails the period.
  measured_bytes    bigint check (measured_bytes is null or measured_bytes >= 0),
  -- The last proof period a verdict was reported for, so a tick does not ask
  -- the host again about a period that is already decided.
  last_period       integer check (last_period is null or last_period >= 0),
  -- held: the host should be seeding it. released: the lease is over and the
  -- torrent was deleted, or left in place for whoever else still needs it.
  status            text not null default 'held' check (status in ('held', 'released')),
  release_reason    text,
  released_at       timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists openswarm_house_leases_held_idx
  on public.openswarm_house_leases (host_id, infohash) where status = 'held';
create index if not exists openswarm_house_leases_infohash_idx
  on public.openswarm_house_leases (infohash) where status = 'held';

alter table public.openswarm_house_leases enable row level security;

revoke all on public.openswarm_house_leases from anon, authenticated;
grant all on public.openswarm_house_leases to service_role;
