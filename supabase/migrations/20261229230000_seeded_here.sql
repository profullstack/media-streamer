-- "Seeded by BitTorrented": mark the index rows for torrents one of our own
-- seedboxes holds because the files were uploaded here (an admin's own files
-- on the pool, or a paid /swarm request). See src/lib/torrent-index/seeded-here.ts.
-- Additive: one nullable column and a partial index over the few rows that have it.

alter table public.bt_torrents add column if not exists seeded_here_at timestamptz;

create index if not exists bt_torrents_seeded_here_idx
  on public.bt_torrents (seeded_here_at desc) where seeded_here_at is not null;
