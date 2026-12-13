import argon2 from 'argon2';
import crypto from 'crypto';
import { getPool } from '@/db';
import { getEnv } from '@/config';
import { logger } from '@/app';
import { createAppError } from '@/middleware/errorHandler';
import { sendSms, displayUgPhone, maskPhone } from '@/utils/sms';
import { debitWithdrawal, reverseWithdrawal } from '@/modules/wallet';
import * as flw from '@/modules/payments/flutterwave';
import { notify } from '@/modules/notify';

/**
 * A worker withdraws what is in their account to an MTN / Airtel number.
 *
 * The one rule that matters: money is never guessed.
 *   1. The account is debited first, in one transaction, together with the
 *      withdrawal row (debitWithdrawal) — the worker can't spend it twice.
 *   2. Then the payout provider is asked to send it.
 *   3. Only an answer settles it: "sent" keeps the debit; "not sent" puts it
 *      all back (reverseWithdrawal). No answer — a timeout, a 5xx — leaves it
 *      `processing`, debited, until a later check gets one. The sweeper, the
 *      provider's webhook and the idempotency key (same reference on every
 *      retry) are what make a repeat safe.
 *
 * This module owns wallet_withdrawals and withdrawal_configs; the ledger
 * itself is only ever written by modules/wallet.
 */

// ─── The provider: whoever actually sends the money ─────────────────────────

export type PayoutState = 'succeeded' | 'failed' | 'pending';

export interface PayoutResult {
  state: PayoutState;
  providerRef: string | null;
  /** For our records and the owner — never shown to the worker as is. */
  failureReason: string | null;
}

export interface PayoutRequest {
  /** Unique, and the idempotency key's source: the same on every retry. */
  reference: string;
  amountUgx: number;
  /** +256… */
  phone: string;
  network: 'mtn' | 'airtel';
  recipientName: string;
  orgId: string;
}

export interface PayoutProvider {
  name: 'fake' | 'flutterwave';
  /**
   * Returns an answer when the provider gave one — including "no, not sent".
   * THROWS when the outcome is unknown (timeout, 5xx): the money may or may
   * not have gone, so the caller must not refund.
   */
  send(req: PayoutRequest): Promise<PayoutResult>;
  /** The provider's current word on a payout it already has. Throws if it can't tell. */
  check(providerRef: string, orgId: string): Promise<PayoutResult>;
}

/**
 * A stand-in for local development and the test suites: moves no money. The
 * last four digits steer it — 0000 is declined, 1111 stays pending until
 * checked, 2222 is unreachable (outcome unknown); anything else is sent.
 */
export const fakeProvider: PayoutProvider = {
  name: 'fake',
  async send(req) {
    const ref = `fake-${req.reference}`;
    if (req.phone.endsWith('0000')) return { state: 'failed', providerRef: ref, failureReason: 'Declined by the test provider' };
    if (req.phone.endsWith('1111')) return { state: 'pending', providerRef: ref, failureReason: null };
    if (req.phone.endsWith('2222')) throw new Error('fake provider unreachable');
    return { state: 'succeeded', providerRef: ref, failureReason: null };
  },
  async check(providerRef) {
    return { state: 'succeeded', providerRef, failureReason: null };
  },
};

/**
 * HTTP answers that mean Flutterwave looked at the request and did NOT start a
 * transfer. Anything else (a timeout, a 5xx, 409 "already exists", 429) leaves
 * us not knowing, and not knowing never refunds.
 */
const NOT_SENT_STATUS = new Set([400, 401, 403, 404, 422]);

function definitelyNotSent(err: unknown): err is flw.FlutterwaveError {
  if (!(err instanceof flw.FlutterwaveError)) return false;
  // The token request comes before the transfer: nothing was sent.
  if (/token request failed/i.test(err.message)) return true;
  // A 200 whose body says "failed".
  if (err.httpStatus >= 200 && err.httpStatus < 300) return true;
  return NOT_SENT_STATUS.has(err.httpStatus);
}

export const flutterwaveProvider: PayoutProvider = {
  name: 'flutterwave',
  async send(req) {
    try {
      const r = await flw.startTransfer({
        reference: req.reference,
        // Letters and digits only, 12+ characters: the reference without its hyphens.
        idempotencyKey: req.reference.replace(/-/g, ''),
        amountUgx: req.amountUgx,
        phone: req.phone,
        network: req.network,
        recipientName: req.recipientName,
        orgId: req.orgId,
      });
      return { state: r.state, providerRef: r.transferId, failureReason: r.failureReason };
    } catch (err: any) {
      if (definitelyNotSent(err)) {
        logger.error({ err: err.message, reference: req.reference }, '[WITHDRAW] Flutterwave refused the payout');
        return { state: 'failed', providerRef: null, failureReason: String(err.message).slice(0, 300) };
      }
      throw err;
    }
  },
  async check(providerRef, orgId) {
    const r = await flw.getTransfer(providerRef, orgId);
    return { state: r.state, providerRef: r.transferId || providerRef, failureReason: r.failureReason };
  },
};

let override: PayoutProvider | null | undefined;
/** For the test suites: replace the provider (null = off). `undefined` goes back to the environment. */
export function setPayoutProvider(p: PayoutProvider | null | undefined): void { override = p; }

function providerByName(name: string): PayoutProvider | null {
  if (override !== undefined) return override && (override.name === name || name === 'any') ? override : null;
  if (name === 'fake') return getEnv().WITHDRAW_PROVIDER === 'fake' ? fakeProvider : null;
  if (name === 'flutterwave') return getEnv().WITHDRAW_PROVIDER === 'flutterwave' && flw.flutterwaveEnabled() ? flutterwaveProvider : null;
  return null;
}

/** The provider new withdrawals go through, or null when withdrawals are off. */
export function payoutProvider(): PayoutProvider | null {
  if (override !== undefined) return override;
  const which = getEnv().WITHDRAW_PROVIDER;
  if (which === 'fake') return fakeProvider;
  if (which === 'flutterwave' && flw.flutterwaveEnabled()) return flutterwaveProvider;
  return null;
}

// ─── The owner's rules ──────────────────────────────────────────────────────

export interface WithdrawalConfig {
  enabled: boolean;
  fee_ugx: number;
  min_ugx: number;
  /** What one worker may send to OTHER people's numbers in a day. Own number: no limit. */
  other_daily_limit_ugx: number;
  /**
   * The most cash of the business's a worker can be holding and still
   * withdraw. Over it, withdrawals are closed until the cash is handed in or
   * covered from their account. Exactly the limit is still fine.
   */
  cash_hold_limit_ugx: number;
}

// No minimum out of the box (UGX 1 is the lowest the owner can set it to).
export const DEFAULT_CONFIG: WithdrawalConfig = {
  enabled: true, fee_ugx: 1000, min_ugx: 1, other_daily_limit_ugx: 300000, cash_hold_limit_ugx: 100000,
};

export async function getWithdrawalConfig(db: any, orgId: string): Promise<WithdrawalConfig> {
  const r = await db.query(
    `SELECT enabled, fee_ugx, min_ugx, other_daily_limit_ugx, cash_hold_limit_ugx FROM withdrawal_configs WHERE org_id = $1`,
    [orgId]
  );
  const row = r.rows[0];
  if (!row) return { ...DEFAULT_CONFIG };
  return {
    enabled: !!row.enabled,
    fee_ugx: Number(row.fee_ugx),
    min_ugx: Number(row.min_ugx),
    other_daily_limit_ugx: Number(row.other_daily_limit_ugx),
    cash_hold_limit_ugx: Number(row.cash_hold_limit_ugx),
  };
}

// ─── Rows ───────────────────────────────────────────────────────────────────

export interface WithdrawalRow {
  id: string;
  org_id: string;
  staff_id: string;
  staff_name: string | null;
  amount_ugx: number;
  fee_ugx: number;
  phone: string;
  network: 'mtn' | 'airtel';
  recipient_name: string | null;
  to_self: boolean;
  status: 'processing' | 'succeeded' | 'failed';
  provider: string;
  provider_ref: string | null;
  reference: string;
  request_id: string;
  failure_reason: string | null;
  attempts: number;
  created_at: string;
  finished_at: string | null;
}

const COLUMNS = `w.id, w.org_id, w.staff_id, su.full_name AS staff_name, w.amount_ugx, w.fee_ugx, w.phone, w.network,
  w.recipient_name, w.to_self, w.status, w.provider, w.provider_ref, w.reference, w.request_id, w.failure_reason,
  w.attempts, w.created_at, w.finished_at`;

function toRow(r: any): WithdrawalRow {
  return { ...r, amount_ugx: Number(r.amount_ugx), fee_ugx: Number(r.fee_ugx), attempts: Number(r.attempts) };
}

async function loadRow(db: any, id: string): Promise<WithdrawalRow | null> {
  const r = await db.query(
    `SELECT ${COLUMNS} FROM wallet_withdrawals w JOIN staff_users su ON su.id = w.staff_id WHERE w.id = $1`, [id]
  );
  return r.rows[0] ? toRow(r.rows[0]) : null;
}

export async function findByRequestId(db: any, staffId: string, requestId: string): Promise<WithdrawalRow | null> {
  const r = await db.query(
    `SELECT ${COLUMNS} FROM wallet_withdrawals w JOIN staff_users su ON su.id = w.staff_id
      WHERE w.staff_id = $1 AND w.request_id = $2`,
    [staffId, requestId]
  );
  return r.rows[0] ? toRow(r.rows[0]) : null;
}

/** What the app is shown: never the provider's reference or its error text. */
export function withdrawalView(w: WithdrawalRow) {
  return {
    id: w.id,
    status: w.status,
    amount_ugx: w.amount_ugx,
    fee_ugx: w.fee_ugx,
    phone: w.phone,
    phone_display: displayUgPhone(w.phone),
    network: w.network,
    recipient_name: w.recipient_name,
    to_self: w.to_self,
    created_at: w.created_at,
    finished_at: w.finished_at,
  };
}

/**
 * Sent to other people's numbers today (Uganda's day), not counting ones that
 * failed. `exceptId` leaves out the withdrawal being created, which is
 * already in the table by the time its own limit is checked.
 */
export async function sentToOthersToday(db: any, staffId: string, exceptId?: string): Promise<number> {
  const r = await db.query(
    `SELECT COALESCE(SUM(amount_ugx), 0) AS used
       FROM wallet_withdrawals
      WHERE staff_id = $1 AND NOT to_self AND status <> 'failed'
        AND ($2::uuid IS NULL OR id <> $2::uuid)
        AND created_at >= (date_trunc('day', now() AT TIME ZONE 'Africa/Kampala') AT TIME ZONE 'Africa/Kampala')`,
    [staffId, exceptId ?? null]
  );
  return Number(r.rows[0].used);
}

/** Money still on its way (debited, not yet confirmed), for the app to say so. */
export async function inFlightTotal(db: any, staffId: string): Promise<number> {
  const r = await db.query(
    `SELECT COALESCE(SUM(amount_ugx + fee_ugx), 0) AS total FROM wallet_withdrawals WHERE staff_id = $1 AND status = 'processing'`,
    [staffId]
  );
  return Number(r.rows[0].total);
}

// ─── Creating one ───────────────────────────────────────────────────────────

export interface CreateWithdrawal {
  staffId: string;
  orgId: string;
  amountUgx: number;
  feeUgx: number;
  /** +256… */
  phone: string;
  network: 'mtn' | 'airtel';
  recipientName: string | null;
  toSelf: boolean;
  /** The app's id for this attempt: a retry of it is the same withdrawal. */
  requestId: string;
  provider: PayoutProvider;
  /** Checked inside the transaction, after the worker's withdrawals are serialised. */
  otherDailyLimitUgx: number;
  /** Same: the owner's limit on cash a worker may hold and still withdraw. */
  cashHoldLimitUgx: number;
}

/**
 * Debits the account and records the withdrawal. Does NOT send it: the
 * transaction commits first, so the money is already taken when the provider
 * hears about it. `created` is false when this request id was already seen
 * (the existing withdrawal comes back, nothing is debited again).
 */
export async function createWithdrawal(input: CreateWithdrawal): Promise<{ withdrawal: WithdrawalRow; created: boolean }> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    // One withdrawal at a time per worker, so the daily limit can't be beaten
    // by two requests landing together.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`withdraw:${input.staffId}`]);

    const reference = `wd-${crypto.randomBytes(16).toString('hex')}`;
    const ins = await client.query(
      `INSERT INTO wallet_withdrawals
         (org_id, staff_id, amount_ugx, fee_ugx, phone, network, recipient_name, to_self, provider, reference, request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (staff_id, request_id) DO NOTHING
       RETURNING id`,
      [input.orgId, input.staffId, input.amountUgx, input.feeUgx, input.phone, input.network, input.recipientName,
       input.toSelf, input.provider.name, reference, input.requestId]
    );
    if (ins.rows.length === 0) {
      await client.query('ROLLBACK');
      const existing = await findByRequestId(getPool(), input.staffId, input.requestId);
      if (existing) return { withdrawal: existing, created: false };
      throw createAppError(409, 'WITHDRAWAL_CONFLICT', 'Could not record this withdrawal. Try again.');
    }
    const id: string = ins.rows[0].id;

    if (!input.toSelf) {
      const used = await sentToOthersToday(client, input.staffId, id);
      if (used + input.amountUgx > input.otherDailyLimitUgx) {
        const remaining = Math.max(0, input.otherDailyLimitUgx - used);
        throw createAppError(422, 'DAILY_LIMIT', remaining > 0
          ? `You can send up to UGX ${remaining.toLocaleString()} more to other numbers today`
          : 'You have reached today\'s limit for sending to other numbers', { remaining_ugx: remaining });
      }
    }

    await debitWithdrawal(client, {
      staffId: input.staffId, orgId: input.orgId, withdrawalId: id,
      amountUgx: input.amountUgx, feeUgx: input.feeUgx, cashHoldLimitUgx: input.cashHoldLimitUgx,
      reason: `Withdrawal to ${displayUgPhone(input.phone)}`,
    });
    await client.query(
      `INSERT INTO audit_logs (org_id, actor_type, actor_id, action, entity, entity_id, "after")
       VALUES ($1, 'staff', $2, 'wallet.withdrawal_requested', 'wallet_withdrawals', $3, $4)`,
      [input.orgId, input.staffId, id, JSON.stringify({
        amount_ugx: input.amountUgx, fee_ugx: input.feeUgx, to: maskPhone(input.phone), to_self: input.toSelf,
      })]
    );
    await client.query('COMMIT');
    return { withdrawal: (await loadRow(getPool(), id))!, created: true };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ─── Sending, settling, checking ────────────────────────────────────────────

/**
 * Applies a provider's answer, once. Locks the row so a webhook, the sweeper
 * and the request that started it can't each act on it: only the first one to
 * see it `processing` changes anything.
 */
export async function settle(id: string, result: PayoutResult): Promise<WithdrawalRow | null> {
  const client = await getPool().connect();
  let finished: WithdrawalRow | null = null;
  try {
    await client.query('BEGIN');
    const locked = await client.query(`SELECT id, status FROM wallet_withdrawals WHERE id = $1 FOR UPDATE`, [id]);
    if (!locked.rows[0] || locked.rows[0].status !== 'processing') {
      await client.query('ROLLBACK');
      return loadRow(getPool(), id);
    }
    const row = (await loadRow(client, id))!;

    if (result.state === 'succeeded') {
      await client.query(
        `UPDATE wallet_withdrawals SET status = 'succeeded', provider_ref = COALESCE($2, provider_ref), finished_at = now() WHERE id = $1`,
        [id, result.providerRef]
      );
    } else if (result.state === 'failed') {
      await reverseWithdrawal(client, {
        staffId: row.staff_id, orgId: row.org_id, withdrawalId: id,
        amountUgx: row.amount_ugx, feeUgx: row.fee_ugx, reason: 'Withdrawal did not go through',
      });
      await client.query(
        `UPDATE wallet_withdrawals SET status = 'failed', provider_ref = COALESCE($2, provider_ref), failure_reason = $3, finished_at = now() WHERE id = $1`,
        [id, result.providerRef, result.failureReason]
      );
      await client.query(
        `INSERT INTO audit_logs (org_id, actor_type, actor_id, action, entity, entity_id, "after")
         VALUES ($1, 'staff', $2, 'wallet.withdrawal_failed', 'wallet_withdrawals', $3, $4)`,
        [row.org_id, row.staff_id, id, JSON.stringify({ amount_ugx: row.amount_ugx, fee_ugx: row.fee_ugx, reason: result.failureReason })]
      );
    } else {
      // Still going: remember its id so a later check can ask about it.
      await client.query(
        `UPDATE wallet_withdrawals SET provider_ref = COALESCE($2, provider_ref) WHERE id = $1`, [id, result.providerRef]
      );
    }
    await client.query('COMMIT');
    const after = await loadRow(getPool(), id);
    if (after && after.status !== 'processing') finished = after;
    return after;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    if (finished) tellWorker(finished);
  }
}

function tellWorker(w: WithdrawalRow): void {
  const payload = { withdrawal_id: w.id, amount_ugx: w.amount_ugx, phone_display: displayUgPhone(w.phone) };
  notify('staff', w.staff_id, w.status === 'succeeded' ? 'withdrawal_done' : 'withdrawal_failed', payload)
    .catch((err: any) => logger.warn({ err: String(err?.message) }, '[WITHDRAW] could not notify the worker'));
}

/** Asks the provider to send it (or, on a repeat, hands the same reference back) and settles the answer. */
export async function sendWithdrawal(id: string): Promise<WithdrawalRow | null> {
  const pool = getPool();
  const row = await loadRow(pool, id);
  if (!row || row.status !== 'processing') return row;
  const provider = providerByName(row.provider);
  if (!provider) {
    logger.warn({ withdrawalId: id, provider: row.provider }, '[WITHDRAW] its provider is no longer switched on; leaving it as it is');
    return row;
  }
  await pool.query(`UPDATE wallet_withdrawals SET attempts = attempts + 1 WHERE id = $1`, [id]);
  let result: PayoutResult;
  try {
    result = await provider.send({
      reference: row.reference, amountUgx: row.amount_ugx, phone: row.phone, network: row.network,
      recipientName: row.recipient_name || row.staff_name || 'Worker', orgId: row.org_id,
    });
  } catch (err: any) {
    // Unknown: it may have gone. Stay debited and let the sweeper ask again.
    logger.error({ err: String(err?.message), withdrawalId: id }, '[WITHDRAW] outcome unknown, will check again');
    return row;
  }
  return settle(id, result);
}

/** Asks the provider how a payout it already has is doing; sends it afresh if it never took it. */
export async function checkWithdrawal(id: string): Promise<WithdrawalRow | null> {
  const row = await loadRow(getPool(), id);
  if (!row || row.status !== 'processing') return row;
  if (!row.provider_ref) return sendWithdrawal(id);
  const provider = providerByName(row.provider);
  if (!provider) return row;
  try {
    return await settle(id, await provider.check(row.provider_ref, row.org_id));
  } catch (err: any) {
    logger.warn({ err: String(err?.message), withdrawalId: id }, '[WITHDRAW] could not check yet');
    return row;
  }
}

/** The provider's webhook named a transfer: look it up and check it. */
export async function checkByProviderRef(providerRef: string, reference?: string): Promise<boolean> {
  const r = await getPool().query(
    `SELECT id FROM wallet_withdrawals WHERE provider_ref = $1 OR ($2::text <> '' AND reference = $2) LIMIT 1`,
    [providerRef, reference || '']
  );
  if (!r.rows[0]) return false;
  await checkWithdrawal(r.rows[0].id);
  return true;
}

/** Every 30 seconds or so: withdrawals still `processing` get asked about again. */
export async function resolveOpenWithdrawals(): Promise<void> {
  const open = await getPool().query(
    `SELECT id, created_at FROM wallet_withdrawals
      WHERE status = 'processing' AND created_at < now() - interval '20 seconds'
      ORDER BY created_at LIMIT 25`
  );
  for (const row of open.rows) {
    try {
      await checkWithdrawal(row.id);
    } catch (err: any) {
      logger.error({ err: String(err?.message), withdrawalId: row.id }, '[WITHDRAW] sweep failed for one');
    }
    if (Date.now() - new Date(row.created_at).getTime() > 6 * 3600_000) {
      logger.error({ withdrawalId: row.id }, '[WITHDRAW] still unresolved after 6 hours: needs a person to look at it');
    }
  }
}

// ─── The confirmation code for another person's number ──────────────────────

const CODE_LIMIT = 3;
const CODE_WINDOW = 60 * 60 * 1000;
const codeRates = new Map<string, { count: number; windowStart: number }>();

/** A code is good for one number and one amount: change either and it no longer fits. */
function codePurpose(destPhone: string, amountUgx: number): string {
  return `withdraw:${crypto.createHash('sha256').update(`${destPhone}|${amountUgx}`).digest('hex').slice(0, 12)}`;
}

/**
 * Texts the worker's OWN phone a code to confirm sending to someone else's
 * number. In test mode the code comes back in the response (no SMS, no
 * limit), as it does for signing in.
 */
export async function issueWithdrawCode(opts: { ownPhone: string; destPhone: string; amountUgx: number }) {
  const env = getEnv();
  const testWay = env.TEST_MODE;
  const now = Date.now();
  const rate = codeRates.get(opts.ownPhone);
  if (!rate || now - rate.windowStart > CODE_WINDOW) codeRates.set(opts.ownPhone, { count: 1, windowStart: now });
  else if (rate.count >= (testWay ? 1000 : CODE_LIMIT)) throw createAppError(429, 'CODE_RATE_LIMITED', 'Too many codes asked for. Try again later.');
  else rate.count++;

  const code = crypto.randomInt(0, 10000).toString().padStart(4, '0');
  await getPool().query(
    `INSERT INTO otp_codes (phone, code_hash, purpose, expires_at) VALUES ($1, $2, $3, $4)`,
    [opts.ownPhone, await argon2.hash(code), codePurpose(opts.destPhone, opts.amountUgx), new Date(now + 10 * 60 * 1000)]
  );

  const skipSms = testWay && env.TEST_MODE_SCOPE === 'staff';
  const sms = skipSms ? { sent: false, skipped: true } : await sendSms(
    opts.ownPhone,
    `${code} is your era92 Carwash code to send UGX ${opts.amountUgx.toLocaleString()} to ${displayUgPhone(opts.destPhone)}. It expires in 10 minutes. Do not share it. If this was not you, ignore this message.`
  );
  return { sent: !!sms.sent, skipped: !!(sms as any).skipped, ...(testWay ? { otp_code: code } : {}) };
}

/** Checks and uses a code. Throws the error the app shows when it is wrong. */
export async function consumeWithdrawCode(opts: { ownPhone: string; destPhone: string; amountUgx: number; code: string }): Promise<void> {
  const pool = getPool();
  const found = await pool.query(
    `SELECT id, code_hash, expires_at FROM otp_codes
      WHERE phone = $1 AND purpose = $2 AND consumed_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
    [opts.ownPhone, codePurpose(opts.destPhone, opts.amountUgx)]
  );
  const otp = found.rows[0];
  if (!otp) throw createAppError(400, 'CODE_NOT_FOUND', 'Ask for a new code.');
  if (new Date(otp.expires_at) < new Date()) throw createAppError(400, 'CODE_EXPIRED', 'That code has expired. Ask for a new one.');
  const bumped = await pool.query(`UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1 AND attempts < 5 RETURNING id`, [otp.id]);
  if (bumped.rows.length === 0) throw createAppError(429, 'CODE_TOO_MANY_ATTEMPTS', 'Too many tries. Ask for a new code.');
  if (!(await argon2.verify(otp.code_hash, opts.code))) throw createAppError(400, 'CODE_INVALID', 'That code is not right.');
  const used = await pool.query(`UPDATE otp_codes SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id`, [otp.id]);
  if (used.rows.length === 0) throw createAppError(400, 'CODE_NOT_FOUND', 'That code was already used. Ask for a new one.');
}
