-- Paying anybody to seed our own music (own_music_torrents). No account: a
-- seeder is an address we can connect to and a wallet to pay.
-- Every dollar is granted by music_seed_credit, which holds the settings row
-- while it reads the month's total, so the cap holds whatever calls it.
create table if not exists public.music_seed_settings (
  id               boolean primary key default true check (id),
  open             boolean not null default false,
  payouts_on       boolean not null default false,
  -- what holding one copy of everything (every discography) costs us a month, fee included
  catalogue_usd    numeric(12,2) not null default 0 check (catalogue_usd >= 0),
  -- the house's part of it, in basis points
  fee_bps          integer not null default 500 check (fee_bps between 0 and 10000),
  -- all seeders together, fee included
  monthly_cap_usd  numeric(12,2) not null default 0 check (monthly_cap_usd >= 0),
  min_payout_usd   numeric(12,2) not null default 1 check (min_payout_usd > 0),
  max_seeders      integer not null default 100 check (max_seeders >= 0),
  -- a free catalogue pass on nixamp.com for a year of seeding everything
  pass_offer       boolean not null default false,
  -- our own boxes: never paid
  own_ips          text[] not null default '{}'
);
insert into public.music_seed_settings (id) values (true) on conflict do nothing;

create table if not exists public.music_seeders (
  id             uuid primary key default gen_random_uuid(),
  token_hash     text not null unique,
  ip             text,
  port           integer not null check (port between 1 and 65535),
  email          text not null,
  payout_address text not null,
  payout_network text not null check (payout_network in ('USDC_POL', 'USDC_SOL')),
  infohashes     text[] not null check (cardinality(infohashes) between 1 and 1000),
  status         text not null default 'waiting' check (status in ('waiting', 'seeding', 'failing', 'stopped')),
  last_ratio     numeric(5,4) not null default 0,
  fails          integer not null default 0,
  note           text,
  last_check_at  timestamptz,
  next_check_at  timestamptz not null default now(),
  probed_at      timestamptz,
  balance_usd    numeric(14,6) not null default 0 check (balance_usd >= 0),
  earned_usd     numeric(14,6) not null default 0,
  paid_usd       numeric(14,6) not null default 0,
  created_at     timestamptz not null default now()
);
create unique index if not exists music_seeders_ip_idx on public.music_seeders (ip) where ip is not null and status <> 'stopped';
create index if not exists music_seeders_due_idx on public.music_seeders (next_check_at) where status <> 'stopped' and ip is not null;

create table if not exists public.music_seed_rounds (
  id           bigserial primary key,
  seeder_id    uuid not null references public.music_seeders(id) on delete cascade,
  passed       integer not null,
  sampled      integer not null,
  -- what it cost us, and what the seeder got of it after the fee
  gross_usd    numeric(14,6) not null default 0,
  credited_usd numeric(14,6) not null default 0,
  detail       text,
  created_at   timestamptz not null default now()
);
create index if not exists music_seed_rounds_month_idx on public.music_seed_rounds (created_at);

create table if not exists public.music_payouts (
  id         uuid primary key default gen_random_uuid(),
  seeder_id  uuid not null references public.music_seeders(id),
  amount_usd numeric(12,2) not null check (amount_usd > 0),
  address    text not null,
  network    text not null,
  -- unknown: the payment call broke off, so the money may have left. Never retried by code.
  status     text not null default 'sending' check (status in ('sending', 'sent', 'failed', 'unknown')),
  coinpay_id text,
  tx_hash    text,
  error      text,
  created_at timestamptz not null default now()
);

-- One finished check: write the round, and grant what it earned inside the cap.
create or replace function public.music_seed_credit(
  p_seeder uuid, p_amount numeric, p_passed integer, p_sampled integer, p_detail text, p_next timestamptz
) returns numeric language plpgsql security definer set search_path = public as $$
declare
  s public.music_seed_settings%rowtype;
  spent numeric;
  gross numeric := 0;
  granted numeric := 0;
begin
  select * into s from public.music_seed_settings where id for update;
  if s.open and p_amount > 0 then
    select coalesce(sum(gross_usd), 0) into spent from public.music_seed_rounds
      where created_at >= date_trunc('month', now());
    gross := greatest(0, least(round(p_amount, 6), s.monthly_cap_usd - spent));
    granted := trunc(gross * (10000 - s.fee_bps) / 10000, 6);
  end if;
  insert into public.music_seed_rounds (seeder_id, passed, sampled, gross_usd, credited_usd, detail)
    values (p_seeder, p_passed, p_sampled, gross, granted, left(p_detail, 500));
  update public.music_seeders set
    status = case when p_passed > 0 then 'seeding' else 'failing' end,
    fails = case when p_passed > 0 then 0 else fails + 1 end,
    last_ratio = case when p_sampled > 0 then p_passed::numeric / p_sampled else 0 end,
    note = left(p_detail, 500),
    last_check_at = now(), next_check_at = p_next,
    balance_usd = balance_usd + granted, earned_usd = earned_usd + granted
  where id = p_seeder and status <> 'stopped';
  return granted;
end $$;

-- Take a due balance off a seeder and into one payout row, or return nothing.
create or replace function public.music_payout_begin(p_seeder uuid)
returns setof public.music_payouts language plpgsql security definer set search_path = public as $$
declare
  s public.music_seed_settings%rowtype;
  m public.music_seeders%rowtype;
  amount numeric;
begin
  select * into s from public.music_seed_settings where id;
  if not s.payouts_on then return; end if;
  select * into m from public.music_seeders where id = p_seeder for update;
  amount := trunc(m.balance_usd, 2);
  if amount is null or amount < s.min_payout_usd then return; end if;
  update public.music_seeders set balance_usd = balance_usd - amount where id = p_seeder;
  return query insert into public.music_payouts (seeder_id, amount_usd, address, network)
    values (p_seeder, amount, m.payout_address, m.payout_network) returning *;
end $$;

-- Record how a payout ended. A refusal gives the balance back; 'unknown' does not.
create or replace function public.music_payout_end(p_id uuid, p_status text, p_coinpay text, p_tx text, p_error text)
returns void language plpgsql security definer set search_path = public as $$
declare p public.music_payouts%rowtype;
begin
  update public.music_payouts set status = p_status, coinpay_id = p_coinpay, tx_hash = p_tx, error = left(p_error, 500)
    where id = p_id and status = 'sending' returning * into p;
  if p.id is null then return; end if;
  if p_status = 'sent' then
    update public.music_seeders set paid_usd = paid_usd + p.amount_usd where id = p.seeder_id;
  elsif p_status = 'failed' then
    update public.music_seeders set balance_usd = balance_usd + p.amount_usd where id = p.seeder_id;
  end if;
end $$;

-- A seeder's checks since the first one that passed.
create or replace function public.music_seed_record(p_seeder uuid)
returns table (since timestamptz, passed bigint, sampled bigint) language sql stable security definer set search_path = public as $$
  select f.at, coalesce(sum(r.passed), 0)::bigint, coalesce(sum(r.sampled), 0)::bigint
  from (select min(created_at) as at from public.music_seed_rounds where seeder_id = p_seeder and music_seed_rounds.passed > 0) f
  left join public.music_seed_rounds r on r.seeder_id = p_seeder and r.created_at >= f.at
  group by f.at
$$;

alter table public.music_seed_settings enable row level security;
alter table public.music_seeders enable row level security;
alter table public.music_seed_rounds enable row level security;
alter table public.music_payouts enable row level security;
revoke all on public.music_seed_settings, public.music_seeders, public.music_seed_rounds, public.music_payouts from anon, authenticated;
grant all on public.music_seed_settings, public.music_seeders, public.music_seed_rounds, public.music_payouts to service_role;
grant usage on sequence public.music_seed_rounds_id_seq to service_role;
revoke all on function public.music_seed_credit(uuid, numeric, integer, integer, text, timestamptz) from public, anon, authenticated;
revoke all on function public.music_payout_begin(uuid) from public, anon, authenticated;
revoke all on function public.music_payout_end(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.music_seed_credit(uuid, numeric, integer, integer, text, timestamptz) to service_role;
grant execute on function public.music_payout_begin(uuid) to service_role;
grant execute on function public.music_payout_end(uuid, text, text, text, text) to service_role;
revoke all on function public.music_seed_record(uuid) from public, anon, authenticated;
grant execute on function public.music_seed_record(uuid) to service_role;
