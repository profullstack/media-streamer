-- Stats for a paid seed (Anthony, 2026-12-29: "add robust stats for paid seeds").
--
-- A lease gets one verdict per proof period (every 6 hours by default), so the
-- offer's page could only say what a host reported hours ago. The house seeder
-- reads every host on every pass (5 minutes); these columns keep what it last
-- read for the lease's torrent, so the page can show the state, the peers and
-- the bytes uploaded as of the last pass, and how old that reading is.
--
-- All nullable and additive: a row is unread until the first pass after this.

alter table public.openswarm_house_leases
  add column if not exists seen_status    text,
  add column if not exists seen_peers     integer check (seen_peers is null or seen_peers >= 0),
  add column if not exists seen_progress  numeric check (seen_progress is null or (seen_progress >= 0 and seen_progress <= 100)),
  -- As the host's daemon counts it: since that daemon last started, not since the lease began.
  add column if not exists seen_uploaded  bigint check (seen_uploaded is null or seen_uploaded >= 0),
  add column if not exists seen_at        timestamptz;
