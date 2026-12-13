/**
 * Cash a worker is holding: the withdrawal limit, and covering cash from the
 * account.
 *
 *   TEST_BASE=http://localhost:3458/api/v1 npx ts-node -r tsconfig-paths/register tests/v2-cash-rules-test.ts
 *
 * The API under test must run with TEST_MODE=true and WITHDRAW_PROVIDER=fake
 * (nothing real is ever sent). Cash is put on the seeded worker straight in the
 * database (a cash wash is a lot of API to set up), the rest goes through the API.
 *
 * Proves:
 *   - the owner's limit (UGX 100,000 to begin with) is on the settings, validated,
 *     and only the owner can change it;
 *   - holding MORE than the limit closes withdrawals: the button's state says
 *     why, a withdrawal and a code request are both refused, and nothing is
 *     debited; holding EXACTLY the limit is fine;
 *   - a worker can pay cash down from their own account: the cash owed and the
 *     account fall by the same amount, the balance does not move, the manager
 *     sees the lower figure, and it is ONE ledger row (kind cash_cover, amount
 *     0) — not a manager's "cash handed in";
 *   - paying it down far enough opens withdrawals again;
 *   - the same request twice is one cover; more than the cash held, or more
 *     than the account holds, is refused with what is possible; nothing held
 *     and nothing to cover with have their own errors;
 *   - the last line of defence under the worker's lock refuses a debit over
 *     the limit; the database itself refuses a malformed or repeated cover row;
 *   - every balance still equals the sum of its ledger.
 *
 * Re-runnable: works on deltas, hands back the cash it adds and restores the
 * settings it changes.
 */

import dotenv from 'dotenv';
import path from 'path';
import { Pool } from 'pg';
import { signInAs } from './helpers/auth';

dotenv.config({ path: path.resolve(__dirname, '../.env') });
const BASE = process.env.TEST_BASE || 'http://localhost:3456/api/v1';

let pass = 0;
let failCount = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { failCount++; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}
async function act(name: string, fn: () => Promise<void>) {
  console.log('\n── ' + name + ' ──');
  try { await fn(); }
  catch (e: any) { failCount++; failures.push(name + ' threw: ' + e.message); console.log('  ✗ ACT THREW: ' + e.message); }
}
async function call(method: string, p: string, body?: any, token?: string) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let parsed: any = null;
  try { parsed = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: parsed };
}
let seq = 0;
const rid = () => `c${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const code = (r: { body: any }) => r.body?.error?.code;

const LIMIT = 100_000;
const CASH_ADDED = 150_000;

async function main() {
  console.log('CASH RULES — the limit and covering cash, against ' + BASE);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const walletMod = await import('@/modules/wallet');

  let orgadmin = '', grace = '', joseph = '', musa = '';
  let josephId = '', orgId = '';
  let originalCfg: any = null;
  let owes0 = 0;

  const me = async (t = joseph) => (await call('GET', '/wallet/me', undefined, t)).body?.data;
  const setCfg = (patch: Record<string, unknown>) => call('PUT', '/settings/withdrawals', patch, orgadmin);
  const sumLedger = async (staffId: string) => Number((await pool.query(`SELECT COALESCE(SUM(amount_ugx),0) AS s FROM wallet_ledger WHERE staff_id = $1`, [staffId])).rows[0].s);
  const cachedBalance = async (staffId: string) => Number((await pool.query(`SELECT balance_ugx FROM wallet_accounts WHERE staff_id = $1`, [staffId])).rows[0]?.balance_ugx ?? 0);

  /** Puts cash in the worker's hands: a cash collection on a wash nobody has touched for them. */
  async function giveCash(staffId: string, amount: number) {
    const wash = (await pool.query(
      `SELECT w.id FROM washes w
        WHERE w.org_id = $1
          AND NOT EXISTS (SELECT 1 FROM wallet_ledger l WHERE l.wash_id = w.id AND l.staff_id = $2)
        LIMIT 1`, [orgId, staffId])).rows[0];
    if (!wash) throw new Error('no untouched wash left to hang the test cash on');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await walletMod.post(c as any, { staffId, orgId, kind: 'cash_collected', amountUgx: -amount, washId: wash.id, reason: 'cash rules test' });
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }

  await act('Act 1 — setup', async () => {
    orgadmin = await signInAs('orgadmin');
    grace = await signInAs('grace');
    joseph = await signInAs('joseph');
    musa = await signInAs('musa');
    josephId = (await call('GET', '/me', undefined, joseph)).body?.data?.id;
    orgId = (await pool.query(`SELECT org_id FROM staff_users WHERE id = $1`, [josephId])).rows[0]?.org_id;
    check('tokens and ids acquired', !!josephId && !!orgId && !!orgadmin && !!grace && !!musa);

    const w = await me();
    if (w?.withdraw?.closed_because === 'not_set_up') {
      throw new Error('the API under test has no payout provider: start it with TEST_MODE=true and WITHDRAW_PROVIDER=fake');
    }
    originalCfg = (await call('GET', '/settings/withdrawals', undefined, orgadmin)).body?.data;
    const put = await setCfg({ enabled: true, fee_ugx: 1000, min_ugx: 1, other_daily_limit_ugx: 300000, cash_hold_limit_ugx: LIMIT });
    check('settings saved with the limit', put.status === 200 && put.body?.data?.cash_hold_limit_ugx === LIMIT, JSON.stringify(put.body));

    // Plenty in the account to cover with.
    const fund = await call('POST', `/wallet/${josephId}/adjust`, { amount_ugx: 300000, reason: 'cash rules test funds' }, orgadmin);
    check('account topped up', fund.status === 200, JSON.stringify(fund.body));
    owes0 = (await me()).owes_ugx;
    if (owes0 > LIMIT) throw new Error(`the test worker already holds UGX ${owes0} in cash: hand it in first`);
  });

  await act('Act 2 — the limit is a setting', async () => {
    const read = await call('GET', '/settings/withdrawals', undefined, orgadmin);
    check('the owner reads it', read.status === 200 && read.body?.data?.cash_hold_limit_ugx === LIMIT, JSON.stringify(read.body));
    const mgr = await call('GET', '/settings/withdrawals', undefined, grace);
    check('a manager can read it (to tell workers)', mgr.status === 200 && mgr.body?.data?.cash_hold_limit_ugx === LIMIT);
    check('a manager cannot change it', (await call('PUT', '/settings/withdrawals', { cash_hold_limit_ugx: 5 }, grace)).status === 403);
    check('a worker cannot change it', (await call('PUT', '/settings/withdrawals', { cash_hold_limit_ugx: 5 }, joseph)).status === 403);
    check('negative is refused', (await setCfg({ cash_hold_limit_ugx: -1 })).status === 400);
    check('absurdly large is refused', (await setCfg({ cash_hold_limit_ugx: 50_000_001 })).status === 400);
    check('not a number is refused', (await setCfg({ cash_hold_limit_ugx: 'lots' })).status === 400);
    check('refused values changed nothing', (await call('GET', '/settings/withdrawals', undefined, orgadmin)).body?.data?.cash_hold_limit_ugx === LIMIT);
  });

  await act('Act 3 — holding less than the limit: withdrawals are open', async () => {
    const o = (await me()).withdraw;
    check('open, and it reports the cash held and the limit', o?.open === true && o.closed_because === null && o.cash_held_ugx === owes0 && o.cash_limit_ugx === LIMIT, JSON.stringify(o));
  });

  let owes1 = 0, bal1 = 0, acct1 = 0;
  await act('Act 4 — holding MORE than the limit closes withdrawals', async () => {
    await giveCash(josephId, CASH_ADDED);
    const w = await me();
    owes1 = w.owes_ugx; bal1 = w.balance_ugx; acct1 = w.account_ugx;
    check('they now hold more than the limit', owes1 === owes0 + CASH_ADDED && owes1 > LIMIT, `${owes0} + ${CASH_ADDED} → ${owes1}`);
    const o = w.withdraw;
    check('the button is closed because of the cash, with the figures', o.open === false && o.closed_because === 'cash_held' && o.cash_held_ugx === owes1 && o.cash_limit_ugx === LIMIT, JSON.stringify(o));
    check('the app is told how much could be covered from the account', w.cover_max_ugx === Math.min(owes1, w.available_ugx), `${w.cover_max_ugx}`);

    const rid1 = rid();
    const tried = await call('POST', '/wallet/withdraw', { amount_ugx: 1000, request_id: rid1 }, joseph);
    check('a withdrawal is refused: CASH_HELD', tried.status === 422 && code(tried) === 'CASH_HELD', JSON.stringify(tried.body));
    check('…and says what to do', /hand it in|cover it/i.test(tried.body?.error?.message || ''), tried.body?.error?.message);
    const rows = await pool.query(`SELECT count(*)::int AS n FROM wallet_withdrawals WHERE staff_id = $1 AND request_id = $2`, [josephId, rid1]);
    check('nothing was recorded or debited', rows.rows[0].n === 0 && (await me()).balance_ugx === bal1);

    const asked = await call('POST', '/wallet/withdraw/code', { amount_ugx: 1000, phone: '0772000111' }, joseph);
    check('no code is texted either', asked.status === 422 && code(asked) === 'CASH_HELD' && !asked.body?.data?.otp_code, JSON.stringify(asked.body));

    // The limit is the owner's: exactly the cash held is allowed, one less is not.
    const atLimit = await setCfg({ cash_hold_limit_ugx: owes1 });
    check('a limit equal to the cash held opens it', atLimit.status === 200 && (await me()).withdraw.open === true);
    await setCfg({ cash_hold_limit_ugx: owes1 - 1 });
    check('one shilling under the cash held closes it', (await me()).withdraw.open === false);
    await setCfg({ cash_hold_limit_ugx: 0 });
    check('a limit of 0 means no cash at all', (await me()).withdraw.closed_because === 'cash_held');
    await setCfg({ cash_hold_limit_ugx: LIMIT });
  });

  let covered1 = 0;
  await act('Act 5 — covering cash from the account', async () => {
    covered1 = owes1 - LIMIT;
    const id = rid();
    const r = await call('POST', '/wallet/cash/cover', { amount_ugx: covered1, request_id: id }, joseph);
    const w = r.body?.data?.wallet;
    check('accepted', r.status === 200 && r.body?.data?.covered_ugx === covered1 && r.body?.data?.replay === false, JSON.stringify(r.body));
    check('the cash they hold fell by exactly that', w?.owes_ugx === owes1 - covered1 && w.owes_ugx === LIMIT, JSON.stringify(w));
    check('the account fell by exactly that', w?.account_ugx === acct1 - covered1, `${w?.account_ugx} vs ${acct1 - covered1}`);
    check('the balance (account minus cash owed) did not move', w?.balance_ugx === bal1, `${w?.balance_ugx} vs ${bal1}`);

    const after = await me();
    const row = after.ledger[0];
    check('one ledger row: a cash_cover that moves no balance', row?.kind === 'cash_cover' && row.amount_ugx === 0 && row.cover_ugx === covered1 && row.balance_after_ugx === bal1, JSON.stringify(row));
    check('it is NOT recorded as cash a manager received', !after.ledger.slice(0, 1).some((l: any) => l.kind === 'cash_handover'));
    const dbRows = await pool.query(`SELECT count(*)::int AS n FROM wallet_ledger WHERE staff_id = $1 AND request_id = $2`, [josephId, id]);
    check('exactly one row in the database', dbRows.rows[0].n === 1);

    const again = await call('POST', '/wallet/cash/cover', { amount_ugx: covered1, request_id: id }, joseph);
    check('the same request again is the same cover', again.status === 200 && again.body?.data?.replay === true && again.body.data.covered_ugx === covered1, JSON.stringify(again.body));
    const afterAgain = await me();
    check('…and nothing moved a second time', afterAgain.owes_ugx === LIMIT && afterAgain.account_ugx === acct1 - covered1 && afterAgain.ledger.filter((l: any) => l.kind === 'cash_cover').length === after.ledger.filter((l: any) => l.kind === 'cash_cover').length);

    const mgr = (await call('GET', '/wallet', undefined, grace)).body?.data?.staff?.find((s: any) => s.staff_id === josephId);
    check('the manager now sees the lower cash figure', mgr?.owes_ugx === LIMIT, JSON.stringify(mgr));
    const mgrLedger = (await call('GET', `/wallet/${josephId}/ledger`, undefined, grace)).body?.data;
    check('…and the manager\'s ledger shows the cover', mgrLedger?.ledger?.[0]?.kind === 'cash_cover' && mgrLedger.ledger[0].cover_ugx === covered1);
  });

  await act('Act 6 — paying it down opens withdrawals again', async () => {
    const w = await me();
    check('holding exactly the limit is open', w.withdraw.open === true && w.withdraw.closed_because === null, JSON.stringify(w.withdraw));
    const r = await call('POST', '/wallet/withdraw', { amount_ugx: 1000, request_id: rid() }, joseph);
    check('a withdrawal goes through', r.status === 200 && r.body?.data?.withdrawal?.status === 'succeeded', JSON.stringify(r.body));
  });

  await act('Act 7 — what covering will not do', async () => {
    const w = await me();
    const most = Math.min(w.owes_ugx, w.available_ugx);
    const over = await call('POST', '/wallet/cash/cover', { amount_ugx: most + 1, request_id: rid() }, joseph);
    check('more than possible is refused with the most possible', over.status === 422 && code(over) === 'MORE_THAN_CAN_COVER' && over.body?.error?.details?.max_ugx === most, JSON.stringify(over.body));
    check('a zero amount is refused', (await call('POST', '/wallet/cash/cover', { amount_ugx: 0, request_id: rid() }, joseph)).status === 400);
    check('a negative amount is refused', (await call('POST', '/wallet/cash/cover', { amount_ugx: -5, request_id: rid() }, joseph)).status === 400);
    check('a fraction is refused', (await call('POST', '/wallet/cash/cover', { amount_ugx: 10.5, request_id: rid() }, joseph)).status === 400);
    check('a missing request id is refused', (await call('POST', '/wallet/cash/cover', { amount_ugx: 100 }, joseph)).status === 400);
    check('someone not signed in cannot cover', (await call('POST', '/wallet/cash/cover', { amount_ugx: 100, request_id: rid() }, undefined)).status === 401);

    // Account smaller than the cash held: only what the account has can cover it.
    const adj = await call('POST', `/wallet/${josephId}/adjust`, { amount_ugx: -(w.account_ugx - 3000), reason: 'cash rules test: small account' }, orgadmin);
    check('account set to UGX 3,000', adj.status === 200 && adj.body?.data?.account_ugx === 3000, JSON.stringify(adj.body));
    const tooMuch = await call('POST', '/wallet/cash/cover', { amount_ugx: 3001, request_id: rid() }, joseph);
    check('more than the account holds is refused (max 3,000)', tooMuch.status === 422 && code(tooMuch) === 'MORE_THAN_CAN_COVER' && tooMuch.body?.error?.details?.max_ugx === 3000, JSON.stringify(tooMuch.body));
    const all = await call('POST', '/wallet/cash/cover', { amount_ugx: 3000, request_id: rid() }, joseph);
    check('the whole account can be used', all.status === 200 && all.body?.data?.wallet?.account_ugx === 0 && all.body.data.wallet.owes_ugx === w.owes_ugx - 3000, JSON.stringify(all.body));
    check('now there is nothing left to cover with', (await me()).cover_max_ugx === 0);
    const none = await call('POST', '/wallet/cash/cover', { amount_ugx: 1, request_id: rid() }, joseph);
    check('NOTHING_TO_COVER_WITH', none.status === 422 && code(none) === 'NOTHING_TO_COVER_WITH', JSON.stringify(none.body));

    // Not holding any cash at all.
    // Whoever of the other seeded staff holds no cash (a manager normally doesn't).
    let noCashToken = '';
    for (const t of [grace, musa]) { if (((await me(t))?.owes_ugx ?? 1) === 0) { noCashToken = t; break; } }
    if (noCashToken) {
      const noCash = await call('POST', '/wallet/cash/cover', { amount_ugx: 100, request_id: rid() }, noCashToken);
      check('holding no cash: NO_CASH_HELD', noCash.status === 409 && code(noCash) === 'NO_CASH_HELD', JSON.stringify(noCash.body));
    } else {
      console.log('  – skipped NO_CASH_HELD: every other seeded account is holding cash');
    }
  });

  await act('Act 8 — the last line of defence, and the database', async () => {
    const wallet = walletMod;
    // Under the worker's lock the debit itself refuses a limit that is exceeded.
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      let err: any = null;
      try {
        await wallet.debitWithdrawal(c as any, {
          staffId: josephId, orgId, withdrawalId: '00000000-0000-0000-0000-000000000000', amountUgx: 1, feeUgx: 0, cashHoldLimitUgx: 1,
        });
      } catch (e) { err = e; }
      check('a debit over the cash limit is refused inside the transaction', err?.code === 'CASH_HELD' && err?.details?.cash_held_ugx > 1, err ? `${err.code} ${err.message}` : 'no error');
    } finally { await c.query('ROLLBACK'); c.release(); }

    // The ledger refuses a cover row that is not shaped right, or repeated.
    const attempt = async (sql: string, params: unknown[]) => {
      const cc = await pool.connect();
      try { await cc.query('BEGIN'); await cc.query(sql, params); return null; }
      catch (e: any) { return e; } finally { await cc.query('ROLLBACK'); cc.release(); }
    };
    const ins = `INSERT INTO wallet_ledger (staff_id, org_id, kind, amount_ugx, balance_after_ugx, cash_cover_ugx, request_id) VALUES ($1,$2,$3,$4,0,$5,$6)`;
    const e1 = await attempt(ins, [josephId, orgId, 'cash_cover', 500, 500, 'shape-test-1']);
    check('a cover row that also moves the balance is refused', e1?.constraint === 'wallet_cover_shape', e1?.message);
    const e2 = await attempt(ins, [josephId, orgId, 'cash_cover', 0, 0, 'shape-test-2']);
    check('a cover row that covers nothing is refused', e2?.constraint === 'wallet_cover_shape', e2?.message);
    const e3 = await attempt(ins, [josephId, orgId, 'adjust', 0, 5, 'shape-test-3']);
    check('another kind of row cannot carry a cover amount', e3?.constraint === 'wallet_cover_shape', e3?.message);
    const existing = (await pool.query(`SELECT request_id FROM wallet_ledger WHERE staff_id = $1 AND kind = 'cash_cover' LIMIT 1`, [josephId])).rows[0];
    const e4 = await attempt(ins, [josephId, orgId, 'cash_cover', 0, 5, existing?.request_id]);
    check('the same request id cannot cover twice, even straight into the table', e4?.constraint === 'wallet_one_cover_per_request', e4?.message);
  });

  await act('Act 9 — the books still add up, and the cash is handed back', async () => {
    check('the cached balance is the sum of the ledger', (await cachedBalance(josephId)) === (await sumLedger(josephId)), `${await cachedBalance(josephId)} vs ${await sumLedger(josephId)}`);
    const w = await me();
    check('account = balance + cash owed, the same figure the manager sees', w.account_ugx === w.balance_ugx + w.owes_ugx);

    // Hand the cash this test added (less what was covered) back through the manager's own endpoint.
    const stillAdded = w.owes_ugx - owes0;
    if (stillAdded > 0) {
      const h = await call('POST', `/wallet/${josephId}/cash-handover`, { amount_ugx: stillAdded, note: 'cash rules test: put back' }, grace);
      check('the test cash is handed back', h.status === 200 && h.body?.data?.owes_ugx === owes0, JSON.stringify(h.body));
    }
    check('still balanced after the hand-back', (await cachedBalance(josephId)) === (await sumLedger(josephId)));

    const back = await setCfg({
      enabled: originalCfg.enabled, fee_ugx: originalCfg.fee_ugx, min_ugx: originalCfg.min_ugx,
      other_daily_limit_ugx: originalCfg.other_daily_limit_ugx, cash_hold_limit_ugx: originalCfg.cash_hold_limit_ugx ?? LIMIT,
    });
    check('settings restored', back.status === 200);
  });

  await pool.end();
  console.log(`\n=== CASH RULES: ${pass} passed, ${failCount} failed ===`);
  if (failCount) { console.log('\nFailures:\n - ' + failures.join('\n - ')); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
