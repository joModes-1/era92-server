import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { getPool } from '@/db';
import { createAppError } from '@/middleware/errorHandler';
import { requireRole, getOrgId } from '@/middleware/requireRole';
import { getAccount, cashHandover, post, cashOwed, cashOwedFor, coverCashFromAccount, cashHeldError } from '@/modules/wallet';
import {
  payoutProvider, getWithdrawalConfig, findByRequestId, createWithdrawal, sendWithdrawal, withdrawalView,
  sentToOthersToday, inFlightTotal, issueWithdrawCode, consumeWithdrawCode,
} from '@/modules/wallet/withdrawals';
import { registeredName } from '@/modules/nameLookup';
import { networkFromPhone } from '@/modules/payments/flutterwave';
import { normalizeUgPhone, displayUgPhone } from '@/utils/sms';

/**
 * Worker wallet endpoints.
 *
 *   GET  /wallet/me                     any staff — own balance, what they owe, history
 *   POST /wallet/withdraw/preview       any staff — who a number belongs to, before sending
 *   POST /wallet/withdraw/code          any staff — text a confirmation code (another person's number)
 *   POST /wallet/withdraw               any staff — send money from their account to MTN / Airtel
 *   POST /wallet/cash/cover             any staff — pay down the cash they hold with commission in their account
 *   GET  /wallet                        manager (own branch) / org admin — everyone's balance
 *   GET  /wallet/:staffId/ledger        manager / org admin, scoped
 *   POST /wallet/:staffId/cash-handover manager / org admin — confirm cash received
 *   POST /wallet/:staffId/adjust        org admin — correction with a reason
 */
const router = Router();

/**
 * One balance, shown as its two pots (see cashOwedFor):
 *   owes_ugx      cash the worker still has to hand in;
 *   account_ugx   their account — balance + cash owed; can be negative
 *                 (e.g. commission reversed after it was withdrawn);
 *   available_ugx what they may withdraw: the account, whatever cash they hold.
 */
function walletView(
  acct: { balance_ugx: number; lifetime_commission_ugx: number; lifetime_withdrawn_ugx: number },
  owedUgx: number
) {
  const account = acct.balance_ugx + owedUgx;
  return {
    balance_ugx: acct.balance_ugx,
    owes_ugx: owedUgx,
    account_ugx: account,
    available_ugx: Math.max(0, account),
    lifetime_commission_ugx: acct.lifetime_commission_ugx,
    lifetime_withdrawn_ugx: acct.lifetime_withdrawn_ugx,
  };
}

async function ledgerFor(staffId: string, limit = 50) {
  const r = await getPool().query(
    `SELECT l.id, l.kind, l.amount_ugx, l.balance_after_ugx, l.reason, l.created_at,
            l.wash_id, w.job_no, w.payment_method, su.full_name AS created_by_name,
            s.name AS service_name, vc.name AS vehicle_class_name,
            wd.phone AS withdrawal_phone, wd.status AS withdrawal_status, l.cash_cover_ugx
       FROM wallet_ledger l
       LEFT JOIN washes w ON w.id = l.wash_id
       LEFT JOIN services s ON s.id = w.service_id
       LEFT JOIN vehicle_classes vc ON vc.id = w.vehicle_class_id
       LEFT JOIN staff_users su ON su.id = l.created_by
       LEFT JOIN wallet_withdrawals wd ON wd.id = l.withdrawal_id
      WHERE l.staff_id = $1
      ORDER BY l.seq DESC
      LIMIT $2`,
    [staffId, limit]
  );
  return r.rows.map(({ withdrawal_phone, cash_cover_ugx, ...row }: any) => ({
    ...row,
    amount_ugx: Number(row.amount_ugx),
    // Only a 'cash_cover' row has one: the cash it covered (its amount_ugx is 0).
    cover_ugx: Number(cash_cover_ugx),
    balance_after_ugx: Number(row.balance_after_ugx),
    // Where a withdrawal went, as the worker reads a number.
    withdrawal_phone_display: withdrawal_phone ? displayUgPhone(withdrawal_phone) : null,
  }));
}

/**
 * What the Withdraw button needs: whether it can be used, what it costs, the
 * most that can go out, and the limit on other people's numbers. `open` is
 * false until the owner has switched withdrawals on AND a payout provider is
 * set up — `closed_because` says which, so the app can tell the worker.
 */
async function withdrawOptions(staffId: string, orgId: string, view: ReturnType<typeof walletView>) {
  const pool = getPool();
  const cfg = await getWithdrawalConfig(pool, orgId);
  const provider = payoutProvider();
  const staff = (await pool.query(`SELECT phone FROM staff_users WHERE id = $1`, [staffId])).rows[0];
  const own = staff?.phone ? normalizeUgPhone(staff.phone) : null;
  const usedOthers = await sentToOthersToday(pool, staffId);
  // Holding more of the business's cash than the owner allows: closed until it is handed in or covered.
  const tooMuchCash = view.owes_ugx > cfg.cash_hold_limit_ugx;
  return {
    open: !!provider && cfg.enabled && !!own && !tooMuchCash,
    closed_because: !provider ? 'not_set_up' : !cfg.enabled ? 'switched_off' : !own ? 'no_phone' : tooMuchCash ? 'cash_held' : null,
    cash_held_ugx: view.owes_ugx,
    cash_limit_ugx: cfg.cash_hold_limit_ugx,
    fee_ugx: cfg.fee_ugx,
    min_ugx: cfg.min_ugx,
    // What can be sent: the account less the fee the worker pays.
    max_ugx: Math.max(0, view.available_ugx - cfg.fee_ugx),
    own_phone: own,
    own_phone_display: own ? displayUgPhone(own) : null,
    own_network: own ? networkFromPhone(own) : null,
    other_daily_limit_ugx: cfg.other_daily_limit_ugx,
    other_remaining_today_ugx: Math.max(0, cfg.other_daily_limit_ugx - usedOthers),
    // Already taken off the account, not confirmed by the network yet.
    in_flight_ugx: await inFlightTotal(pool, staffId),
  };
}

/**
 * Loads the staff member a manager/admin is acting on and enforces scope:
 * same organisation always; a manager only for workers in their own
 * branch; nobody for themselves (a manager confirming their own cash is
 * the one thing this control exists to prevent — that goes to an org admin).
 */
async function loadTarget(req: Request, next: NextFunction, opts: { allowSelf?: boolean } = {}) {
  const staffId = String(req.params.staffId);
  if (!/^[0-9a-f-]{36}$/i.test(staffId)) {
    next(createAppError(400, 'VALIDATION_ERROR', 'Invalid staff id'));
    return null;
  }
  const orgId = getOrgId(req.actor!);
  const r = await getPool().query(
    `SELECT id, org_id, branch_id, role, full_name FROM staff_users WHERE id = $1 AND org_id = $2`,
    [staffId, orgId]
  );
  const target = r.rows[0];
  if (!target) {
    next(createAppError(404, 'STAFF_NOT_FOUND', 'Staff member not found'));
    return null;
  }
  if (!opts.allowSelf && target.id === req.actor!.sub) {
    next(createAppError(403, 'CANNOT_CONFIRM_OWN', 'Someone above you has to confirm your own cash'));
    return null;
  }
  if (req.actor!.role === 'manager' && target.id !== req.actor!.sub
      && (target.branch_id !== req.actor!.branch_id || target.role !== 'worker')) {
    next(createAppError(403, 'OUT_OF_SCOPE', 'Managers can only act on workers in their own branch'));
    return null;
  }
  return target as { id: string; org_id: string; branch_id: string | null; role: string; full_name: string };
}

// GET /wallet/me
router.get('/me', requireRole('orgadmin', 'manager', 'worker'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const pool = getPool();
    const staffId = req.actor!.sub;
    const acct = await getAccount(pool, staffId, getOrgId(req.actor!));

    // Commission by period, split by where it went — the same rule as the
    // two pots (cashOwedFor):
    //   cash     kept out of the notes: on a cash wash the worker washed AND
    //            settled, as much of the commission as the cash covers;
    //   account  everything else — mobile money, points, free washes, a
    //            car someone else took the cash for, and any commission the
    //            cash didn't cover.
    // From the washes themselves (their current commission and cash, after
    // any correction), so a reversed wash drops out of every figure.
    const periods = await pool.query(
      `WITH earned AS (
         SELECT w.settled_at,
                w.worker_commission_ugx AS commission,
                CASE WHEN w.payment_method = 'cash' AND w.settled_by_worker_id = w.started_by_worker_id
                     THEN LEAST(w.worker_commission_ugx, GREATEST(w.amount_ugx, 0)) ELSE 0 END AS kept
           FROM washes w
          WHERE w.started_by_worker_id = $1
            AND w.status IN ('settled', 'disputed')
            AND w.worker_commission_ugx > 0
            AND w.settled_at >= LEAST(date_trunc('week', CURRENT_DATE), date_trunc('month', CURRENT_DATE))
       )
       SELECT
         COALESCE(SUM(kept) FILTER (WHERE settled_at >= CURRENT_DATE), 0) AS today_cash,
         COALESCE(SUM(commission - kept) FILTER (WHERE settled_at >= CURRENT_DATE), 0) AS today_account,
         COALESCE(SUM(kept) FILTER (WHERE settled_at >= date_trunc('week', CURRENT_DATE)), 0) AS week_cash,
         COALESCE(SUM(commission - kept) FILTER (WHERE settled_at >= date_trunc('week', CURRENT_DATE)), 0) AS week_account,
         COALESCE(SUM(kept) FILTER (WHERE settled_at >= date_trunc('month', CURRENT_DATE)), 0) AS month_cash,
         COALESCE(SUM(commission - kept) FILTER (WHERE settled_at >= date_trunc('month', CURRENT_DATE)), 0) AS month_account
       FROM earned`,
      [staffId]
    );
    const p = periods.rows[0];
    const split = (period: 'today' | 'week' | 'month') => ({
      account_ugx: Number(p[`${period}_account`]),
      cash_ugx: Number(p[`${period}_cash`]),
    });
    const today = split('today');
    const week = split('week');
    const month = split('month');
    const view = walletView(acct, await cashOwed(pool, staffId));
    res.json({
      ok: true,
      data: {
        ...view,
        // The most cash they could pay down from their own account right now.
        cover_max_ugx: Math.min(view.owes_ugx, view.available_ugx),
        withdraw: await withdrawOptions(staffId, getOrgId(req.actor!), view),
        commission: {
          today_ugx: today.account_ugx + today.cash_ugx,
          week_ugx: week.account_ugx + week.cash_ugx,
          month_ugx: month.account_ugx + month.cash_ugx,
          today, week, month,
        },
        ledger: await ledgerFor(staffId),
      },
    });
  } catch (err) {
    next(err);
  }
});

// ─── Withdrawing ────────────────────────────────────────────────────────────

/**
 * The worker, their own number, and where this withdrawal is going. A number
 * left out means their own. Only MTN and Airtel numbers can be paid.
 */
async function withdrawContext(req: Request, destInput?: string) {
  const staffId = req.actor!.sub;
  const staff = (await getPool().query(`SELECT phone, full_name FROM staff_users WHERE id = $1`, [staffId])).rows[0];
  const own = staff?.phone ? normalizeUgPhone(staff.phone) : null;
  if (!own) throw createAppError(409, 'NO_PHONE', 'Your account has no phone number on it.');
  const dest = destInput ? normalizeUgPhone(destInput) : own;
  if (!dest) throw createAppError(422, 'INVALID_PHONE', 'Enter a valid Ugandan mobile number');
  const network = networkFromPhone(dest);
  if (!network) throw createAppError(422, 'UNSUPPORTED_NETWORK', 'You can only send to an MTN or Airtel number');
  return { staffId, orgId: getOrgId(req.actor!), own, dest, network, toSelf: dest === own, staffName: String(staff.full_name || '') };
}

/** The provider and the owner's rules, or the error that says withdrawals are closed. */
async function openForWithdrawals(orgId: string, staffId: string) {
  const provider = payoutProvider();
  if (!provider) throw createAppError(503, 'WITHDRAWALS_UNAVAILABLE', 'Withdrawals are not open yet.');
  const cfg = await getWithdrawalConfig(getPool(), orgId);
  if (!cfg.enabled) throw createAppError(403, 'WITHDRAWALS_OFF', 'Withdrawals are switched off right now.');
  // Too much of the business's cash in hand: hand it in (or cover it) first.
  // createWithdrawal checks this again under the worker's lock.
  const held = await cashOwed(getPool(), staffId);
  if (held > cfg.cash_hold_limit_ugx) throw cashHeldError(held, cfg.cash_hold_limit_ugx);
  return { provider, cfg };
}

// Name lookups cost a call to the network and say who owns a number: a worker
// checking where their money goes is fine, walking through numbers is not.
const lookups = new Map<string, { count: number; windowStart: number }>();
function allowLookup(staffId: string): boolean {
  const now = Date.now();
  const rec = lookups.get(staffId);
  if (!rec || now - rec.windowStart > 3600_000) { lookups.set(staffId, { count: 1, windowStart: now }); return true; }
  if (rec.count >= 30) return false;
  rec.count++;
  return true;
}

const previewSchema = z.object({ phone: z.string().min(9).max(20) });

// POST /wallet/withdraw/preview — "you are sending to JOHN MUKASA (MTN)"
router.post('/withdraw/preview', requireRole('orgadmin', 'manager', 'worker'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    let body: z.infer<typeof previewSchema>;
    try {
      body = previewSchema.parse(req.body);
    } catch (err: any) {
      throw createAppError(400, 'VALIDATION_ERROR', 'Request validation failed', err.errors);
    }
    const ctx = await withdrawContext(req, body.phone);
    let name: string | null = ctx.toSelf ? ctx.staffName || null : null;
    if (!ctx.toSelf) {
      if (!allowLookup(ctx.staffId)) throw createAppError(429, 'LOOKUP_LIMIT', 'Too many checks. Try again later.');
      // The registered name, or nothing: an invented name would be worse than none.
      name = (await registeredName(ctx.dest).catch(() => null))?.name ?? null;
    }
    res.json({
      ok: true,
      data: {
        phone: ctx.dest, phone_display: displayUgPhone(ctx.dest), network: ctx.network,
        to_self: ctx.toSelf, name, needs_code: !ctx.toSelf,
      },
    });
  } catch (err) {
    next(err);
  }
});

const codeSchema = z.object({
  amount_ugx: z.number().int().positive().max(50_000_000),
  phone: z.string().min(9).max(20),
});

// POST /wallet/withdraw/code — texts the worker's OWN phone a code for this number and amount
router.post('/withdraw/code', requireRole('orgadmin', 'manager', 'worker'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    let body: z.infer<typeof codeSchema>;
    try {
      body = codeSchema.parse(req.body);
    } catch (err: any) {
      throw createAppError(400, 'VALIDATION_ERROR', 'Request validation failed', err.errors);
    }
    const ctx = await withdrawContext(req, body.phone);
    if (ctx.toSelf) throw createAppError(400, 'NO_CODE_NEEDED', 'Sending to your own number needs no code.');
    await openForWithdrawals(ctx.orgId, ctx.staffId);
    const sent = await issueWithdrawCode({ ownPhone: ctx.own, destPhone: ctx.dest, amountUgx: body.amount_ugx });
    res.json({ ok: true, data: { sent: sent.sent, sent_to: displayUgPhone(ctx.own), ...(sent.otp_code ? { otp_code: sent.otp_code } : {}) } });
  } catch (err) {
    next(err);
  }
});

const withdrawSchema = z.object({
  amount_ugx: z.number().int().positive().max(50_000_000),
  /** Where to send it; left out means the worker's own number. */
  phone: z.string().min(9).max(20).optional(),
  /** The code texted by /withdraw/code — needed for another person's number. */
  code: z.string().length(4).optional(),
  /** The app's id for this attempt: tapping twice, or retrying after a bad connection, is ONE withdrawal. */
  request_id: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
});

// POST /wallet/withdraw — take it out of the account and send it
router.post('/withdraw', requireRole('orgadmin', 'manager', 'worker'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    let body: z.infer<typeof withdrawSchema>;
    try {
      body = withdrawSchema.parse(req.body);
    } catch (err: any) {
      throw createAppError(400, 'VALIDATION_ERROR', 'Request validation failed', err.errors);
    }
    const pool = getPool();
    const staffId = req.actor!.sub;
    const orgId = getOrgId(req.actor!);

    const respond = async (w: any) => {
      const acct = await getAccount(pool, staffId, orgId);
      res.json({ ok: true, data: { withdrawal: withdrawalView(w), wallet: walletView(acct, await cashOwed(pool, staffId)) } });
    };

    // The same request again (a double tap, a retry): the answer it already has.
    const seen = await findByRequestId(pool, staffId, body.request_id);
    if (seen) { await respond(seen); return; }

    const { provider, cfg } = await openForWithdrawals(orgId, staffId);
    const ctx = await withdrawContext(req, body.phone);

    if (body.amount_ugx < cfg.min_ugx) {
      throw createAppError(422, 'BELOW_MINIMUM', `The smallest withdrawal is UGX ${cfg.min_ugx.toLocaleString()}`, { min_ugx: cfg.min_ugx });
    }
    // Early, so a worker who asks for too much isn't told off after typing a code.
    const view = walletView(await getAccount(pool, staffId, orgId), await cashOwed(pool, staffId));
    if (body.amount_ugx + cfg.fee_ugx > view.available_ugx) {
      throw createAppError(422, 'INSUFFICIENT_FUNDS',
        `You can withdraw up to UGX ${Math.max(0, view.available_ugx - cfg.fee_ugx).toLocaleString()} (the fee is UGX ${cfg.fee_ugx.toLocaleString()})`,
        { max_ugx: Math.max(0, view.available_ugx - cfg.fee_ugx), fee_ugx: cfg.fee_ugx });
    }

    let recipientName: string | null = ctx.toSelf ? ctx.staffName || null : null;
    if (!ctx.toSelf) {
      if (cfg.other_daily_limit_ugx <= 0) {
        throw createAppError(403, 'OTHER_NUMBERS_OFF', 'Sending to other numbers is switched off. Send it to your own number.');
      }
      const used = await sentToOthersToday(pool, staffId);
      if (used + body.amount_ugx > cfg.other_daily_limit_ugx) {
        const remaining = Math.max(0, cfg.other_daily_limit_ugx - used);
        throw createAppError(422, 'DAILY_LIMIT', remaining > 0
          ? `You can send up to UGX ${remaining.toLocaleString()} more to other numbers today`
          : 'You have reached today\'s limit for sending to other numbers', { remaining_ugx: remaining });
      }
      if (!body.code) throw createAppError(400, 'CODE_REQUIRED', 'Enter the code we texted you.');
      await consumeWithdrawCode({ ownPhone: ctx.own, destPhone: ctx.dest, amountUgx: body.amount_ugx, code: body.code });
      recipientName = (await registeredName(ctx.dest).catch(() => null))?.name ?? null;
    }

    const { withdrawal, created } = await createWithdrawal({
      staffId, orgId, amountUgx: body.amount_ugx, feeUgx: cfg.fee_ugx, phone: ctx.dest, network: ctx.network,
      recipientName, toSelf: ctx.toSelf, requestId: body.request_id, provider,
      otherDailyLimitUgx: cfg.other_daily_limit_ugx, cashHoldLimitUgx: cfg.cash_hold_limit_ugx,
    });
    if (!created) { await respond(withdrawal); return; }

    // Ask the provider now, and give it up to 20 seconds to answer so the
    // worker usually sees the result. If it is slower the withdrawal stays
    // "processing" (the money is already off the account) and the sweeper
    // and the provider's webhook settle it.
    const sending = sendWithdrawal(withdrawal.id).catch((err: any) => {
      console.error('[WITHDRAW] send failed:', err?.message);
      return null;
    });
    const settled = await Promise.race([sending, new Promise<null>((r) => setTimeout(() => r(null), 20_000))]);
    await respond(settled ?? (await findByRequestId(pool, staffId, body.request_id)) ?? withdrawal);
  } catch (err) {
    next(err);
  }
});

const coverSchema = z.object({
  amount_ugx: z.number().int().positive().max(50_000_000),
  /** The app's id for this attempt: tapping twice, or retrying after a bad connection, is ONE cover. */
  request_id: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
});

// POST /wallet/cash/cover — pay down the cash I hold with commission already in my account
router.post('/cash/cover', requireRole('orgadmin', 'manager', 'worker'), async (req: Request, res: Response, next: NextFunction) => {
  let body: z.infer<typeof coverSchema>;
  try {
    body = coverSchema.parse(req.body);
  } catch (err: any) {
    next(createAppError(400, 'VALIDATION_ERROR', 'Request validation failed', err.errors));
    return;
  }
  const staffId = req.actor!.sub;
  const orgId = getOrgId(req.actor!);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const r = await coverCashFromAccount(client, { staffId, orgId, amountUgx: body.amount_ugx, requestId: body.request_id });
    if (!r.replay) {
      await client.query(
        `INSERT INTO audit_logs (org_id, actor_type, actor_id, action, entity, entity_id, "after")
         VALUES ($1, 'staff', $2, 'wallet.cash_cover', 'staff_users', $2, $3)`,
        [orgId, staffId, JSON.stringify({ amount_ugx: r.coveredUgx })]
      );
    }
    const owed = await cashOwed(client, staffId);
    await client.query('COMMIT');
    res.json({ ok: true, data: { covered_ugx: r.coveredUgx, replay: r.replay, wallet: walletView(r.account, owed) } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release();
  }
});

// GET /wallet — balances for the people this caller manages
router.get('/', requireRole('orgadmin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = getOrgId(req.actor!);
    const params: any[] = [orgId];
    let scope = '';
    if (req.actor!.role === 'manager') {
      params.push(req.actor!.branch_id);
      scope = `AND su.branch_id = $2 AND su.role = 'worker'`;
    } else if (req.query.branch_id) {
      params.push(String(req.query.branch_id));
      scope = `AND su.branch_id = $2`;
    }
    const r = await getPool().query(
      `SELECT su.id AS staff_id, su.full_name, su.role, su.branch_id, b.name AS branch_name,
              COALESCE(wa.balance_ugx, 0) AS balance_ugx,
              COALESCE(wa.lifetime_commission_ugx, 0) AS lifetime_commission_ugx,
              COALESCE(wa.lifetime_withdrawn_ugx, 0) AS lifetime_withdrawn_ugx,
              wa.updated_at,
              -- Cash a manager confirmed receiving from them today, for the
              -- Cash Handover screen's "handed in today" list.
              COALESCE((SELECT SUM(l.amount_ugx) FROM wallet_ledger l
                         WHERE l.staff_id = su.id AND l.kind = 'cash_handover'
                           AND l.created_at >= CURRENT_DATE), 0) AS handed_in_today_ugx,
              (SELECT MAX(l.created_at) FROM wallet_ledger l
                WHERE l.staff_id = su.id AND l.kind = 'cash_handover') AS last_handover_at
         FROM staff_users su
         LEFT JOIN wallet_accounts wa ON wa.staff_id = su.id
         LEFT JOIN branches b ON b.id = su.branch_id
        WHERE su.org_id = $1 AND su.role IN ('worker', 'manager') ${scope}
        ORDER BY su.full_name`,
      params
    );
    const owed = await cashOwedFor(getPool(), r.rows.map((row: any) => row.staff_id));
    const rows = r.rows.map((row: any) => ({
      staff_id: row.staff_id, full_name: row.full_name, role: row.role,
      branch_id: row.branch_id, branch_name: row.branch_name, updated_at: row.updated_at,
      handed_in_today_ugx: Number(row.handed_in_today_ugx),
      last_handover_at: row.last_handover_at,
      ...walletView({
        balance_ugx: Number(row.balance_ugx),
        lifetime_commission_ugx: Number(row.lifetime_commission_ugx),
        lifetime_withdrawn_ugx: Number(row.lifetime_withdrawn_ugx),
      }, owed.get(row.staff_id) ?? 0),
    }));
    // Most cash to collect first; the order from the query (by name) breaks ties.
    rows.sort((a: any, b: any) => b.owes_ugx - a.owes_ugx);
    res.json({
      ok: true,
      data: {
        total_owed_ugx: rows.reduce((t: number, x: any) => t + x.owes_ugx, 0),
        handed_in_today_ugx: rows.reduce((t: number, x: any) => t + x.handed_in_today_ugx, 0),
        staff: rows,
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /wallet/:staffId/ledger
router.get('/:staffId/ledger', requireRole('orgadmin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const target = await loadTarget(req, next, { allowSelf: true });
    if (!target) return;
    const acct = await getAccount(getPool(), target.id, target.org_id);
    const owed = await cashOwed(getPool(), target.id);
    res.json({ ok: true, data: { staff_id: target.id, full_name: target.full_name, ...walletView(acct, owed), ledger: await ledgerFor(target.id, 200) } });
  } catch (err) {
    next(err);
  }
});

const handoverSchema = z.object({
  amount_ugx: z.number().int().positive(),
  note: z.string().max(500).optional(),
});

// POST /wallet/:staffId/cash-handover — "I received this cash from them"
router.post('/:staffId/cash-handover', requireRole('orgadmin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
  let body: z.infer<typeof handoverSchema>;
  try {
    body = handoverSchema.parse(req.body);
  } catch (err: any) {
    next(createAppError(400, 'VALIDATION_ERROR', 'Request validation failed', err.errors));
    return;
  }
  const target = await loadTarget(req, next);
  if (!target) return;

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const acct = await cashHandover(client, {
      staffId: target.id, orgId: target.org_id, amountUgx: body.amount_ugx, by: req.actor!.sub, note: body.note,
    });
    await client.query(
      `INSERT INTO audit_logs (org_id, actor_type, actor_id, action, entity, entity_id, "after")
       VALUES ($1, 'staff', $2, 'wallet.cash_handover', 'staff_users', $3, $4)`,
      [target.org_id, req.actor!.sub, target.id, JSON.stringify({ amount_ugx: body.amount_ugx, balance_after_ugx: acct.balance_ugx })]
    );
    const owed = await cashOwed(client, target.id);
    await client.query('COMMIT');
    res.json({ ok: true, data: { staff_id: target.id, full_name: target.full_name, ...walletView(acct, owed) } });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

const adjustSchema = z.object({
  amount_ugx: z.number().int().refine((n) => n !== 0, 'amount must not be 0'),
  reason: z.string().min(3).max(500),
});

// POST /wallet/:staffId/adjust — org admin only, reason mandatory, audit-logged
router.post('/:staffId/adjust', requireRole('orgadmin'), async (req: Request, res: Response, next: NextFunction) => {
  let body: z.infer<typeof adjustSchema>;
  try {
    body = adjustSchema.parse(req.body);
  } catch (err: any) {
    next(createAppError(400, 'VALIDATION_ERROR', 'Request validation failed', err.errors));
    return;
  }
  const target = await loadTarget(req, next);
  if (!target) return;

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const acct = await post(client, {
      staffId: target.id, orgId: target.org_id, kind: 'adjust', amountUgx: body.amount_ugx,
      reason: body.reason, createdBy: req.actor!.sub,
    });
    await client.query(
      `INSERT INTO audit_logs (org_id, actor_type, actor_id, action, entity, entity_id, "after")
       VALUES ($1, 'staff', $2, 'wallet.adjusted', 'staff_users', $3, $4)`,
      [target.org_id, req.actor!.sub, target.id, JSON.stringify(body)]
    );
    const owed = await cashOwed(client, target.id);
    await client.query('COMMIT');
    res.json({ ok: true, data: { staff_id: target.id, ...walletView(acct, owed) } });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

export default router;
