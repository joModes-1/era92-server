/**
 * TEST_MODE_SCOPE=staff — who gets the test way.
 *
 * NOT part of test:all. Every other suite signs in as a client with the code
 * the server hands back, which only happens in scope 'all'. This one needs its
 * own server, started in the other mode:
 *
 *   PORT=3457 TEST_MODE=true TEST_MODE_SCOPE=staff npx ts-node -r tsconfig-paths/register --transpile-only src/server.ts
 *   TEST_BASE=http://localhost:3457/api/v1 npx ts-node -r tsconfig-paths/register tests/auth-scope-test.ts
 *
 * Use the sandbox SMS account for that server (AFRICASTALKING_USERNAME=sandbox
 * and its key), or the client checks below send real texts.
 *
 * What it proves:
 *  - staff and platform numbers get the code in the response, no SMS, and can
 *    sign in with it;
 *  - a client number (new or existing) gets neither the code, nor `role`, nor
 *    `is_new`, so the response cannot be used to sign in as them or to find
 *    out who has an account;
 *  - a client number is still limited to 3 codes an hour, while staff are not.
 */

const BASE = process.env.TEST_BASE || 'http://localhost:3457/api/v1';
const EXISTING_CLIENT = process.env.TEST_CLIENT_PHONE; // optional: a number that already has a client account

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

async function post(path: string, body: unknown) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let parsed: any = null;
  try { parsed = await res.json(); } catch { /* empty body */ }
  return { status: res.status, body: parsed };
}

const STAFF = '+256700200003';     // worker (seeded)
const PLATFORM = '+256700200000';  // platform admin (seeded)

async function main() {
  console.log(`Scope test against ${BASE}\n`);

  console.log('Staff number (worker):');
  const s = await post('/auth/phone/start', { phone: STAFF });
  check('start succeeds', s.status === 200, `status ${s.status}`);
  check('code is in the response', /^\d{4}$/.test(s.body?.data?.otp_code || ''));
  check('role is in the response', s.body?.data?.role === 'worker', String(s.body?.data?.role));
  check('nobody is texted', s.body?.data?.sent === false);
  check('and it says that was on purpose, not a failure', s.body?.data?.sms_skipped === true && s.body?.data?.delivery_error === undefined);
  const v = await post('/auth/phone/verify', { phone: STAFF, code: s.body?.data?.otp_code });
  check('the code signs in', v.status === 200 && !!v.body?.data?.access_token, `status ${v.status}`);

  console.log('\nPlatform admin number:');
  const p = await post('/auth/phone/start', { phone: PLATFORM });
  check('code is in the response', /^\d{4}$/.test(p.body?.data?.otp_code || ''));
  check('role is sysadmin', p.body?.data?.role === 'sysadmin', String(p.body?.data?.role));

  console.log('\nStaff are not limited to 3 codes an hour:');
  let allOk = true;
  for (let i = 0; i < 6; i++) {
    const r = await post('/auth/phone/start', { phone: STAFF });
    if (r.status !== 200) allOk = false;
  }
  check('six more codes in a row all work', allOk);

  console.log('\nNew client number (nobody has it):');
  const fresh = `+25675${String(Math.floor(1000000 + Math.random() * 8999999))}`;
  const c = await post('/auth/phone/start', { phone: fresh });
  check('start succeeds', c.status === 200, `status ${c.status}`);
  check('NO code in the response', c.body?.data?.otp_code === undefined);
  check('NO role in the response', c.body?.data?.role === undefined);
  check('NO is_new in the response', c.body?.data?.is_new === undefined);
  check('an SMS was attempted', typeof c.body?.data?.sent === 'boolean');

  console.log('\nClient limit stays at 3 an hour:');
  const again: number[] = [];
  for (let i = 0; i < 3; i++) again.push((await post('/auth/phone/start', { phone: fresh })).status);
  // 1st was above; the 2nd and 3rd are allowed, the 4th is refused.
  check('2nd and 3rd are allowed', again[0] === 200 && again[1] === 200, again.join(','));
  check('4th is refused (429)', again[2] === 429, again.join(','));

  if (EXISTING_CLIENT) {
    console.log('\nExisting client number:');
    const e = await post('/auth/phone/start', { phone: EXISTING_CLIENT });
    check('start succeeds', e.status === 200, `status ${e.status}`);
    check('NO code in the response', e.body?.data?.otp_code === undefined);
    check('NO role in the response', e.body?.data?.role === undefined);
  } else {
    console.log('\n(skipped existing-client check: set TEST_CLIENT_PHONE to run it)');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
