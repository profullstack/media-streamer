-- own_music_torrents: the music we made and own the copyright of, as torrents.
-- The public page /free-music lists exactly these rows and nothing else, so a
-- row here is the statement "this is ours to give away". Written by hand
-- (an admin's import), never by a member's upload.
create table if not exists public.own_music_torrents (
  infohash    text primary key check (infohash ~ '^[0-9a-f]{40}$'),
  torrent_id  uuid references public.bt_torrents(id) on delete set null,
  name        text not null,
  kind        text not null check (kind in ('album', 'discography')),
  artist      text not null,
  album       text,
  year        text,
  genre       text,
  songs       integer not null default 0,
  albums      integer not null default 1,
  size_bytes  bigint not null check (size_bytes > 0),
  magnet      text not null,
  torrent_b64 text not null check (char_length(torrent_b64) between 1 and 1000000),
  created_at  timestamptz not null default now()
);
create index if not exists own_music_torrents_artist_idx on public.own_music_torrents (artist);

alter table public.own_music_torrents enable row level security;
revoke all on public.own_music_torrents from anon, authenticated;
grant all on public.own_music_torrents to service_role;
