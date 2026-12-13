/**
 * The Flutterwave v4 adapter against the shapes in Flutterwave's v4 docs —
 * no network: `fetch` is replaced by a fake Flutterwave that checks what it
 * is sent and answers like the docs' examples.
 *
 *   npx ts-node -r tsconfig-paths/register tests/flutterwave-adapter-test.ts
 *
 * What it proves: the token request (OAuth client credentials, form-encoded),
 * the one-call mobile-money charge body and headers, Uganda's network name
 * taken from GET /mobile-networks?country=UG, reading next_action, a fresh
 * token after a 401, a rejected request reported as such, and the webhook
 * signature check.
 */
import crypto from 'crypto';

Object.assign(process.env, {
  FLW_CLIENT_ID: 'client-abc',
  FLW_CLIENT_SECRET: 'secret-xyz',
  FLW_ENV: 'sandbox',
  FLW_WEBHOOK_SECRET_HASH: 'hash-123',
  FLW_SCENARIO_KEY: 'scenario:auth_redirect',
});

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { passed++; console.log(`  ✅ ${name}`); }
  else { failed++; console.log(`  ❌ ${name}`, detail ?? ''); }
}

const SANDBOX = 'https://developersandbox-api.flutterwave.com';
const TOKEN = 'https://idp.flutterwave.com/realms/flutterwave/protocol/openid-connect/token';

type Seen = { url: string; method: string; headers: Record<string, string>; body: string };
const seen: Seen[] = [];
let tokensIssued = 0;
let chargeGets = 0;
let nextCharge: any = null;
let nextTransfer: any = null;
// The v4 "Fetch a currency's wallet balance" example: data.available_balance.
let balanceAnswer: () => Response = () => json(200, { status: 'success', message: 'Wallet balance fetched', data: { currency: 'UGX', available_balance: 1250000 } });

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

(globalThis as any).fetch = async (url: string, init: any = {}) => {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(init.headers || {})) headers[k.toLowerCase()] = String(v);
  seen.push({ url, method: init.method || 'GET', headers, body: init.body || '' });

  if (url === TOKEN) {
    tokensIssued++;
    return json(200, { access_token: `tok${tokensIssued}`, expires_in: 600, refresh_expires_in: 0, token_type: 'Bearer', scope: 'profile email' });
  }
  if (url === `${SANDBOX}/mobile-networks?country=UG`) {
    return json(200, { status: 'success', message: 'Mobile networks fetched', data: [
      { id: 'mnw_1', network: 'MTN-UG', name: 'MTN Uganda' },
      { id: 'mnw_2', network: 'AIRTEL-UG', name: 'Airtel Uganda' },
    ] });
  }
  if (url === `${SANDBOX}/orchestration/direct-charges`) {
    return nextCharge(JSON.parse(init.body));
  }
  if (url === `${SANDBOX}/direct-transfers`) {
    return nextTransfer(JSON.parse(init.body));
  }
  if (url === `${SANDBOX}/wallets/balances/UGX`) {
    return balanceAnswer();
  }
  if (url === `${SANDBOX}/transfers/trf_1`) {
    return json(200, { status: 'success', message: 'Transfer fetched', data: { id: 'trf_1', status: 'SUCCESSFUL', fee: 500 } });
  }
  if (url === `${SANDBOX}/charges/chg_1`) {
    chargeGets++;
    // The first look comes back 401 (token revoked): the adapter must get a
    // fresh token and ask again.
    if (chargeGets === 1) return json(401, { status: 'failed', error: { type: 'UNAUTHORIZED', code: '10401', message: 'Invalid token' } });
    return json(200, { status: 'success', message: 'Charge fetched', data: {
      id: 'chg_1', amount: 500, currency: 'UGX', status: 'succeeded', reference: 'CW-TEST-1',
      payment_method_details: { type: 'mobile_money', mobile_money: { network: 'AIRTEL-UG', country_code: '256', phone_number: '752123456' }, id: 'pmd_1' },
      processor_response: { type: 'approved', code: '00', message: 'Approved' },
    } });
  }
  return json(404, { status: 'failed', error: { message: `fake: no route ${url}` } });
};

async function main() {
  const flw = require('../src/modules/payments/flutterwave');

  console.log('\n── Flutterwave v4 adapter ──');
  check('switched on when both keys are set', flw.flutterwaveEnabled() === true);

  // ── a push-prompt charge ──
  nextCharge = (body: any) => json(200, { status: 'success', message: 'Charge created', data: {
    id: 'chg_1', amount: body.amount, currency: body.currency, status: 'pending', reference: body.reference,
    next_action: { type: 'payment_instruction', payment_instruction: { note: 'Please authorise this payment on your mobile number: 256752123456.' } },
    processor_response: { type: 'pending', code: '02' },
  } });
  const r = await flw.startCharge({
    reference: 'CW-TEST-1', amountUgx: 500, phone: '0752 123 456', network: 'airtel',
    redirectUrl: 'https://api.example.test/api/v1/payments/return?ref=CW-TEST-1', meta: { wash_id: 'w1' },
    idempotencyKey: 'a'.repeat(64),
  });

  const tok = seen.find((s) => s.url === TOKEN)!;
  const form = new URLSearchParams(tok.body);
  check('token: POST, form-encoded', tok.method === 'POST' && /x-www-form-urlencoded/.test(tok.headers['content-type'] || ''), tok);
  check('token: client credentials grant with our id and secret', form.get('grant_type') === 'client_credentials' && form.get('client_id') === 'client-abc' && form.get('client_secret') === 'secret-xyz', tok.body);

  const nets = seen.find((s) => s.url.includes('/mobile-networks'));
  check("Uganda's networks looked up from Flutterwave", !!nets && nets.url.endsWith('country=UG'));

  const ch = seen.find((s) => s.url.endsWith('/orchestration/direct-charges'))!;
  const body = JSON.parse(ch.body);
  check('charge: POST to /orchestration/direct-charges', ch.method === 'POST');
  check('charge: bearer token from the token call', ch.headers.authorization === 'Bearer tok1', ch.headers.authorization);
  check('charge: idempotency key passed through', ch.headers['x-idempotency-key'] === 'a'.repeat(64));
  check('charge: trace id is 12–255 alphanumerics', /^[A-Za-z0-9]{12,255}$/.test(ch.headers['x-trace-id'] || ''), ch.headers['x-trace-id']);
  check('charge: sandbox scenario key sent', ch.headers['x-scenario-key'] === 'scenario:auth_redirect');
  check('body: amount 500 in UGX', body.amount === 500 && body.currency === 'UGX', body);
  check('body: our reference', body.reference === 'CW-TEST-1');
  check('body: mobile money, Uganda (256), local number without the 0', body.payment_method?.type === 'mobile_money'
    && body.payment_method?.mobile_money?.country_code === '256' && body.payment_method?.mobile_money?.phone_number === '752123456', body.payment_method);
  check("body: Flutterwave's own name for Airtel Uganda", body.payment_method?.mobile_money?.network === 'AIRTEL-UG', body.payment_method);
  check('body: customer email (required) and phone', body.customer?.email === 'payments@era92.com'
    && body.customer?.phone?.country_code === '256' && body.customer?.phone?.number === '752123456', body.customer);
  check('body: return page and meta', /payments\/return\?ref=CW-TEST-1$/.test(body.redirect_url || '') && body.meta?.wash_id === 'w1', body);

  check('result: charge id and pending', r.chargeId === 'chg_1' && r.state === 'pending' && r.status === 'pending', r);
  check('result: push prompt with its note', r.nextAction?.type === 'payment_instruction' && /authorise/.test(r.nextAction?.note || ''), r.nextAction);

  // ── reading it back, through a 401 ──
  const before = tokensIssued;
  const g = await flw.getCharge('chg_1');
  check('a 401 gets a fresh token and the call is repeated', tokensIssued === before + 1 && chargeGets === 2, { tokensIssued, chargeGets });
  check('status read as succeeded, with amount and currency', g.state === 'succeeded' && g.amount === 500 && g.currency === 'UGX', g);
  check('network charged read from payment_method_details', g.network === 'AIRTEL-UG' && flw.channelFor(g.network) === 'airtel', g.network);
  check("Flutterwave's MTN name maps to our 'mtn'", flw.channelFor('MTN-UG') === 'mtn');

  // ── a redirect step ──
  nextCharge = (b: any) => json(200, { status: 'success', data: {
    id: 'chg_2', amount: b.amount, currency: 'UGX', status: 'pending', reference: b.reference,
    next_action: { type: 'redirect_url', redirect_url: { url: 'https://developer-sandbox-ui.flutterwave.com/mock/auth' } },
  } });
  const r2 = await flw.startCharge({ reference: 'CW-TEST-2', amountUgx: 1500, phone: '+256772123456', network: 'mtn', idempotencyKey: 'b'.repeat(64) });
  check('redirect step: the page to open is returned', r2.nextAction?.type === 'redirect_url' && /mock\/auth$/.test(r2.nextAction?.url || ''), r2.nextAction);
  const ch2 = JSON.parse(seen.filter((s) => s.url.endsWith('/orchestration/direct-charges')).pop()!.body);
  check("MTN number charged with Flutterwave's MTN name", ch2.payment_method.mobile_money.network === 'MTN-UG' && ch2.payment_method.mobile_money.phone_number === '772123456', ch2.payment_method);
  check('token reused while still valid', tokensIssued === before + 1, tokensIssued);

  // ── a rejected request ──
  nextCharge = () => json(400, { status: 'failed', error: { type: 'REQUEST_NOT_VALID', code: '10400', message: 'Invalid request',
    validation_errors: [{ field_name: 'payment_method.mobile_money.phone_number', message: 'must match pattern' }] } });
  let err: any = null;
  try { await flw.startCharge({ reference: 'CW-TEST-3', amountUgx: 500, phone: '0772123456', network: 'mtn', idempotencyKey: 'c'.repeat(64) }); } catch (e) { err = e; }
  check('rejected: a FlutterwaveError marked as rejected', err instanceof flw.FlutterwaveError && err.rejected === true && err.httpStatus === 400, err);
  check('rejected: the field that failed is in the message (for our logs)', /phone_number: must match pattern/.test(err?.message || ''), err?.message);

  // ── not a Ugandan number: refused before calling Flutterwave ──
  const calls = seen.length;
  let e2: any = null;
  try { await flw.startCharge({ reference: 'CW-TEST-4', amountUgx: 500, phone: '12345', network: 'mtn', idempotencyKey: 'd'.repeat(64) }); } catch (e) { e2 = e; }
  check('a non-Ugandan number never reaches Flutterwave', e2?.rejected === true && seen.length === calls, e2);

  // ── prefixes, for builds that don't send the network ──
  check('prefix: 077 is MTN, 075 is Airtel', flw.networkFromPhone('+256772123456') === 'mtn' && flw.networkFromPhone('+256752123456') === 'airtel');

  // ── a payout to a worker's mobile money (v4 direct transfer) ──
  nextTransfer = (b: any) => json(201, { status: 'success', message: 'Transfer created', data: {
    id: 'trf_1', type: 'mobile_money', reference: b.reference, status: 'NEW', fee: 500,
    source_currency: 'UGX', destination_currency: 'UGX', amount: { value: b.payment_instruction.amount.value },
  } });
  const t = await flw.startTransfer({
    reference: 'wd-abcdef0123456789', amountUgx: 20000, phone: '0752 123 456', network: 'airtel',
    recipientName: 'Joseph Okello Mugisha', idempotencyKey: 'wdabcdef0123456789',
  });
  const tr = seen.filter((s) => s.url.endsWith('/direct-transfers')).pop()!;
  const tb = JSON.parse(tr.body);
  check('transfer: POST to /direct-transfers with the idempotency key', tr.method === 'POST' && tr.headers['x-idempotency-key'] === 'wdabcdef0123456789', tr.headers);
  check('transfer: an instant mobile-money transfer with our reference', tb.action === 'instant' && tb.type === 'mobile_money' && tb.reference === 'wd-abcdef0123456789', tb);
  check('transfer: UGX to UGX, the amount as the recipient gets it', tb.payment_instruction?.source_currency === 'UGX'
    && tb.payment_instruction?.destination_currency === 'UGX'
    && tb.payment_instruction?.amount?.value === 20000 && tb.payment_instruction?.amount?.applies_to === 'destination_currency', tb.payment_instruction);
  const rec = tb.payment_instruction?.recipient;
  check('transfer: recipient is mobile money in Uganda with the full number, digits only', rec?.type === 'mobile_money'
    && rec?.mobile_money?.country === 'UG' && rec?.mobile_money?.msisdn === '256752123456', rec);
  check("transfer: Flutterwave's own name for Airtel Uganda", rec?.mobile_money?.network === 'AIRTEL-UG', rec);
  check('transfer: the name is split into first and last', rec?.name?.first === 'Joseph' && rec?.name?.last === 'Okello Mugisha', rec?.name);
  check('transfer: NEW is still going, with its id and fee', t.transferId === 'trf_1' && t.state === 'pending' && t.status === 'NEW' && t.fee === 500, t);

  nextTransfer = () => json(201, { status: 'success', data: { id: 'trf_2', status: 'FAILED', provider_response: { message: 'Insufficient balance' } } });
  const tf = await flw.startTransfer({ reference: 'wd-failed00000001', amountUgx: 6000, phone: '0772123456', network: 'mtn', recipientName: 'Solo', idempotencyKey: 'wdfailed00000001' });
  check('transfer: FAILED is not sent, with the provider\'s reason', tf.state === 'failed' && /Insufficient balance/.test(tf.failureReason || ''), tf);
  const solo = JSON.parse(seen.filter((s) => s.url.endsWith('/direct-transfers')).pop()!.body).payment_instruction.recipient;
  check('transfer: a one-word name is used for both', solo.name.first === 'Solo' && solo.name.last === 'Solo', solo.name);

  const gt = await flw.getTransfer('trf_1');
  check('transfer status read back: SUCCESSFUL is sent', gt.state === 'succeeded' && gt.transferId === 'trf_1', gt);

  // Which answers may put a worker's money back, and which may not.
  const { flutterwaveProvider } = require('../src/modules/wallet/withdrawals');
  const sendReq = { reference: 'wd-classify0000001', amountUgx: 6000, phone: '+256772123456', network: 'mtn', recipientName: 'Solo', orgId: 'o1' };
  nextTransfer = () => json(400, { status: 'failed', error: { type: 'REQUEST_NOT_VALID', code: '10400', message: 'IP not whitelisted' } });
  const refused = await flutterwaveProvider.send(sendReq);
  check('a 400 from Flutterwave is "not sent" (money goes back)', refused.state === 'failed' && refused.providerRef === null, refused);
  nextTransfer = () => json(403, { status: 'failed', error: { message: 'Transfers via API are not enabled' } });
  check('a 403 is "not sent" too', (await flutterwaveProvider.send(sendReq)).state === 'failed');
  nextTransfer = () => json(200, { status: 'failed', error: { message: 'could not be created' } });
  check('a 200 whose body says failed is "not sent"', (await flutterwaveProvider.send(sendReq)).state === 'failed');
  for (const code of [500, 502, 409, 429]) {
    nextTransfer = () => json(code, { status: 'failed', error: { message: `fake ${code}` } });
    let threw = false;
    try { await flutterwaveProvider.send(sendReq); } catch { threw = true; }
    check(`a ${code} is "don't know" — it throws, so nothing is refunded`, threw);
  }
  nextTransfer = () => { throw new Error('socket hang up'); };
  let hung = false;
  try { await flutterwaveProvider.send(sendReq); } catch { hung = true; }
  check('a dropped connection is "don\'t know" too', hung);

  // ── wallet balance (what a payout is checked against) ──
  const bal = await flw.getWalletBalance('UGX');
  const balCall = seen.filter((s) => s.url === `${SANDBOX}/wallets/balances/UGX`).pop()!;
  check('balance: a plain GET of /wallets/balances/UGX, read-only', balCall.method === 'GET' && !balCall.body && !balCall.headers['x-idempotency-key'], balCall);
  check('balance: the trace id header the docs list is sent', (balCall.headers['x-trace-id'] || '').length >= 12, balCall.headers['x-trace-id']);
  check('balance: available_balance is the figure, in whole shillings', bal.available === 1250000 && bal.currency === 'UGX', bal);
  balanceAnswer = () => json(200, { status: 'success', data: { currency: 'UGX', available_balance: 1200.09 } });
  check('balance: a decimal is rounded down, never up', (await flw.getWalletBalance('UGX')).available === 1200);
  balanceAnswer = () => json(200, { status: 'success', data: { currency: 'UGX' } });
  let noBalance: any = null;
  try { await flw.getWalletBalance('UGX'); } catch (e) { noBalance = e; }
  check('balance: an answer with no balance is an error, not a zero', noBalance && /no balance/.test(noBalance.message), noBalance?.message);
  balanceAnswer = () => json(400, { status: 'failed', error: { type: 'REQUEST_NOT_VALID', code: '10400', message: 'Please enable IP Whitelisting to access this service' } });
  let refusedBal: any = null;
  try { await flw.getWalletBalance('UGX'); } catch (e) { refusedBal = e; }
  check('balance: a refusal is reported as a refusal, with Flutterwave\'s words', refusedBal?.rejected === true && /IP Whitelisting/.test(refusedBal.message), refusedBal?.message);

  // ── webhook signature ──
  const raw =Buffer.from(JSON.stringify({ id: 'wbk_1', type: 'charge.completed', data: { id: 'chg_1', status: 'succeeded' } }));
  const good = crypto.createHmac('sha256', 'hash-123').update(raw).digest('base64');
  check('webhook: HMAC-SHA256 (base64) of the raw body accepted', flw.verifyWebhookSignature(raw, good) === true);
  check('webhook: the bare secret hash accepted (older sample form)', flw.verifyWebhookSignature(raw, 'hash-123') === true);
  check('webhook: wrong signature refused', flw.verifyWebhookSignature(raw, 'nope') === false);
  check('webhook: a changed body is refused', flw.verifyWebhookSignature(Buffer.from(raw.toString().replace('succeeded', 'failed')), good) === false);
  check('webhook: missing header refused', flw.verifyWebhookSignature(raw, undefined) === false);

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
