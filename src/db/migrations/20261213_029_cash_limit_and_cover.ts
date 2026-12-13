import type { Knex } from 'knex';

/**
 * Two rules about a worker who is holding the business's cash.
 *
 * 1. A limit on how much cash a worker can hold and still withdraw
 *    (withdrawal_configs.cash_hold_limit_ugx, UGX 100,000 to begin with, the
 *    owner can change it). Above it, withdrawals are closed until the cash is
 *    handed in or covered.
 *
 * 2. "Cover cash from my account": a worker pays down the cash they hold with
 *    commission already in their account. Nothing moves in or out of the
 *    business — the worker simply keeps that part of the notes as the
 *    commission they were owed — so it is ONE ledger row, kind 'cash_cover':
 *      amount_ugx     0  (the balance, account minus cash owed, does not move)
 *      cash_cover_ugx X  (cash owed goes down by X, and so does the account)
 *    It is not a 'cash_handover': that kind means a manager received notes and
 *    feeds the handover lists. One row can't be half applied, and request_id
 *    makes a double tap or a retry one cover.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE withdrawal_configs
      ADD COLUMN cash_hold_limit_ugx INT NOT NULL DEFAULT 100000 CHECK (cash_hold_limit_ugx >= 0)
  `);

  await knex.raw(`ALTER TABLE wallet_ledger DROP CONSTRAINT wallet_ledger_kind_check`);
  await knex.raw(`
    ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_kind_check CHECK (kind IN (
      'commission', 'cash_collected', 'cash_handover', 'reversal', 'correction',
      'withdrawal', 'withdrawal_fee', 'withdrawal_reversal', 'adjust', 'cash_cover'))
  `);
  await knex.raw(`ALTER TABLE wallet_ledger ADD COLUMN cash_cover_ugx BIGINT NOT NULL DEFAULT 0 CHECK (cash_cover_ugx >= 0)`);
  await knex.raw(`ALTER TABLE wallet_ledger ADD COLUMN request_id TEXT`);
  // A cover row moves nothing in the balance and says how much cash it covered;
  // no other kind may carry a cover amount.
  await knex.raw(`
    ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_cover_shape CHECK (
      (kind = 'cash_cover' AND amount_ugx = 0 AND cash_cover_ugx > 0)
      OR (kind <> 'cash_cover' AND cash_cover_ugx = 0))
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX wallet_one_cover_per_request
      ON wallet_ledger (staff_id, request_id)
      WHERE kind = 'cash_cover' AND request_id IS NOT NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP INDEX IF EXISTS wallet_one_cover_per_request`);
  await knex.raw(`ALTER TABLE wallet_ledger DROP CONSTRAINT IF EXISTS wallet_cover_shape`);
  await knex.raw(`ALTER TABLE wallet_ledger DROP COLUMN IF EXISTS request_id`);
  await knex.raw(`ALTER TABLE wallet_ledger DROP COLUMN IF EXISTS cash_cover_ugx`);
  // Fails loudly if any 'cash_cover' rows exist: they cannot be undone silently.
  await knex.raw(`ALTER TABLE wallet_ledger DROP CONSTRAINT wallet_ledger_kind_check`);
  await knex.raw(`
    ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_kind_check CHECK (kind IN (
      'commission', 'cash_collected', 'cash_handover', 'reversal', 'correction',
      'withdrawal', 'withdrawal_fee', 'withdrawal_reversal', 'adjust'))
  `);
  await knex.raw(`ALTER TABLE withdrawal_configs DROP COLUMN IF EXISTS cash_hold_limit_ugx`);
}
