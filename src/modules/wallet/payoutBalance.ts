import { getPool } from '@/db';
import { getEnv } from '@/config';
import { logger } from '@/app';
import { sendSms } from '@/utils/sms';
import { availableFor, cashOwedFor } from '@/modules/wallet';
import * as flw from '@/modules/payments/flutterwave';

/**
 * Does the money in Flutterwave cover what the workers are owed?
 *
 * A worker's "account" is a number in our database; a withdrawal is paid out
 * of the platform's one Flutterwave balance. Nothing connected the two, so the
 * first sign of a gap was a worker's withdrawal failing. This looks at both
 * sides and says so first:
 *
 *   owed       what workers could withdraw right now, summed — each worker's
 *              account pot, whatever cash they are holding (availableFor).
 *              Cash is the catch: a cash wash pays the worker's commission into
 *              their account while the notes are in their hand, not in
 *              Flutterwave, so a cash-heavy day can leave the balance short
 *              until a manager receives the cash and it is paid in.
 *   in flight  withdrawals already taken off an account but not yet confirmed
 *              paid; the money has not necessarily left Flutterwave yet.
 *   balance    Flutterwave's available balance for UGX — the figure a payout is
 *              checked against.
 *
 *   short    balance < owed + in flight   everyone withdrawing at once would fail
 *   low      covered, with less than the buffer to spare
 *   ok       covered with room
 *   unknown  the balance could not be read (never treated as zero)
 *
 * Today every organisation shares the one Flutterwave account (see
 * credentialsFor), so the sums are over every organisation. When an
 * organisation gets its own account, this is where the grouping changes.
 */

export type PayoutStatus = 'ok' | 'low' | 'short' | 'unknown';

// ─── Pure rules (the tests lean on these) ───────────────────────────────────

export function classify(opts: { balanceUgx: number | null; neededUgx: number; bufferUgx: number }): PayoutStatus {
  if (opts.balanceUgx === null) return 'unknown';
  if (opts.neededUgx <= 0) return 'ok'; // nobody is owed anything: nothing to cover
  const spare = opts.balanceUgx - opts.neededUgx;
  if (spare < 0) return 'short';
  if (spare < opts.bufferUgx) return 'low';
  return 'ok';
}

const SEVERITY: Record<PayoutStatus, number> = { ok: 0, unknown: 1, low: 1, short: 2 };
const REMIND_AFTER_MS = 24 * 3600_000;

/**
 * Tell the platform admins once per problem, not once per check:
 *  - a problem that has just started (the check before was fine) is told;
 *  - one that gets worse (low → short) is told again;
 *  - one that carries on is repeated at most once a day.
 */
export function shouldAlert(
  status: PayoutStatus,
  previous: PayoutStatus | null,
  lastAlert: { status: PayoutStatus; at: Date } | null,
  now: Date = new Date(),
): boolean {
  if (status === 'ok') return false;
  if (previous === null || previous === 'ok') return true;
  if (!lastAlert) return true;
  if (SEVERITY[status] > SEVERITY[lastAlert.status]) return true;
  return now.getTime() - lastAlert.at.getTime() >= REMIND_AFTER_MS;
}

const n = (v: number) => Math.round(v).toLocaleString('en-US');

export function alertMessage(s: {
  status: PayoutStatus; balance_ugx: number | null; needed_ugx: number; spare_ugx: number | null; error: string | null;
}): string {
  if (s.status === 'short') {
    return `era92 Carwash: the Flutterwave balance (UGX ${n(s.balance_ugx ?? 0)}) is UGX ${n(-(s.spare_ugx ?? 0))} SHORT of what workers are owed (UGX ${n(s.needed_ugx)}). Top it up or some withdrawals will fail.`;
  }
  if (s.status === 'low') {
    return `era92 Carwash: the Flutterwave balance (UGX ${n(s.balance_ugx ?? 0)}) covers what workers are owed (UGX ${n(s.needed_ugx)}) with only UGX ${n(s.spare_ugx ?? 0)} to spare. Consider topping it up.`;
  }
  return `era92 Carwash: could not read the Flutterwave balance (${(s.error || 'no answer').slice(0, 90)}). Workers are owed UGX ${n(s.needed_ugx)}. Check the Flutterwave connection.`;
}

// ─── Reading the two sides ──────────────────────────────────────────────────

/** What the workers' accounts add up to, and how many of them have something to take. */
export async function owedToWorkers(db: any): Promise<{ owedUgx: number; workers: number }> {
  const accounts = await db.query(`SELECT staff_id, balance_ugx FROM wallet_accounts`);
  const cash = await cashOwedFor(db, accounts.rows.map((r: any) => r.staff_id));
  let owedUgx = 0;
  let workers = 0;
  for (const r of accounts.rows) {
    const available = availableFor(Number(r.balance_ugx), cash.get(r.staff_id) ?? 0);
    if (available > 0) { owedUgx += available; workers++; }
  }
  return { owedUgx, workers };
}

/** Payouts asked for and not yet answered. The fee stays with us, so only the amount. */
export async function inFlightUgx(db: any): Promise<number> {
  const r = await db.query(`SELECT COALESCE(SUM(amount_ugx), 0) AS total FROM wallet_withdrawals WHERE status = 'processing'`);
  return Number(r.rows[0].total);
}

export type BalanceReader = () => Promise<number>;
let readerOverride: BalanceReader | null = null;
/** For tests: replace whoever answers "how much is in Flutterwave". */
export function setBalanceReader(r: BalanceReader | null | undefined): void { readerOverride = r ?? null; }

async function readBalanceOnce(): Promise<number> {
  if (readerOverride) return readerOverride();
  const env = getEnv();
  if (env.WITHDRAW_PROVIDER === 'fake') return env.FAKE_PAYOUT_BALANCE_UGX;
  return (await flw.getWalletBalance('UGX')).available;
}

/** One more try for a hiccup; none when Flutterwave looked at it and said no. */
async function readBalance(): Promise<{ balance: number | null; error: string | null }> {
  let error = 'no answer';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return { balance: await readBalanceOnce(), error: null };
    } catch (err: any) {
      error = String(err?.message || err).slice(0, 300);
      if (err?.rejected === true || attempt === 2) break;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  return { balance: null, error };
}

// ─── A check ────────────────────────────────────────────────────────────────

export interface PayoutBalanceSnapshot {
  id: string;
  checked_at: string;
  source: 'daily' | 'manual';
  status: PayoutStatus;
  /** Flutterwave's available balance; null when it could not be read. */
  balance_ugx: number | null;
  owed_ugx: number;
  in_flight_ugx: number;
  /** owed + in flight: what the balance has to cover. */
  needed_ugx: number;
  /** balance − needed (negative = short); null when the balance is unknown. */
  spare_ugx: number | null;
  workers_owed: number;
  buffer_ugx: number;
  error: string | null;
  alerted: boolean;
}

function toSnapshot(row: any): PayoutBalanceSnapshot {
  const balance = row.balance_ugx === null ? null : Number(row.balance_ugx);
  const needed = Number(row.owed_ugx) + Number(row.in_flight_ugx);
  return {
    id: row.id,
    checked_at: new Date(row.checked_at).toISOString(),
    source: row.source,
    status: row.status,
    balance_ugx: balance,
    owed_ugx: Number(row.owed_ugx),
    in_flight_ugx: Number(row.in_flight_ugx),
    needed_ugx: needed,
    spare_ugx: balance === null ? null : balance - needed,
    workers_owed: Number(row.workers_owed),
    buffer_ugx: Number(row.buffer_ugx),
    error: row.error,
    alerted: row.alerted,
  };
}

/** SMS to every active platform admin with a phone. True when at least one went out. */
async function alertPlatformAdmins(db: any, snap: PayoutBalanceSnapshot): Promise<boolean> {
  const admins = await db.query(`SELECT phone FROM platform_admins WHERE status = 'active' AND phone IS NOT NULL`);
  const text = alertMessage(snap);
  let any = false;
  for (const a of admins.rows) {
    const r = await sendSms(a.phone, text);
    if (r.sent) any = true;
  }
  return any;
}

/**
 * Looks at both sides, records the verdict, and tells the platform admins when
 * it is news (see shouldAlert). Never throws on Flutterwave trouble: that is the
 * 'unknown' verdict.
 */
export async function runPayoutBalanceCheck(source: 'daily' | 'manual', db: any = getPool()): Promise<PayoutBalanceSnapshot> {
  const { owedUgx, workers } = await owedToWorkers(db);
  const inFlight = await inFlightUgx(db);
  const { balance, error } = await readBalance();
  const bufferUgx = getEnv().PAYOUT_BALANCE_BUFFER_UGX;
  const status = classify({ balanceUgx: balance, neededUgx: owedUgx + inFlight, bufferUgx });

  const prev = await db.query(`SELECT status FROM payout_balance_checks ORDER BY checked_at DESC LIMIT 1`);
  const told = await db.query(`SELECT status, checked_at FROM payout_balance_checks WHERE alerted ORDER BY checked_at DESC LIMIT 1`);

  const inserted = await db.query(
    `INSERT INTO payout_balance_checks (source, status, balance_ugx, owed_ugx, in_flight_ugx, workers_owed, buffer_ugx, error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [source, status, balance, owedUgx, inFlight, workers, bufferUgx, error]
  );
  let snap = toSnapshot(inserted.rows[0]);

  const lastAlert = told.rows[0] ? { status: told.rows[0].status as PayoutStatus, at: new Date(told.rows[0].checked_at) } : null;
  if (shouldAlert(status, prev.rows[0]?.status ?? null, lastAlert)) {
    try {
      if (await alertPlatformAdmins(db, snap)) {
        await db.query(`UPDATE payout_balance_checks SET alerted = true WHERE id = $1`, [snap.id]);
        snap = { ...snap, alerted: true };
      }
    } catch (err: any) {
      logger.error({ err: String(err?.message) }, '[PAYOUT-BALANCE] could not alert the platform admins');
    }
  }

  logger.info(
    { status, balance, owed: owedUgx, inFlight, workers, source },
    '[PAYOUT-BALANCE] checked'
  );
  return snap;
}

export async function recentPayoutChecks(db: any, limit = 14): Promise<PayoutBalanceSnapshot[]> {
  const r = await db.query(`SELECT * FROM payout_balance_checks ORDER BY checked_at DESC LIMIT $1`, [limit]);
  return r.rows.map(toSnapshot);
}

/** The scheduled run: one check, and old rows cleared out. Never throws. */
export async function runDailyPayoutBalanceCheck(): Promise<void> {
  try {
    await runPayoutBalanceCheck('daily');
    await getPool().query(`DELETE FROM payout_balance_checks WHERE checked_at < now() - interval '180 days'`);
  } catch (err: any) {
    console.error('[JOB] payoutBalanceCheck failed:', err?.message);
  }
}
