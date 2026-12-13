import type { Knex } from 'knex';

/**
 * Phase 6 — a worker withdraws what is in their account to MTN / Airtel.
 *
 * Money rule: the account is debited FIRST (the amount and the fee, two ledger
 * rows tied to one withdrawal), then the payout provider is asked to send it.
 * If the provider says it did not go, one reversal row puts it all back; if it
 * says it went, nothing more moves. Until the provider has answered, the
 * withdrawal is `processing` and the money stays debited — never refunded on a
 * guess, since the transfer might still arrive.
 *
 *  - withdrawal_configs   the owner's rules: on/off, the fee the worker pays,
 *                         the smallest withdrawal, and how much a worker may
 *                         send to ANOTHER person's number in a day (their own
 *                         number has no daily limit).
 *  - wallet_withdrawals   one row per attempt: where it went, what it cost,
 *                         what state it is in. `reference` is what the
 *                         provider sees (and its idempotency key), `request_id`
 *                         is the app's own id so a double tap or a retry over a
 *                         bad connection is one withdrawal, not two.
 *  - wallet_ledger.withdrawal_id  ties each ledger row to its withdrawal; the
 *                         unique index means a withdrawal can be debited once
 *                         and reversed once, whatever happens.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE withdrawal_configs (
      org_id                  UUID PRIMARY KEY REFERENCES organizations(id),
      enabled                 BOOLEAN NOT NULL DEFAULT true,
      fee_ugx                 INT NOT NULL DEFAULT 1000 CHECK (fee_ugx >= 0),
      min_ugx                 INT NOT NULL DEFAULT 1 CHECK (min_ugx >= 1),
      other_daily_limit_ugx   INT NOT NULL DEFAULT 300000 CHECK (other_daily_limit_ugx >= 0),
      updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  await knex.raw(`
    CREATE TABLE wallet_withdrawals (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id          UUID NOT NULL REFERENCES organizations(id),
      staff_id        UUID NOT NULL REFERENCES staff_users(id),
      amount_ugx      BIGINT NOT NULL CHECK (amount_ugx > 0),
      fee_ugx         BIGINT NOT NULL DEFAULT 0 CHECK (fee_ugx >= 0),
      phone           TEXT NOT NULL,
      network         TEXT NOT NULL CHECK (network IN ('mtn', 'airtel')),
      recipient_name  TEXT,
      to_self         BOOLEAN NOT NULL,
      status          TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'succeeded', 'failed')),
      provider        TEXT NOT NULL,
      provider_ref    TEXT,
      reference       TEXT NOT NULL UNIQUE,
      request_id      TEXT NOT NULL,
      failure_reason  TEXT,
      attempts        INT NOT NULL DEFAULT 0,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      finished_at     TIMESTAMPTZ
    )
  `);
  await knex.raw(`CREATE UNIQUE INDEX wallet_withdrawals_request ON wallet_withdrawals (staff_id, request_id)`);
  await knex.raw(`CREATE INDEX ON wallet_withdrawals (staff_id, created_at DESC)`);
  await knex.raw(`CREATE INDEX wallet_withdrawals_open ON wallet_withdrawals (created_at) WHERE status = 'processing'`);

  await knex.raw(`ALTER TABLE wallet_ledger ADD COLUMN withdrawal_id UUID REFERENCES wallet_withdrawals(id)`);
  await knex.raw(`
    CREATE UNIQUE INDEX wallet_one_entry_per_withdrawal
      ON wallet_ledger (withdrawal_id, kind)
      WHERE withdrawal_id IS NOT NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP INDEX IF EXISTS wallet_one_entry_per_withdrawal`);
  await knex.raw(`ALTER TABLE wallet_ledger DROP COLUMN IF EXISTS withdrawal_id`);
  await knex.raw(`DROP TABLE IF EXISTS wallet_withdrawals`);
  await knex.raw(`DROP TABLE IF EXISTS withdrawal_configs`);
}
