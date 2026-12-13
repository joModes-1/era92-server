/**
 * The payout-balance check — does the Flutterwave balance cover what workers
 * are owed (modules/wallet/payoutBalance).
 *
 *   npx ts-node -r tsconfig-paths/register tests/payout-balance-test.ts
 *
 * Needs only the database (no API server). It never touches Flutterwave: the
 * balance is a stand-in the test hands over, and SMS is replaced by a recorder
 * (TEST_MODE is also on, so a real one could not go out). Everything it writes
 * happens inside one transaction that is rolled back at the end, so the
 * database is left exactly as it was.
 *
 * Proves:
 *   - the verdict rules: short / low / ok / unknown, and "nobody owed = ok";
 *   - when the platform admins are told: a new problem, a worse one, and a
 *     once-a-day reminder — but not every check;
 *   - "owed" follows the workers' accounts to the shilling (a credit moves it
 *     by exactly that), and a payout on its way counts as still to leave;
 *   - a balance that cannot be read is 'unknown' — never zero — a refusal is
 *     not retried and a hiccup is retried once;
 *   - the text of the alerts.
 */

process.env.TEST_MODE = 'true';
process.env.TEST_MODE_SCOPE = 'all';

import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../.env') });

let pass = 0;
let failCount = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail: unknown = '') {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { failCount++; failures.push(name + (detail !== '' ? ' — ' + JSON.stringify(detail) : '')); console.log('  ✗ ' + name + (detail !== '' ? ' — ' + JSON.stringify(detail) : '')); }
}

async function main() {
  const pb = await import('@/modules/wallet/payoutBalance');
  const wallet = await import('@/modules/wallet');
  const sms = await import('@/utils/sms');
  const { getPool } = await import('@/db');
  const { getEnv } = await import('@/config');

  // ─── Pure rules ───────────────────────────────────────────────────────────
  console.log('\nThe verdict');
  const c = (balanceUgx: number | null, neededUgx: number, bufferUgx = 100_000) => pb.classify({ balanceUgx, neededUgx, bufferUgx });
  check('a balance that cannot be read is unknown, even with nothing owed', c(null, 0) === 'unknown' && c(null, 500) === 'unknown');
  check('less than owed is short', c(299_999, 300_000) === 'short');
  check('a balance of nothing with money owed is short', c(0, 1) === 'short');
  check('exactly what is owed is low (nothing to spare)', c(300_000, 300_000) === 'low');
  check('covered by less than the buffer is low', c(399_999, 300_000) === 'low');
  check('covered by exactly the buffer is ok', c(400_000, 300_000) === 'ok');
  check('a buffer of 0 never says low', c(300_000, 300_000, 0) === 'ok');
  check('nobody owed anything is ok, even with an empty balance', c(0, 0) === 'ok');

  console.log('\nWho is told, and when');
  const T0 = new Date('2026-12-13T07:00:00Z');
  const hours = (h: number) => new Date(T0.getTime() + h * 3600_000);
  const told = (status: 'low' | 'short' | 'unknown', at = T0) => ({ status, at });
  check('ok never alerts', !pb.shouldAlert('ok', 'short', told('short'), T0));
  check('the first problem ever is told', pb.shouldAlert('short', null, null, T0));
  check('a problem right after an ok check is told', pb.shouldAlert('low', 'ok', told('short', hours(-1)), T0));
  check('the same problem an hour later is not told again', !pb.shouldAlert('short', 'short', told('short'), hours(1)));
  check('a problem that gets worse is told at once', pb.shouldAlert('short', 'low', told('low'), hours(1)));
  check('a problem that eases is not told', !pb.shouldAlert('low', 'short', told('short'), hours(1)));
  check('a problem that carries on is reminded after a day', pb.shouldAlert('short', 'short', told('short'), hours(24)));
  check('…but not at 23 hours', !pb.shouldAlert('short', 'short', told('short'), hours(23)));
  check('a problem with no record of telling anyone is told', pb.shouldAlert('low', 'low', null, T0));

  console.log('\nThe words');
  const shortMsg = pb.alertMessage({ status: 'short', balance_ugx: 120_000, needed_ugx: 340_000, spare_ugx: -220_000, error: null });
  check('short says the balance, the gap and what is owed', /120,000/.test(shortMsg) && /220,000 SHORT/.test(shortMsg) && /340,000/.test(shortMsg), shortMsg);
  const lowMsg = pb.alertMessage({ status: 'low', balance_ugx: 400_000, needed_ugx: 350_000, spare_ugx: 50_000, error: null });
  check('low says what is to spare', /400,000/.test(lowMsg) && /50,000 to spare/.test(lowMsg), lowMsg);
  const unknownMsg = pb.alertMessage({ status: 'unknown', balance_ugx: null, needed_ugx: 340_000, spare_ugx: null, error: 'Flutterwave /wallets/balances/UGX failed (400): Please enable IP Whitelisting' });
  check('unknown says why and what is owed', /IP Whitelisting/.test(unknownMsg) && /340,000/.test(unknownMsg), unknownMsg);

  // ─── Against the database, inside a transaction that is rolled back ───────
  const pool = getPool();
  const client = await pool.connect();
  const sent: Array<{ to: string; text: string }> = [];
  (sms as any).sendSms = async (to: string, text: string) => { sent.push({ to, text }); return { sent: true }; };

  try {
    await client.query('BEGIN');
    const checksBefore = Number((await pool.query(`SELECT count(*)::int AS n FROM payout_balance_checks`)).rows[0].n);
    await client.query(`DELETE FROM payout_balance_checks`); // a clean slate, inside this transaction only

    const admins = Number((await client.query(`SELECT count(*)::int AS n FROM platform_admins WHERE status = 'active' AND phone IS NOT NULL`)).rows[0].n);
    check('there is a platform admin with a phone to alert (seed data)', admins >= 1, admins);

    console.log('\nWhat is owed follows the workers\' accounts');
    // A worker whose account is not held down at zero by cash they owe, so a
    // credit moves what they could withdraw by exactly that much.
    const workers = (await client.query(`SELECT id, org_id FROM staff_users WHERE role = 'worker' AND status = 'active' ORDER BY created_at`)).rows;
    let w: { id: string; org_id: string } | null = null;
    let wAvailableBefore = 0;
    for (const cand of workers) {
      const acct = await wallet.getAccount(client, cand.id, cand.org_id);
      const cash = await wallet.cashOwed(client, cand.id);
      if (acct.balance_ugx + cash >= 0) { w = cand; wAvailableBefore = wallet.availableFor(acct.balance_ugx, cash); break; }
    }
    check('there is a worker to move money for', w !== null);
    if (!w) throw new Error('no usable worker in the seed data');

    const before = await pb.owedToWorkers(client);
    await wallet.post(client, { staffId: w.id, orgId: w.org_id, kind: 'adjust', amountUgx: 1_000_000, reason: 'payout-balance test' });
    const after = await pb.owedToWorkers(client);
    check('a 1,000,000 credit moves what is owed by exactly 1,000,000', after.owedUgx - before.owedUgx === 1_000_000, { before, after });
    check('…and counts the worker once', after.workers - before.workers === (wAvailableBefore > 0 ? 0 : 1), { before, after });

    await wallet.post(client, { staffId: w.id, orgId: w.org_id, kind: 'adjust', amountUgx: -400_000, reason: 'payout-balance test' });
    const after2 = await pb.owedToWorkers(client);
    check('taking 400,000 back moves it by exactly 400,000', after.owedUgx - after2.owedUgx === 400_000, { after, after2 });

    console.log('\nA payout on its way is still to leave');
    const inFlight0 = await pb.inFlightUgx(client);
    const mk = (status: string, amount: number) => client.query(
      `INSERT INTO wallet_withdrawals (org_id, staff_id, amount_ugx, fee_ugx, phone, network, to_self, status, provider, reference, request_id)
       VALUES ($1,$2,$3,1000,'+256700000000','mtn',false,$4,'flutterwave',$5,$6)`,
      [w!.org_id, w!.id, amount, status, `PBT-${status}-${Math.random().toString(36).slice(2, 10)}`, `pbt-${Math.random().toString(36).slice(2)}`]
    );
    await mk('processing', 40_000);
    await mk('succeeded', 7_000);
    await mk('failed', 9_000);
    const inFlight1 = await pb.inFlightUgx(client);
    check('only the one still processing counts, by its amount (the fee stays with us)', inFlight1 - inFlight0 === 40_000, { inFlight0, inFlight1 });

    // ─── Whole checks ───────────────────────────────────────────────────────
    console.log('\nA whole check');
    const buffer = getEnv().PAYOUT_BALANCE_BUFFER_UGX;
    const now = await pb.owedToWorkers(client);
    const needed = now.owedUgx + inFlight1;
    const reader = (n: number) => pb.setBalanceReader(async () => n);

    reader(needed - 1);
    const s1 = await pb.runPayoutBalanceCheck('manual', client);
    check('one shilling short is short', s1.status === 'short' && s1.spare_ugx === -1, s1);
    check('it reports both sides and what the balance has to cover', s1.balance_ugx === needed - 1 && s1.owed_ugx === now.owedUgx && s1.in_flight_ugx === inFlight1 && s1.needed_ugx === needed, s1);
    check('the first problem told every admin with a phone, once', sent.length === admins && s1.alerted === true, { sent: sent.length, admins, alerted: s1.alerted });
    check('the alert names the amounts', /SHORT/.test(sent[0]?.text ?? '') && (sent[0]?.text ?? '').includes(needed.toLocaleString('en-US')), sent[0]?.text);

    sent.length = 0;
    reader(needed - 1);
    const s2 = await pb.runPayoutBalanceCheck('manual', client);
    check('the same problem a moment later says nothing new', s2.status === 'short' && sent.length === 0 && s2.alerted === false, { sent: sent.length, s2 });

    reader(needed + buffer);
    const s3 = await pb.runPayoutBalanceCheck('daily', client);
    check('with the buffer to spare it is ok', s3.status === 'ok' && s3.spare_ugx === buffer && sent.length === 0, s3);

    reader(needed + buffer - 1);
    const s4 = await pb.runPayoutBalanceCheck('daily', client);
    check('one shilling under the buffer is low, and a new problem after an ok is told', s4.status === 'low' && sent.length === admins && /to spare/.test(sent[0]?.text ?? ''), { s4, sent: sent.length });

    sent.length = 0;
    reader(needed - 5);
    const s5 = await pb.runPayoutBalanceCheck('daily', client);
    check('low getting worse (short) is told at once', s5.status === 'short' && sent.length === admins, { s5, sent: sent.length });

    // ─── A balance that cannot be read ──────────────────────────────────────
    console.log('\nA balance that cannot be read');
    sent.length = 0;
    let calls = 0;
    pb.setBalanceReader(async () => { calls++; const e: any = new Error('Flutterwave /wallets/balances/UGX failed (400): Please enable IP Whitelisting to access this service'); e.rejected = true; throw e; });
    const s6 = await pb.runPayoutBalanceCheck('manual', client);
    check('a refusal is unknown, with no balance, and the reason kept', s6.status === 'unknown' && s6.balance_ugx === null && s6.spare_ugx === null && /IP Whitelisting/.test(s6.error ?? ''), s6);
    check('a refusal is asked once, not retried', calls === 1, calls);
    check('"cannot read it" after a shortage is not worse, so it says nothing new', sent.length === 0, sent.length);

    calls = 0;
    pb.setBalanceReader(async () => { calls++; throw new Error('Flutterwave /wallets/balances/UGX failed: timed out'); });
    const s7 = await pb.runPayoutBalanceCheck('manual', client);
    check('a hiccup is retried once, then unknown', s7.status === 'unknown' && calls === 2, { calls, s7 });

    calls = 0;
    pb.setBalanceReader(async () => { calls++; if (calls === 1) throw new Error('timed out'); return needed + buffer; });
    const s8 = await pb.runPayoutBalanceCheck('manual', client);
    check('a hiccup that clears on the second try is a normal answer', s8.status === 'ok' && calls === 2, { calls, s8 });

    console.log('\nWhat the screen reads');
    const recent = await pb.recentPayoutChecks(client, 14);
    check('newest first, every check kept', recent.length === 8 && recent[0].id === s8.id && recent[7].id === s1.id, recent.map((r) => r.status));
    check('the record says who asked', recent[0].source === 'manual' && recent[5].source === 'daily', recent.map((r) => r.source));

    await client.query('ROLLBACK');
    const checksAfter = Number((await pool.query(`SELECT count(*)::int AS n FROM payout_balance_checks`)).rows[0].n);
    check('the database is left exactly as it was', checksAfter === checksBefore, { checksBefore, checksAfter });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => undefined);
    failCount++;
    failures.push('test crashed: ' + (err?.stack || err?.message || err));
    console.log('  ✗ test crashed:', err?.stack || err);
  } finally {
    pb.setBalanceReader(null);
    client.release();
    await pool.end();
  }

  console.log(`\n${pass} passed, ${failCount} failed`);
  if (failCount) { console.log('\nFailures:\n - ' + failures.join('\n - ')); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
