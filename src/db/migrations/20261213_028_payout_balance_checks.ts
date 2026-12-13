import type { Knex } from 'knex';

/**
 * Payout-balance checks — a daily look at whether the money in Flutterwave
 * covers what the workers are owed (modules/wallet/payoutBalance).
 *
 * One row per check: what Flutterwave said it holds, what the workers' accounts
 * add up to, what is still on its way out, and the verdict. Kept so the screen
 * can show when it last looked, and so an alert is sent once for a problem
 * instead of on every check (the `alerted` rows say what was already told).
 *
 * balance_ugx is NULL when Flutterwave could not be read: that is its own
 * verdict ('unknown'), not a zero.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE payout_balance_checks (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      -- clock_timestamp(), not now(): two checks in one transaction (a test, or
      -- a retry) still come out in the order they were made.
      checked_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      source        TEXT NOT NULL CHECK (source IN ('daily', 'manual')),
      status        TEXT NOT NULL CHECK (status IN ('ok', 'low', 'short', 'unknown')),
      balance_ugx   BIGINT,
      owed_ugx      BIGINT NOT NULL,
      in_flight_ugx BIGINT NOT NULL,
      workers_owed  INT NOT NULL,
      buffer_ugx    BIGINT NOT NULL,
      error         TEXT,
      alerted       BOOLEAN NOT NULL DEFAULT false
    )
  `);
  await knex.raw(`CREATE INDEX ON payout_balance_checks (checked_at DESC)`);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP TABLE IF EXISTS payout_balance_checks`);
}
