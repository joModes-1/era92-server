/**
 * V2 Phase 6 — a worker withdraws from their account.
 *
 *   TEST_BASE=http://localhost:3457/api/v1 npx ts-node -r tsconfig-paths/register tests/v2-withdrawals-test.ts
 *
 * The API under test must run with TEST_MODE=true (codes come back in the
 * response) and WITHDRAW_PROVIDER=fake (nothing real is ever sent). The fake
 * is steered by the last four digits of the number: 0000 is declined, 1111
 * stays pending until checked, 2222 is unreachable, anything else is sent.
 *
 * Proves, through the HTTP API plus direct database reconciliation:
 *   - the wallet tells the app what the Withdraw button needs (fee, smallest,
 *     most, the worker's own number);
 *   - to their own number it is one step; the amount AND the fee leave the
 *     account as two ledger rows, and "lifetime withdrawn" counts the amount;
 *   - the same request id twice is one withdrawal, debited once;
 *   - below the smallest, or more than the account holds (fee included), is
 *     refused and nothing moves;
 *   - another person's number needs a code, which is good for that number
 *     and that amount only, and is used up by one withdrawal; the daily limit
 *     on other numbers holds and a limit of 0 switches them off;
 *   - a declined payout puts the amount and the fee back, once;
 *   - a payout that stays pending keeps the money debited, shows as in
 *     flight, and the sweeper (or the provider's webhook) settles it;
 *   - an unreachable provider is NEVER a refund — the money stays debited;
 *   - two withdrawals started together can't spend the same shillings;
 *   - the owner's settings: who can read/write them, validation, "off";
 *   - every wallet balance equals the sum of its ledger.
 *
 * Re-runnable: works on balance deltas and restores the settings it changes.
 */

process.env.WITHDRAW_PROVIDER = 'fake'; // for the in-process sweeper below

import dotenv from 'dotenv';
import path from 'path';
import { Pool } from 'pg';
import { signInAs, signInByPhone } from './helpers/auth';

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
const rid = () => `t${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const OTHER_OK = '0772000111';      // MTN, ends 0111 → sent
const OTHER_DECLINED = '0772000000'; // ends 0000 → declined
const OTHER_PENDING = '0772001111';  // ends 1111 → pending
const OTHER_DOWN = '0772002222';     // ends 2222 → unreachable

async function main() {
  console.log('V2 PHASE 6 — withdrawals, against ' + BASE);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  let orgadmin = '', grace = '', joseph = '', musa = '', client = '';
  let josephId = '', musaId = '';
  let originalCfg: any = null;
  const FEE = 1000, MIN = 5000;

  const wallet = async (t = joseph) => (await call('GET', '/wallet/me', undefined, t)).body?.data;
  const sentTo = (phone: string) => '+256' + phone.replace(/^0/, '');

  /** Tops the account up through the owner's own adjustment, so a test starts with money. */
  async function fund(staffId: string, amount: number) {
    const r = await call('POST', `/wallet/${staffId}/adjust`, { amount_ugx: amount, reason: 'withdrawal test funds' }, orgadmin);
    if (r.status !== 200) throw new Error('could not fund: ' + JSON.stringify(r.body));
  }
  /** Asks for a code for another number, returns it. */
  async function codeFor(phone: string, amount: number, token = joseph): Promise<string> {
    const r = await call('POST', '/wallet/withdraw/code', { amount_ugx: amount, phone }, token);
    if (r.status !== 200) throw new Error('code refused: ' + JSON.stringify(r.body));
    return r.body.data.otp_code;
  }
  const setCfg = (patch: Record<string, unknown>) => call('PUT', '/settings/withdrawals', patch, orgadmin);

  await act('Act 1 — setup', async () => {
    orgadmin = await signInAs('orgadmin');
    grace = await signInAs('grace');
    joseph = await signInAs('joseph');
    musa = await signInAs('musa');
    client = await signInByPhone('+2567' + String(Date.now()).slice(-8));
    josephId = (await call('GET', '/me', undefined, joseph)).body?.data?.id;
    musaId = (await call('GET', '/me', undefined, musa)).body?.data?.id;
    check('tokens acquired', !!josephId && !!musaId && !!orgadmin && !!grace && !!client);

    const closed = (await wallet())?.withdraw;
    if (closed?.closed_because === 'not_set_up') {
      throw new Error('the API under test has no payout provider: start it with TEST_MODE=true and WITHDRAW_PROVIDER=fake');
    }

    originalCfg = (await call('GET', '/settings/withdrawals', undefined, orgadmin)).body?.data;
    const put = await setCfg({ enabled: true, fee_ugx: FEE, min_ugx: MIN, other_daily_limit_ugx: 300000 });
    check('settings saved', put.status === 200 && put.body?.data?.fee_ugx === FEE && put.body?.data?.min_ugx === MIN, JSON.stringify(put.body));
    await fund(josephId, 200000);
  });

  await act('Act 2 — what the Withdraw button is told', async () => {
    const w = await wallet();
    const o = w?.withdraw;
    check('withdraw block is on /wallet/me', !!o, JSON.stringify(w).slice(0, 200));
    check('open, with the fee and the smallest', o?.open === true && o.closed_because === null && o.fee_ugx === FEE && o.min_ugx === MIN, JSON.stringify(o));
    check('most that can go out = account less the fee', o?.max_ugx === Math.max(0, w.available_ugx - FEE), `${o?.max_ugx} vs ${w.available_ugx}`);
    check('own number is shown', o?.own_phone === '+256700200003' && o?.own_phone_display === '070 020 0003' && o?.own_network === 'airtel', JSON.stringify(o));
    check('limit on other numbers is shown', o?.other_daily_limit_ugx === 300000 && o?.other_remaining_today_ugx <= 300000);
  });

  await act('Act 3 — to their own number: one step', async () => {
    const before = await wallet();
    const id = rid();
    const r = await call('POST', '/wallet/withdraw', { amount_ugx: 20000, request_id: id }, joseph);
    check('withdrawal accepted and sent', r.status === 200 && r.body?.data?.withdrawal?.status === 'succeeded', JSON.stringify(r.body));
    const wd = r.body?.data?.withdrawal;
    check('it reads back the amount, fee, number and that it is their own',
      wd?.amount_ugx === 20000 && wd?.fee_ugx === FEE && wd?.phone === '+256700200003' && wd?.to_self === true && wd?.network === 'airtel', JSON.stringify(wd));
    check('provider reference is not exposed', !('provider_ref' in wd) && !('reference' in wd));
    const after = await wallet();
    check('balance fell by amount + fee', before.balance_ugx - after.balance_ugx === 20000 + FEE, `${before.balance_ugx} → ${after.balance_ugx}`);
    check('the response carries the new wallet', r.body?.data?.wallet?.balance_ugx === after.balance_ugx);
    check('lifetime withdrawn counts the amount, not the fee', after.lifetime_withdrawn_ugx - before.lifetime_withdrawn_ugx === 20000);
    const rows = after.ledger.filter((l: any) => l.kind === 'withdrawal' || l.kind === 'withdrawal_fee').slice(0, 2);
    check('two ledger rows: the amount and the fee',
      rows.some((l: any) => l.kind === 'withdrawal' && l.amount_ugx === -20000) && rows.some((l: any) => l.kind === 'withdrawal_fee' && l.amount_ugx === -FEE), JSON.stringify(rows));
    check('the ledger says where it went', rows.every((l: any) => l.withdrawal_phone_display === '070 020 0003'), JSON.stringify(rows));
    check('in flight is empty once sent', after.withdraw.in_flight_ugx === 0);

    // The same request again: the same withdrawal, no second debit.
    const again = await call('POST', '/wallet/withdraw', { amount_ugx: 20000, request_id: id }, joseph);
    check('same request id → same withdrawal', again.status === 200 && again.body?.data?.withdrawal?.id === wd.id, JSON.stringify(again.body));
    const afterAgain = await wallet();
    check('…and no second debit', afterAgain.balance_ugx === after.balance_ugx);
  });

  await act('Act 4 — refused, and nothing moves', async () => {
    const before = await wallet();
    const small = await call('POST', '/wallet/withdraw', { amount_ugx: MIN - 1, request_id: rid() }, joseph);
    check('below the smallest → BELOW_MINIMUM', small.status === 422 && small.body?.error?.code === 'BELOW_MINIMUM', JSON.stringify(small.body));
    const tooMuch = await call('POST', '/wallet/withdraw', { amount_ugx: before.available_ugx - FEE + 1, request_id: rid() }, joseph);
    check('more than the account holds less the fee → INSUFFICIENT_FUNDS', tooMuch.status === 422 && tooMuch.body?.error?.code === 'INSUFFICIENT_FUNDS', JSON.stringify(tooMuch.body));
    const exact = await call('POST', '/wallet/withdraw', { amount_ugx: 0, request_id: rid() }, joseph);
    check('zero is a validation error', exact.status === 400);
    const noId = await call('POST', '/wallet/withdraw', { amount_ugx: 6000 }, joseph);
    check('no request id is a validation error', noId.status === 400);
    const badPhone = await call('POST', '/wallet/withdraw', { amount_ugx: 6000, phone: '12345', request_id: rid() }, joseph);
    check('a bad number is refused', badPhone.status === 400 || badPhone.status === 422, JSON.stringify(badPhone.body));
    const otherNet = await call('POST', '/wallet/withdraw', { amount_ugx: 6000, phone: '0712345678', request_id: rid() }, joseph);
    check('a number on neither MTN nor Airtel → UNSUPPORTED_NETWORK', otherNet.status === 422 && otherNet.body?.error?.code === 'UNSUPPORTED_NETWORK', JSON.stringify(otherNet.body));
    const after = await wallet();
    check('balance untouched by all of it', after.balance_ugx === before.balance_ugx && after.ledger.length === before.ledger.length);
  });

  await act('Act 5 — another person\'s number: preview, code, send', async () => {
    const pv = await call('POST', '/wallet/withdraw/preview', { phone: OTHER_OK }, joseph);
    check('preview names the network and says a code is needed', pv.status === 200 && pv.body?.data?.network === 'mtn' && pv.body?.data?.needs_code === true && pv.body?.data?.to_self === false && pv.body?.data?.phone_display === '077 200 0111', JSON.stringify(pv.body));
    const own = await call('POST', '/wallet/withdraw/preview', { phone: '0700200003' }, joseph);
    check('preview of their own number: no code, their own name', own.body?.data?.to_self === true && own.body?.data?.needs_code === false && !!own.body?.data?.name, JSON.stringify(own.body));

    const before = await wallet();
    const noCode = await call('POST', '/wallet/withdraw', { amount_ugx: 10000, phone: OTHER_OK, request_id: rid() }, joseph);
    check('no code → CODE_REQUIRED', noCode.status === 400 && noCode.body?.error?.code === 'CODE_REQUIRED', JSON.stringify(noCode.body));

    const own2 = await call('POST', '/wallet/withdraw/code', { amount_ugx: 10000, phone: '0700200003' }, joseph);
    check('no code is needed for their own number', own2.status === 400 && own2.body?.error?.code === 'NO_CODE_NEEDED');

    const code = await codeFor(OTHER_OK, 10000);
    check('a 4-digit code comes back (test mode)', /^\d{4}$/.test(code));
    const wrong = await call('POST', '/wallet/withdraw', { amount_ugx: 10000, phone: OTHER_OK, code: code === '0000' ? '1111' : '0000', request_id: rid() }, joseph);
    check('wrong code → CODE_INVALID', wrong.status === 400 && wrong.body?.error?.code === 'CODE_INVALID', JSON.stringify(wrong.body));

    const otherAmount = await call('POST', '/wallet/withdraw', { amount_ugx: 11000, phone: OTHER_OK, code, request_id: rid() }, joseph);
    check('the code is for that amount only', otherAmount.status === 400 && otherAmount.body?.error?.code === 'CODE_NOT_FOUND', JSON.stringify(otherAmount.body));
    const otherNumber = await call('POST', '/wallet/withdraw', { amount_ugx: 10000, phone: '0772000222', code, request_id: rid() }, joseph);
    check('…and for that number only', otherNumber.status === 400 && otherNumber.body?.error?.code === 'CODE_NOT_FOUND', JSON.stringify(otherNumber.body));
    const mid = await wallet();
    check('refusals moved nothing', mid.balance_ugx === before.balance_ugx);

    const ok = await call('POST', '/wallet/withdraw', { amount_ugx: 10000, phone: OTHER_OK, code, request_id: rid() }, joseph);
    check('right code → sent', ok.status === 200 && ok.body?.data?.withdrawal?.status === 'succeeded' && ok.body.data.withdrawal.to_self === false, JSON.stringify(ok.body));
    const after = await wallet();
    check('balance fell by amount + fee', before.balance_ugx - after.balance_ugx === 10000 + FEE);
    const used = await call('POST', '/wallet/withdraw', { amount_ugx: 10000, phone: OTHER_OK, code, request_id: rid() }, joseph);
    check('a code works once', used.status === 400 && used.body?.error?.code === 'CODE_NOT_FOUND', JSON.stringify(used.body));
    check('remaining limit on other numbers fell by the amount',
      after.withdraw.other_remaining_today_ugx === before.withdraw.other_remaining_today_ugx - 10000, `${before.withdraw.other_remaining_today_ugx} → ${after.withdraw.other_remaining_today_ugx}`);
  });

  await act('Act 6 — the daily limit on other numbers', async () => {
    const w = await wallet();
    const room = w.withdraw.other_remaining_today_ugx;
    // Squeeze the limit so only 6,000 more fits today.
    const used = 300000 - room;
    await setCfg({ other_daily_limit_ugx: used + 6000 });
    const before = await wallet();
    const code = await codeFor(OTHER_OK, 7000);
    const over = await call('POST', '/wallet/withdraw', { amount_ugx: 7000, phone: OTHER_OK, code, request_id: rid() }, joseph);
    check('over the limit → DAILY_LIMIT, says what is left', over.status === 422 && over.body?.error?.code === 'DAILY_LIMIT' && over.body.error.details?.remaining_ugx === 6000, JSON.stringify(over.body));
    const fits = await codeFor(OTHER_OK, 6000);
    const ok = await call('POST', '/wallet/withdraw', { amount_ugx: 6000, phone: OTHER_OK, code: fits, request_id: rid() }, joseph);
    check('exactly what is left goes through', ok.status === 200 && ok.body?.data?.withdrawal?.status === 'succeeded', JSON.stringify(ok.body));
    const to_self = await call('POST', '/wallet/withdraw', { amount_ugx: 6000, request_id: rid() }, joseph);
    check('their own number has no daily limit', to_self.status === 200 && to_self.body?.data?.withdrawal?.status === 'succeeded', JSON.stringify(to_self.body));

    await setCfg({ other_daily_limit_ugx: 0 });
    const codeOff = await codeFor(OTHER_OK, 6000);
    const off = await call('POST', '/wallet/withdraw', { amount_ugx: 6000, phone: OTHER_OK, code: codeOff, request_id: rid() }, joseph);
    check('limit 0 → other numbers are off', off.status === 403 && off.body?.error?.code === 'OTHER_NUMBERS_OFF', JSON.stringify(off.body));
    await setCfg({ other_daily_limit_ugx: 300000 });
    const after = await wallet();
    check('only the two that went through moved money', before.balance_ugx - after.balance_ugx === (6000 + FEE) * 2, `${before.balance_ugx} → ${after.balance_ugx}`);
  });

  await act('Act 7 — a declined payout is put back, once', async () => {
    const before = await wallet();
    const code = await codeFor(OTHER_DECLINED, 8000);
    const r = await call('POST', '/wallet/withdraw', { amount_ugx: 8000, phone: OTHER_DECLINED, code, request_id: rid() }, joseph);
    check('the answer is "failed"', r.status === 200 && r.body?.data?.withdrawal?.status === 'failed', JSON.stringify(r.body));
    const after = await wallet();
    check('balance is back where it was (amount and fee)', after.balance_ugx === before.balance_ugx, `${before.balance_ugx} → ${after.balance_ugx}`);
    check('lifetime withdrawn did not move', after.lifetime_withdrawn_ugx === before.lifetime_withdrawn_ugx);
    const rev = after.ledger.find((l: any) => l.kind === 'withdrawal_reversal');
    check('one reversal row returns amount + fee', rev?.amount_ugx === 8000 + FEE, JSON.stringify(rev));
    check('a declined one does not count toward the daily limit', after.withdraw.other_remaining_today_ugx === before.withdraw.other_remaining_today_ugx);
    check('the provider\'s error text is not shown to the worker', !JSON.stringify(r.body).toLowerCase().includes('declined by the test'));
    const rows = await pool.query(`SELECT count(*)::int AS n FROM wallet_ledger WHERE withdrawal_id = $1 AND kind = 'withdrawal_reversal'`, [r.body.data.withdrawal.id]);
    check('exactly one reversal in the database', rows.rows[0].n === 1);
  });

  await act('Act 8 — a payout that stays pending, then settles', async () => {
    const before = await wallet();
    const code = await codeFor(OTHER_PENDING, 9000);
    const r = await call('POST', '/wallet/withdraw', { amount_ugx: 9000, phone: OTHER_PENDING, code, request_id: rid() }, joseph);
    const wd = r.body?.data?.withdrawal;
    check('still processing', r.status === 200 && wd?.status === 'processing', JSON.stringify(r.body));
    const mid = await wallet();
    check('the money is already off the account', before.balance_ugx - mid.balance_ugx === 9000 + FEE);
    check('and shown as in flight', mid.withdraw.in_flight_ugx === 9000 + FEE, JSON.stringify(mid.withdraw));

    // The sweeper only looks at ones older than 20 seconds: age this one.
    await pool.query(`UPDATE wallet_withdrawals SET created_at = now() - interval '2 minutes' WHERE id = $1`, [wd.id]);
    const { resolveOpenWithdrawals } = await import('@/modules/wallet/withdrawals');
    await resolveOpenWithdrawals();
    const after = await wallet();
    const row = (await pool.query(`SELECT status, finished_at FROM wallet_withdrawals WHERE id = $1`, [wd.id])).rows[0];
    check('the sweeper settles it as sent', row.status === 'succeeded' && !!row.finished_at, JSON.stringify(row));
    check('balance unchanged by settling', after.balance_ugx === mid.balance_ugx && after.withdraw.in_flight_ugx === 0);

    // A second pending one, settled by the provider's webhook instead.
    const code2 = await codeFor(OTHER_PENDING, 9500);
    const r2 = await call('POST', '/wallet/withdraw', { amount_ugx: 9500, phone: OTHER_PENDING, code: code2, request_id: rid() }, joseph);
    const wd2 = r2.body?.data?.withdrawal;
    const ref = (await pool.query(`SELECT provider_ref FROM wallet_withdrawals WHERE id = $1`, [wd2.id])).rows[0].provider_ref;
    check('the provider\'s id was kept', !!ref);
    const hook = await fetch(BASE + '/payments/webhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'transfer.disburse', id: 'wbk_test', data: { id: ref } }),
    });
    const row2 = (await pool.query(`SELECT status FROM wallet_withdrawals WHERE id = $1`, [wd2.id])).rows[0];
    check('the webhook gets a 200 and settles it', hook.status === 200 && row2.status === 'succeeded', `${hook.status} ${row2.status}`);
  });

  await act('Act 9 — an unreachable provider is never a refund', async () => {
    const before = await wallet();
    const code = await codeFor(OTHER_DOWN, 7000);
    const r = await call('POST', '/wallet/withdraw', { amount_ugx: 7000, phone: OTHER_DOWN, code, request_id: rid() }, joseph);
    const wd = r.body?.data?.withdrawal;
    check('answered as processing, not failed', r.status === 200 && wd?.status === 'processing', JSON.stringify(r.body));
    await pool.query(`UPDATE wallet_withdrawals SET created_at = now() - interval '2 minutes' WHERE id = $1`, [wd.id]);
    const { resolveOpenWithdrawals, settle } = await import('@/modules/wallet/withdrawals');
    await resolveOpenWithdrawals();
    const mid = await wallet();
    const row = (await pool.query(`SELECT status, attempts FROM wallet_withdrawals WHERE id = $1`, [wd.id])).rows[0];
    check('still processing after the sweeper tried again', row.status === 'processing' && row.attempts >= 2, JSON.stringify(row));
    check('the money stays off the account', before.balance_ugx - mid.balance_ugx === 7000 + FEE);
    // Once someone finds out it never left, the same rule puts it back — once.
    await settle(wd.id, { state: 'failed', providerRef: null, failureReason: 'confirmed not sent' });
    await settle(wd.id, { state: 'failed', providerRef: null, failureReason: 'confirmed not sent' });
    const after = await wallet();
    check('a confirmed failure puts it back, a repeat changes nothing', after.balance_ugx === before.balance_ugx, `${before.balance_ugx} → ${after.balance_ugx}`);
    await settle(wd.id, { state: 'succeeded', providerRef: 'x', failureReason: null });
    check('a settled withdrawal cannot be settled the other way', (await wallet()).balance_ugx === before.balance_ugx);
  });

  await act('Act 10 — two at once cannot spend the same money', async () => {
    const w = await wallet();
    const half = Math.floor((w.withdraw.max_ugx * 6) / 10);
    const [a, b] = await Promise.all([
      call('POST', '/wallet/withdraw', { amount_ugx: half, request_id: rid() }, joseph),
      call('POST', '/wallet/withdraw', { amount_ugx: half, request_id: rid() }, joseph),
    ]);
    const okCount = [a, b].filter((x) => x.status === 200).length;
    check('exactly one goes through', okCount === 1, `${a.status} ${b.status}`);
    const loser = [a, b].find((x) => x.status !== 200);
    check('the other is told it is too much', loser?.body?.error?.code === 'INSUFFICIENT_FUNDS', JSON.stringify(loser?.body));
    const after = await wallet();
    check('the account is not overdrawn', after.account_ugx >= 0, String(after.account_ugx));

    // The same request id sent twice at once is still one withdrawal.
    await fund(josephId, 100000);
    const same = rid();
    const [c, d] = await Promise.all([
      call('POST', '/wallet/withdraw', { amount_ugx: 6000, request_id: same }, joseph),
      call('POST', '/wallet/withdraw', { amount_ugx: 6000, request_id: same }, joseph),
    ]);
    check('both answers are the same withdrawal', c.body?.data?.withdrawal?.id === d.body?.data?.withdrawal?.id && c.status === 200 && d.status === 200, JSON.stringify([c.body, d.body]).slice(0, 300));
    const n = await pool.query(`SELECT count(*)::int AS n FROM wallet_withdrawals WHERE staff_id = $1 AND request_id = $2`, [josephId, same]);
    check('one row in the database', n.rows[0].n === 1);
  });

  await act('Act 11 — who may do what', async () => {
    check('no token → 401', (await call('POST', '/wallet/withdraw', { amount_ugx: 6000, request_id: rid() })).status === 401);
    check('a client may not withdraw', (await call('POST', '/wallet/withdraw', { amount_ugx: 6000, request_id: rid() }, client)).status === 403);
    check('a client may not preview', (await call('POST', '/wallet/withdraw/preview', { phone: OTHER_OK }, client)).status === 403);
    check('a worker may not change the settings', (await call('PUT', '/settings/withdrawals', { fee_ugx: 0 }, joseph)).status === 403);
    check('a manager may not change the settings', (await call('PUT', '/settings/withdrawals', { fee_ugx: 0 }, grace)).status === 403);
    check('a manager may read them', (await call('GET', '/settings/withdrawals', undefined, grace)).status === 200);
    check('a worker may not read them', (await call('GET', '/settings/withdrawals', undefined, joseph)).status === 403);
    check('negative fee is a validation error', (await setCfg({ fee_ugx: -1 })).status === 400);
    check('a smallest of 0 is a validation error', (await setCfg({ min_ugx: 0 })).status === 400);
    // One worker cannot see or spend another's withdrawals.
    const mine = await call('POST', '/wallet/withdraw', { amount_ugx: 6000, request_id: 'shared-request-id-1' }, joseph);
    await fund(musaId, 50000);
    const theirs = await call('POST', '/wallet/withdraw', { amount_ugx: 6000, request_id: 'shared-request-id-1' }, musa);
    check('the same request id from two workers is two withdrawals',
      mine.body?.data?.withdrawal?.id && theirs.body?.data?.withdrawal?.id && mine.body.data.withdrawal.id !== theirs.body.data.withdrawal.id, JSON.stringify([mine.body, theirs.body]).slice(0, 300));
    check('and goes to each worker\'s own number', mine.body?.data?.withdrawal?.phone === '+256700200003' && theirs.body?.data?.withdrawal?.phone === '+256700200004');
  });

  await act('Act 12 — switched off, and not set up', async () => {
    await setCfg({ enabled: false });
    const o = (await wallet()).withdraw;
    check('the app is told it is switched off', o.open === false && o.closed_because === 'switched_off', JSON.stringify(o));
    const before = await wallet();
    const r = await call('POST', '/wallet/withdraw', { amount_ugx: 6000, request_id: rid() }, joseph);
    check('a withdrawal is refused (WITHDRAWALS_OFF)', r.status === 403 && r.body?.error?.code === 'WITHDRAWALS_OFF', JSON.stringify(r.body));
    check('nothing moved', (await wallet()).balance_ugx === before.balance_ugx);
    await setCfg({ enabled: true });
    check('back on', (await wallet()).withdraw.open === true);
  });

  await act('Act 13 — the books', async () => {
    for (const id of [josephId, musaId]) {
      const r = await pool.query(
        `SELECT wa.balance_ugx AS cached, COALESCE((SELECT SUM(amount_ugx) FROM wallet_ledger WHERE staff_id = wa.staff_id), 0) AS ledger,
                wa.lifetime_withdrawn_ugx AS lifetime
           FROM wallet_accounts wa WHERE wa.staff_id = $1`, [id]);
      check('balance equals the sum of its ledger', Number(r.rows[0].cached) === Number(r.rows[0].ledger), JSON.stringify(r.rows[0]));
      const sent = await pool.query(
        `SELECT COALESCE(SUM(amount_ugx) FILTER (WHERE status <> 'failed'), 0) AS sent FROM wallet_withdrawals WHERE staff_id = $1`, [id]);
      check('lifetime withdrawn equals what was not returned', Number(r.rows[0].lifetime) === Number(sent.rows[0].sent), `${r.rows[0].lifetime} vs ${sent.rows[0].sent}`);
    }
    const dup = await pool.query(
      `SELECT withdrawal_id, kind, count(*)::int AS n FROM wallet_ledger WHERE withdrawal_id IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1`);
    check('no withdrawal is debited or reversed twice', dup.rows.length === 0, JSON.stringify(dup.rows));
    const stuck = await pool.query(`SELECT count(*)::int AS n FROM wallet_withdrawals WHERE status = 'processing' AND staff_id = ANY($1)`, [[josephId, musaId]]);
    check('nothing left processing from this suite', stuck.rows[0].n === 0, String(stuck.rows[0].n));
  });

  // Put the owner's settings back as they were.
  if (originalCfg) await setCfg(originalCfg);
  await pool.end();

  console.log(`\n${pass} passed, ${failCount} failed`);
  if (failures.length) { console.log('\nFailures:'); failures.forEach((f) => console.log(' - ' + f)); }
  process.exit(failCount ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
