-- The public address each of our seedboxes takes peers on, so a peer a tracker lists can be
-- recognised as ours (src/lib/torrent-peers). Several boxes may share one: the port, which
-- the box itself reports, tells them apart. Values are set by hand, never in this repo.
alter table public.seedbox_rental_hosts add column if not exists peer_ip text;
notify pgrst, 'reload schema';
