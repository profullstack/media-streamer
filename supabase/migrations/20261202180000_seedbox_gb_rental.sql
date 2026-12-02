-- BitTorrented seedbox: rent capacity on our own box, prepaid per GB downloaded.
--
-- Neutral capacity rental (about $0.35 per GB), never priced per title. A member
-- accepts the rental terms, buys a GB pack through CoinPay (metadata.type =
-- 'seedbox_gb', settled by the one CoinPay webhook), adds magnets that bittorrented
-- hands to the shared host's torlink, and is charged the full size of each torrent
-- once when it finishes. See src/lib/seedbox/rental/.
--
-- Tables:
--   seedbox_rental_hosts              our hosts; URLs and tokens are ENV NAMES, never values
--   seedbox_rental_terms_acceptances  who accepted which terms version, when
--   seedbox_gb_orders                 a GB pack checkout (one CoinPay payment each)
--   seedbox_gb_balances               per member: GB bought, GB used
--   seedbox_gb_ledger                 every credit and charge; ref is UNIQUE (idempotency)
--   seedbox_rental_torrents           which member added which infohash on which host
--
-- Functions (service role only):
--   seedbox_gb_credit_order(payment_id, event)  credit a paid order once
--   seedbox_gb_charge_torrent(torrent_id, bytes) charge a finished torrent once

CREATE OR REPLACE FUNCTION update_seedbox_rental_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = '';

-- ---------------------------------------------------------------------------
-- Hosts
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS seedbox_rental_hosts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT 'BitTorrented seedbox',
  region TEXT NOT NULL DEFAULT '',
  price_usd_per_gb NUMERIC(10, 4) NOT NULL DEFAULT 0.35,
  capacity_gb NUMERIC(12, 1),
  free_gb NUMERIC(12, 1),
  -- Names of env vars (synced from the logicsrc vault), never URLs or tokens.
  add_api_url_env TEXT,
  files_url_env TEXT,
  add_token_env TEXT,
  files_token_env TEXT,
  active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seedbox_rental_hosts_price_check CHECK (price_usd_per_gb > 0),
  CONSTRAINT seedbox_rental_hosts_env_names_check CHECK (
    (add_api_url_env IS NULL OR add_api_url_env ~ '^SEEDBOX_RENTAL_[A-Z0-9_]+$') AND
    (files_url_env IS NULL OR files_url_env ~ '^SEEDBOX_RENTAL_[A-Z0-9_]+$') AND
    (add_token_env IS NULL OR add_token_env ~ '^SEEDBOX_RENTAL_[A-Z0-9_]+$') AND
    (files_token_env IS NULL OR files_token_env ~ '^SEEDBOX_RENTAL_[A-Z0-9_]+$')
  )
);

ALTER TABLE seedbox_rental_hosts ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Service role manages seedbox rental hosts"
  ON seedbox_rental_hosts FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role');

CREATE TRIGGER trigger_seedbox_rental_hosts_updated_at
  BEFORE UPDATE ON seedbox_rental_hosts
  FOR EACH ROW EXECUTE FUNCTION update_seedbox_rental_updated_at();

-- inference.vienna (c0mpute node, 3.1 TB disk), reached from dev2 over the private
-- network. The app also needs all four env values set before it offers this host.
INSERT INTO seedbox_rental_hosts
  (slug, label, region, price_usd_per_gb, capacity_gb, free_gb,
   add_api_url_env, files_url_env, add_token_env, files_token_env, active)
VALUES
  ('vienna-1', 'BitTorrented seedbox', 'Vienna, AT', 0.35, 3100, 3100,
   'SEEDBOX_RENTAL_ADD_API_URL', 'SEEDBOX_RENTAL_FILES_URL',
   'SEEDBOX_RENTAL_API_TOKEN', 'SEEDBOX_RENTAL_FILES_TOKEN', TRUE)
ON CONFLICT (slug) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Terms acceptance
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS seedbox_rental_terms_acceptances (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  terms_version TEXT NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, terms_version)
);

ALTER TABLE seedbox_rental_terms_acceptances ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Members read own rental terms acceptances"
  ON seedbox_rental_terms_acceptances FOR SELECT
  USING (auth.uid() = user_id);
CREATE POLICY "Service role manages rental terms acceptances"
  ON seedbox_rental_terms_acceptances FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role');

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS seedbox_gb_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  host_id UUID NOT NULL REFERENCES seedbox_rental_hosts(id),
  gb NUMERIC(12, 3) NOT NULL,
  price_usd_per_gb NUMERIC(10, 4) NOT NULL,
  amount_usd NUMERIC(10, 2) NOT NULL,
  terms_version TEXT NOT NULL,
  coinpayportal_payment_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  webhook_event_type TEXT,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seedbox_gb_orders_status_check CHECK (status IN ('pending', 'paid', 'expired')),
  CONSTRAINT seedbox_gb_orders_gb_check CHECK (gb > 0),
  CONSTRAINT seedbox_gb_orders_amount_check CHECK (amount_usd > 0)
);

CREATE INDEX IF NOT EXISTS idx_seedbox_gb_orders_user ON seedbox_gb_orders(user_id);

ALTER TABLE seedbox_gb_orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Members read own GB orders"
  ON seedbox_gb_orders FOR SELECT
  USING (auth.uid() = user_id);
CREATE POLICY "Service role manages GB orders"
  ON seedbox_gb_orders FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role');

CREATE TRIGGER trigger_seedbox_gb_orders_updated_at
  BEFORE UPDATE ON seedbox_gb_orders
  FOR EACH ROW EXECUTE FUNCTION update_seedbox_rental_updated_at();

-- ---------------------------------------------------------------------------
-- Balances + ledger
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS seedbox_gb_balances (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  gb_purchased NUMERIC(16, 9) NOT NULL DEFAULT 0,
  gb_used NUMERIC(16, 9) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE seedbox_gb_balances ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Members read own GB balance"
  ON seedbox_gb_balances FOR SELECT
  USING (auth.uid() = user_id);
CREATE POLICY "Service role manages GB balances"
  ON seedbox_gb_balances FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role');

CREATE TABLE IF NOT EXISTS seedbox_gb_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  delta_gb NUMERIC(16, 9) NOT NULL,
  -- 'order:<id>' or 'torrent:<id>': one row per order and per torrent, ever.
  ref TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seedbox_gb_ledger_kind_check CHECK (kind IN ('purchase', 'usage', 'adjustment'))
);

CREATE INDEX IF NOT EXISTS idx_seedbox_gb_ledger_user ON seedbox_gb_ledger(user_id, created_at DESC);

ALTER TABLE seedbox_gb_ledger ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Members read own GB ledger"
  ON seedbox_gb_ledger FOR SELECT
  USING (auth.uid() = user_id);
CREATE POLICY "Service role manages GB ledger"
  ON seedbox_gb_ledger FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role');

-- ---------------------------------------------------------------------------
-- Renter torrents (per-member isolation on a host with one download directory)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS seedbox_rental_torrents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  host_id UUID NOT NULL REFERENCES seedbox_rental_hosts(id),
  infohash TEXT NOT NULL,
  -- The name torlink reports (the entry on disk). Only this is ever used as a path.
  name TEXT,
  -- The magnet's dn, for display only.
  label TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  size_bytes BIGINT,
  charged_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seedbox_rental_torrents_status_check
    CHECK (status IN ('active', 'paused', 'complete', 'conflict', 'removed')),
  CONSTRAINT seedbox_rental_torrents_infohash_check CHECK (infohash ~ '^[0-9a-f]{40}$'),
  UNIQUE (user_id, host_id, infohash)
);

CREATE INDEX IF NOT EXISTS idx_seedbox_rental_torrents_host ON seedbox_rental_torrents(host_id, status);
CREATE INDEX IF NOT EXISTS idx_seedbox_rental_torrents_infohash ON seedbox_rental_torrents(host_id, infohash);

ALTER TABLE seedbox_rental_torrents ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Members read own rental torrents"
  ON seedbox_rental_torrents FOR SELECT
  USING (auth.uid() = user_id);
CREATE POLICY "Service role manages rental torrents"
  ON seedbox_rental_torrents FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role');

CREATE TRIGGER trigger_seedbox_rental_torrents_updated_at
  BEFORE UPDATE ON seedbox_rental_torrents
  FOR EACH ROW EXECUTE FUNCTION update_seedbox_rental_updated_at();

-- ---------------------------------------------------------------------------
-- Credit a paid order once. Returns 'credited' | 'already_paid' | 'not_found'.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.seedbox_gb_credit_order(p_payment_id TEXT, p_event TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.seedbox_gb_orders%ROWTYPE;
  v_inserted INT;
BEGIN
  SELECT * INTO v_order FROM public.seedbox_gb_orders
    WHERE coinpayportal_payment_id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF v_order.status = 'paid' THEN
    RETURN 'already_paid';
  END IF;

  UPDATE public.seedbox_gb_orders
    SET status = 'paid', paid_at = NOW(), webhook_event_type = p_event
    WHERE id = v_order.id;

  INSERT INTO public.seedbox_gb_ledger (user_id, kind, delta_gb, ref)
    VALUES (v_order.user_id, 'purchase', v_order.gb, 'order:' || v_order.id::TEXT)
    ON CONFLICT (ref) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  IF v_inserted > 0 THEN
    INSERT INTO public.seedbox_gb_balances (user_id, gb_purchased, gb_used)
      VALUES (v_order.user_id, v_order.gb, 0)
      ON CONFLICT (user_id) DO UPDATE
        SET gb_purchased = public.seedbox_gb_balances.gb_purchased + EXCLUDED.gb_purchased,
            updated_at = NOW();
  END IF;
  RETURN 'credited';
END;
$$;

-- ---------------------------------------------------------------------------
-- Charge a finished torrent once. Returns { charged, remaining_gb }.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.seedbox_gb_charge_torrent(p_torrent_id UUID, p_size_bytes BIGINT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID;
  v_gb NUMERIC(16, 9);
  v_inserted INT;
  v_remaining NUMERIC(16, 9);
BEGIN
  UPDATE public.seedbox_rental_torrents
    SET charged_at = NOW(), size_bytes = GREATEST(p_size_bytes, 0)
    WHERE id = p_torrent_id AND charged_at IS NULL
    RETURNING user_id INTO v_user;

  IF v_user IS NULL THEN
    SELECT b.gb_purchased - b.gb_used INTO v_remaining
      FROM public.seedbox_gb_balances b
      JOIN public.seedbox_rental_torrents t ON t.user_id = b.user_id
      WHERE t.id = p_torrent_id;
    RETURN jsonb_build_object('charged', FALSE, 'remaining_gb', COALESCE(v_remaining, 0));
  END IF;

  v_gb := GREATEST(p_size_bytes, 0)::NUMERIC / 1000000000;

  INSERT INTO public.seedbox_gb_ledger (user_id, kind, delta_gb, ref)
    VALUES (v_user, 'usage', -v_gb, 'torrent:' || p_torrent_id::TEXT)
    ON CONFLICT (ref) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  IF v_inserted > 0 THEN
    INSERT INTO public.seedbox_gb_balances (user_id, gb_purchased, gb_used)
      VALUES (v_user, 0, v_gb)
      ON CONFLICT (user_id) DO UPDATE
        SET gb_used = public.seedbox_gb_balances.gb_used + EXCLUDED.gb_used,
            updated_at = NOW();
  END IF;

  SELECT gb_purchased - gb_used INTO v_remaining
    FROM public.seedbox_gb_balances WHERE user_id = v_user;
  RETURN jsonb_build_object('charged', TRUE, 'remaining_gb', COALESCE(v_remaining, 0));
END;
$$;

REVOKE ALL ON FUNCTION public.seedbox_gb_credit_order(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.seedbox_gb_charge_torrent(UUID, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.seedbox_gb_credit_order(TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.seedbox_gb_charge_torrent(UUID, BIGINT) TO service_role;
