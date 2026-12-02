-- Seedbox GB rental: $0.35 per GB was far too expensive (Anthony, 2026-12-02).
-- New rate is double c0mpute's storage rate ($0.004 per GB a month): $0.008 per GB.
-- Orders already placed keep the rate they were sold at (seedbox_gb_orders.price_usd_per_gb).

ALTER TABLE seedbox_rental_hosts ALTER COLUMN price_usd_per_gb SET DEFAULT 0.008;

UPDATE seedbox_rental_hosts SET price_usd_per_gb = 0.008 WHERE price_usd_per_gb = 0.35;
