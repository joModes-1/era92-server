/**
 * Online payment (Flutterwave v4, mobile money), end to end on the real API.
 *
 * Runs the API in this process on a free port, against the local database,
 * with Flutterwave's two calls (start a charge, read a charge) replaced by a
 * stand-in — so it needs no Flutterwave keys and moves no money. Everything
 * else is real: sign-in, booking, the payments table, the signed webhook,
 * and the worker settling the car.
 *
 *   npx ts-node -r tsconfig-paths/register tests/v2-payments-test.ts
 *
 * (Unlike the other suites it does not need a server on :3456.)
 */
import 'dotenv/config';
import crypto from 'crypto';
import type { AddressInfo } from 'net';

// Settings for this process only, before the app reads them.
const WEBHOOK_SECRET = 'test-secret-hash-123';
Object.assign(process.env, {
  FLW_CLIENT_ID: 'test-client',
  FLW_CLIENT_SECRET: 'test-secret',
  FLW_ENV: 'sandbox',
  FLW_WEBHOOK_SECRET_HASH: WEBHOOK_SECRET,
  PUBLIC_API_URL: 'https://api.example.test',
  TEST_MODE: 'true',
  TEST_MODE_SCOPE: 'all',
  // Test mode never texts a live account, so no SMS can leave this run.
  AFRICASTALKING_USERNAME: 'test-no-sms',
});

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { passed++; console.log(`  ✅ ${name}`); }
  else { failed++; console.log(`  ❌ ${name}`, detail ?? ''); }
}

async function main() {
  const flw = require('../src/modules/payments/flutterwave');
  const app = require('../src/app').default;
  const { getPool } = require('../src/db');

  // ── The stand-in for Flutterwave ──
  const started: any[] = [];
  let startReply: (input: any) => any = (input) => ({
    chargeId: `chg_${crypto.randomBytes(5).toString('hex')}`, state: 'pending', status: 'pending',
    nextAction: { type: 'payment_instruction', note: 'Please authorise this payment on your mobile number.' },
    amount: input.amountUgx, currency: 'UGX', network: input.network.toUpperCase(), processorMessage: null,
    reference: input.reference, env: 'sandbox',
  });
  const charges = new Map<string, any>(); // chargeId -> what getCharge answers
  flw.startCharge = async (input: any) => {
    started.push(input);
    const r = startReply(input);
    if (r instanceof Error) throw r;
    charges.set(r.chargeId, { ...r });
    return r;
  };
  flw.getCharge = async (id: string) => ({ ...(charges.get(id) || { chargeId: id, state: 'pending', status: 'pending' }) });

  const server = app.listen(0);
  const API = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const call = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(API + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
      redirect: 'manual',
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, json, location: res.headers.get('location') };
  };
  const signIn = async (phone: string) => {
    const s = await call('POST', '/auth/phone/start', undefined, { phone });
    const v = await call('POST', '/auth/phone/verify', undefined, { phone, code: s.json?.data?.otp_code });
    return v.json?.data?.access_token as string;
  };
  const webhook = (data: any, secret = WEBHOOK_SECRET) => {
    const raw = JSON.stringify({ id: 'wbk_test', type: 'charge.completed', timestamp: Date.now(), data });
    const sig = crypto.createHmac('sha256', secret).update(raw).digest('base64');
    return call('POST', '/payments/webhook', undefined, raw, { 'flutterwave-signature': sig });
  };

  console.log('\n── Flutterwave mobile money ──');
  const workerToken = await signIn('+256700200003');
  const clientToken = await signIn('+256700123456');
  const wme = (await call('GET', '/me', workerToken)).json.data;
  const prices = (await call('GET', `/me/washes/prices?branch_id=${wme.branch_id}`, clientToken)).json.data;
  const cls = prices.vehicle_classes.find((c: any) => c.services.some((s: any) => s.has_price && s.price_ugx > 0));
  const svc = cls.services.find((s: any) => s.has_price && s.price_ugx > 0);
  const book = async () => {
    const plate = `UAP${Math.floor(Math.random() * 900 + 100)}T`;
    const b = await call('POST', '/me/washes', clientToken, { branch_id: wme.branch_id, vehicle_class_id: cls.id, service_id: svc.id, plate });
    return b.json?.data?.wash_id as string;
  };

  const washId = await book();
  check('client books a wash', !!washId);

  const avail = await call('GET', '/me/payments/available', clientToken);
  check('app is told online payment is on', avail.json?.data?.online === true, avail.json);

  const anon = await call('POST', '/me/payments', undefined, { wash_id: washId, phone: '0700123456' });
  check('starting a payment needs sign-in', anon.json?.ok === false);

  const noPhone = await call('POST', '/me/payments', clientToken, { wash_id: washId });
  check('no phone number: refused before anything is charged', noPhone.json?.error?.code === 'INVALID_PHONE' && started.length === 0, noPhone.json);

  // An Airtel-prefix number, but the customer picked MTN: their choice wins.
  const start = await call('POST', '/me/payments', clientToken, { wash_id: washId, phone: '0700123456', network: 'mtn' });
  const sent = started[started.length - 1];
  check('charge started', start.json?.ok === true && !!start.json?.data?.payment_id, start.json);
  check('Flutterwave asked for the wash price, in UGX', sent?.amountUgx === svc.price_ugx, sent);
  check("the customer's network choice is used", sent?.network === 'mtn', sent);
  check('reference fits Flutterwave rules (6–42, letters/digits/hyphens)', /^[A-Za-z0-9-]{6,42}$/.test(sent?.reference || ''), sent?.reference);
  check('app is told to approve on the phone', start.json?.data?.next_action === 'payment_instruction' && !!start.json?.data?.instruction && start.json?.data?.redirect_url === null, start.json?.data);
  const paymentId = start.json?.data?.payment_id;
  const chargeId = [...charges.keys()].pop()!;

  const pend = await call('GET', `/me/payments/${paymentId}`, clientToken);
  check('not yet approved: pending', pend.json?.data?.status === 'pending', pend.json);

  const otherToken = await signIn('+256700200001');
  const peek = await call('GET', `/me/payments/${paymentId}`, otherToken);
  check('another account cannot read it', peek.json?.ok === false);

  // Without the network given, the number's prefix decides (older app builds).
  const wash2 = await book();
  await call('POST', '/me/payments', clientToken, { wash_id: wash2, phone: '0700123456' });
  check('no network sent: 070 number charged as Airtel', started[started.length - 1]?.network === 'airtel', started[started.length - 1]);

  // ── the webhook ──
  charges.get(chargeId).state = 'succeeded';
  charges.get(chargeId).status = 'succeeded';
  charges.get(chargeId).network = 'MTN';
  const forged = await webhook({ id: chargeId, status: 'succeeded' }, 'wrong-secret');
  check('webhook with a wrong signature is refused', forged.status === 401);
  const stillPending = (await getPool().query(`SELECT status FROM payments WHERE id = $1`, [paymentId])).rows[0];
  check('…and changes nothing', stillPending?.status === 'pending', stillPending);

  const hook = await webhook({ id: chargeId, reference: sent.reference, status: 'succeeded' });
  check('signed webhook accepted', hook.status === 200, hook);
  const paid = await call('GET', `/me/payments/${paymentId}`, clientToken);
  check('payment is now succeeded', paid.json?.data?.status === 'succeeded', paid.json);
  check('receipt shows the network charged', paid.json?.data?.paid_with === 'MTN', paid.json?.data);

  const again = await call('POST', '/me/payments', clientToken, { wash_id: washId, phone: '0700123456', network: 'mtn' });
  check('a paid wash cannot be paid twice', again.json?.error?.code === 'ALREADY_PAID', again.json);

  // ── worker settles it ──
  await getPool().query(`UPDATE washes SET status = 'in_progress', started_by_worker_id = $2, started_at = now() WHERE id = $1`, [washId, wme.id]);
  const done = await call('POST', `/washes/${washId}/wash-done`, workerToken);
  check('worker finishes washing', done.json?.ok === true, done.json);
  const queue = (await call('GET', '/washes/queue', workerToken)).json.data;
  const mine = [...(queue.ready || []), ...(queue.washing || [])].find((w: any) => w.id === washId);
  check('worker queue says paid online', !!mine?.paid_online_at, mine);
  const settled = await call('POST', `/washes/${washId}/settle`, workerToken, { unverified_reason: 'no_app', payment_method: 'cash' });
  check('worker can settle it', settled.json?.ok === true, settled.json);
  const row = (await getPool().query(`SELECT payment_method, payment_ref FROM washes WHERE id = $1`, [washId])).rows[0];
  check('settled as MTN mobile money, not cash', row?.payment_method === 'mtn', row);
  check("Flutterwave's charge id kept as the reference", row?.payment_ref === chargeId, row);

  // ── money that doesn't match is not credited ──
  const wash3 = await book();
  const s3 = await call('POST', '/me/payments', clientToken, { wash_id: wash3, phone: '0772123456', network: 'mtn' });
  const c3 = [...charges.keys()].pop()!;
  Object.assign(charges.get(c3), { state: 'succeeded', status: 'succeeded', amount: svc.price_ugx - 1 });
  const p3 = await call('GET', `/me/payments/${s3.json?.data?.payment_id}`, clientToken);
  check('short payment is marked failed, not paid', p3.json?.data?.status === 'failed', p3.json);
  const w3 = (await getPool().query(`SELECT paid_online_at FROM washes WHERE id = $1`, [wash3])).rows[0];
  check('…and the wash is not marked paid', w3?.paid_online_at === null, w3);

  // ── refused at once ──
  startReply = (input) => ({ chargeId: `chg_${crypto.randomBytes(5).toString('hex')}`, state: 'failed', status: 'failed', nextAction: null, amount: input.amountUgx, currency: 'UGX', network: 'MTN', processorMessage: 'Insufficient funds', reference: input.reference, env: 'sandbox' });
  const declined = await call('POST', '/me/payments', clientToken, { wash_id: wash3, phone: '0772123456', network: 'mtn' });
  check('declined charge: clear error to the app', declined.status === 402 && declined.json?.error?.code === 'PAYMENT_DECLINED' && /Insufficient funds/.test(declined.json?.error?.message || ''), declined.json);

  // ── Flutterwave rejects the request (e.g. bad number) ──
  startReply = () => new flw.FlutterwaveError('Flutterwave /orchestration/direct-charges failed (400): invalid phone', 400, true, '10400');
  const rejected = await call('POST', '/me/payments', clientToken, { wash_id: wash3, phone: '0772123456', network: 'mtn' });
  check('rejected request: 422 with a message the customer can act on', rejected.status === 422 && rejected.json?.error?.code === 'PAYMENT_REJECTED', rejected.json);
  const leftPending = (await getPool().query(`SELECT count(*)::int AS n FROM payments WHERE wash_id = $1 AND status = 'pending'`, [wash3])).rows[0].n;
  check('…and no attempt is left hanging as pending', leftPending === 0, leftPending);

  // ── Flutterwave sends the customer to a page instead ──
  startReply = (input) => ({ chargeId: `chg_${crypto.randomBytes(5).toString('hex')}`, state: 'pending', status: 'pending', nextAction: { type: 'redirect_url', url: 'https://checkout.example.test/auth/123' }, amount: input.amountUgx, currency: 'UGX', network: 'AIRTEL', processorMessage: null, reference: input.reference, env: 'sandbox' });
  const redir = await call('POST', '/me/payments', clientToken, { wash_id: wash3, phone: '0752123456', network: 'airtel', return_url: 'carwash92://payment-return' });
  check('redirect step: app gets the page to open', redir.json?.data?.next_action === 'redirect_url' && redir.json?.data?.redirect_url === 'https://checkout.example.test/auth/123', redir.json?.data);
  check('…and Flutterwave is given our return page', /\/api\/v1\/payments\/return\?ref=CW-.*&app=carwash92/.test(started[started.length - 1]?.redirectUrl || ''), started[started.length - 1]?.redirectUrl);
  const back = await call('GET', `/payments/return?ref=${encodeURIComponent(started[started.length - 1].reference)}&app=${encodeURIComponent('carwash92://payment-return')}`);
  check('return page sends the customer back to the app', back.status === 302 && /^carwash92:\/\/payment-return\?ref=CW-/.test(back.location || ''), back);
  const evil = await call('GET', `/payments/return?ref=x&app=${encodeURIComponent('https://evil.example')}`);
  check('return page will not redirect anywhere else', evil.status === 200, evil.status);

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed`);
  server.close();
  await getPool().end();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
