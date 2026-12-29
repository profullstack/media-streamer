-- Uploading a torrent's files to the seedbox that is paid to seed it.
--
-- Hiring a seeder (20261229120000_hire_a_seeder.sql) assumed a swarm: the host
-- is handed a magnet and fetches the data from whoever has it. A torrent a
-- member made in the browser from their own files has no one. So the request
-- keeps its .torrent here, and the member sends the files through the site to
-- one host (src/lib/openswarm/uploads). Additive only.
--
--   offer_id     the paid request the upload is for; one upload per request.
--   torrent_b64  the .torrent, base64. A host needs the piece hashes to check
--                files it is sent, and nobody else can supply them.
--   host_id      the host the files go to, once chosen. Every chunk of an
--                upload and the lease later placed for the same infohash must
--                land on the same box (house/seeder.ts chooseHost reads this).
--   finished_at  when the host was told to add the torrent over the files.
--
-- Service role only: no policies. The app reads and writes on the owner's behalf.

create table if not exists public.openswarm_uploads (
  offer_id    text primary key references public.openswarm_offers(id) on delete cascade,
  infohash    text not null check (infohash ~ '^[0-9a-f]{40}$'),
  account_id  uuid not null references auth.users(id) on delete cascade,
  -- 700 KiB of .torrent is under a million base64 characters.
  torrent_b64 text not null check (char_length(torrent_b64) between 1 and 1000000),
  host_id     uuid references public.seedbox_rental_hosts(id) on delete set null,
  finished_at timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists openswarm_uploads_infohash_idx
  on public.openswarm_uploads (infohash, updated_at desc) where host_id is not null;

alter table public.openswarm_uploads enable row level security;

revoke all on public.openswarm_uploads from anon, authenticated;
grant all on public.openswarm_uploads to service_role;
