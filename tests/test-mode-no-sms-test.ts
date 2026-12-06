/**
 * TEST_MODE (scope 'all') never texts anyone with a live account.
 *
 * NOT part of test:all: it needs its own server, started with a live-looking
 * (but fake) Africa's Talking account, so that if the block ever failed the
 * gateway would reject the request and no real text could go out:
 *
 *   PORT=3458 TEST_MODE=true AFRICASTALKING_USERNAME=livecheck AFRICASTALKING=not-a-real-key \
 *     npx ts-node -r tsconfig-paths/register --transpile-only src/server.ts
 *   TEST_BASE=http://localhost:3458/api/v1 npx ts-node -r tsconfig-paths/register tests/test-mode-no-sms-test.ts
 *
 * Before the fix, test mode with a real account sent a real, billed SMS on
 * every code request while the code was also returned on screen, so tests
 * passed and the credit quietly ran out.
 *
 * `sms_skipped: true` is only present when the server decided not to send.
 * A send that was attempted and rejected has delivery_error instead.
 */

const BASE = process.env.TEST_BASE || 'http://localhost:3458/api/v1';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

async function start(phone: string) {
  const t0 = Date.now();
  const res = await fetch(BASE + '/auth/phone/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone }),
  });
  let body: any = null;
  try { body = await res.json(); } catch { /* empty */ }
  return { status: res.status, body, ms: Date.now() - t0 };
}

async function main() {
  console.log(`No-SMS test against ${BASE}\n`);

  const numbers: Array<[string, string]> = [
    ['staff (worker)', '+256700200003'],
    ['platform admin', '+256700200000'],
    ['new client', `+25675${String(Math.floor(1000000 + Math.random() * 8999999))}`],
  ];
  for (const [label, phone] of numbers) {
    console.log(`${label}:`);
    const r = await start(phone);
    check('start succeeds', r.status === 200, `status ${r.status}`);
    check('code is in the response', /^\d{4}$/.test(r.body?.data?.otp_code || ''));
    check('no SMS was sent, on purpose', r.body?.data?.sent === false && r.body?.data?.sms_skipped === true);
    check('not reported as a delivery failure', r.body?.data?.delivery_error === undefined);
    // A real attempt to the gateway takes a network round trip (and retries).
    check('answered without touching the gateway (<1.5 s)', r.ms < 1500, `${r.ms} ms`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
