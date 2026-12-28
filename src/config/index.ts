import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config();

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(8),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('30d'),
  SEED_SYSADMIN_EMAIL: z.string().email(),
  SEED_SYSADMIN_PASSWORD: z.string().min(6),
  PORT: z.coerce.number().default(3000),

  // Email (modules/support/issueEmail): the one thing the server emails is a
  // reported problem, sent to SUPPORT_EMAIL. Auth codes still go by SMS. All
  // optional: without SMTP_HOST and SUPPORT_EMAIL a report is only saved.
  //  SMTP_PORT is read as a number there; SMTP_SECURE=true is for port 465,
  //  false (587) upgrades the connection with STARTTLS.
  //  EMAIL_FROM may be "Name <address>"; it falls back to SMTP_USER.
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.string().optional(),
  SMTP_SECURE: z.string().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().optional(),
  SUPPORT_EMAIL: z.string().optional(),

  // Africa's Talking, for SMS verification codes. Both optional: without
  // them SMS is simply off and phone sign-up cannot complete.
  //
  // Named AFRICASTALKING_USERNAME rather than USERNAME on purpose — USERNAME
  // is a built-in Windows environment variable, and dotenv will not override
  // one that already exists, so the file value was being silently ignored in
  // favour of the developer's Windows login name.
  AFRICASTALKING_USERNAME: z.string().optional(),
  AFRICASTALKING: z.string().optional(),

  // Which SMS gateway sends the codes. 'africastalking' (the default, so an
  // existing server keeps working untouched) or 'yoola'. Only the chosen
  // provider's credentials are read; the other's can be commented out.
  SMS_PROVIDER: z.enum(['africastalking', 'yoola']).default('africastalking'),
  // Yoola SMS (yoolasms.com), used when SMS_PROVIDER=yoola. The key lives
  // only in the environment. YOOLA_BASE_URL overrides the documented
  // https://yoolasms.com/api/v1.
  YOOLA_API_KEY: z.string().optional(),
  YOOLA_BASE_URL: z.string().optional(),

  // Set true while testing signup/login flows without spending real SMS
  // credit. The OTP is returned in the API response, and with the default
  // scope ('all') no live SMS is sent at all — sendSms refuses it. (An older
  // version of this comment said test mode used the sandbox endpoint; it
  // never did: only the username "sandbox" does, so test mode with the real
  // account silently texted real numbers and spent real credit.) A server
  // pointed at the sandbox account still sends to the sandbox, which never
  // reaches a handset.
  TEST_MODE: z.enum(['true', 'false', '1', '0', '']).default('false')
    .transform((v) => v === 'true' || v === '1'),

  // Who TEST_MODE applies to.
  //  'all'   (default) every number — what the test suites need.
  //  'staff' only staff and platform-admin numbers: they get the code back in
  //          the response, no SMS, no rate limits. A client number always
  //          takes the real path — a real SMS, the real limits, and nothing
  //          in the response that gives away the code or whether the number
  //          has an account. For testing on real phones while the staff are
  //          still seeded test accounts. Has no effect unless TEST_MODE is on.
  TEST_MODE_SCOPE: z.enum(['all', 'staff']).default('all'),
  // Exact phone numbers (comma-separated, any form normalizeUgPhone accepts)
  // that ALWAYS get the test way — code returned in the response, no SMS, no
  // limits — even when they are clients and TEST_MODE_SCOPE is 'staff'. For
  // the demo/test client accounts, which belong to nobody and so would
  // otherwise be texted for nothing. An exact list, never a prefix: a prefix
  // could cover real subscribers, whose sign-in codes would then be exposed.
  // Has no effect unless TEST_MODE is on.
  TEST_PHONES: z.string().optional(),

  // App Store / Play review access. Reviewers are outside Uganda and can't
  // receive our SMS, so these numbers (comma-separated, any form
  // normalizeUgPhone accepts) sign in with the fixed REVIEW_OTP instead of
  // a texted code. Only these numbers — every other number still needs a
  // real code. Leave both unset to turn review access off.
  REVIEW_PHONES: z.string().optional(),
  REVIEW_OTP: z.string().regex(/^\d{4}$/).optional(),

  // Flutterwave API v4, for collecting mobile money (MTN / Airtel Uganda) from
  // clients. Credentials live only in the environment, never in the repo.
  //  FLW_CLIENT_ID / FLW_CLIENT_SECRET   the v4 API keys (OAuth client
  //                                      credentials) from the dashboard.
  //                                      Both unset = online payment off; the
  //                                      app then offers cash only.
  //  FLW_ENV                             sandbox (no real money) or live.
  //  FLW_WEBHOOK_SECRET_HASH             the secret hash set under Settings →
  //                                      Webhooks; signs every webhook.
  //  FLW_BASE_URL / FLW_TOKEN_URL        override the documented endpoints
  //                                      (only if Flutterwave tells you to).
  //  FLW_SCENARIO_KEY                    sandbox only: X-Scenario-Key, e.g.
  //                                      scenario:auth_redirect.
  //  FLW_CUSTOMER_EMAIL                  the email sent with each charge (the
  //                                      API requires one; customers sign up
  //                                      by phone, so it is Era92's).
  // PUBLIC_API_URL is this API's public https address: Flutterwave's webhook
  // and the customer's return page are on it.
  FLW_CLIENT_ID: z.string().optional(),
  FLW_CLIENT_SECRET: z.string().optional(),
  FLW_ENV: z.enum(['sandbox', 'live']).default('sandbox'),
  FLW_WEBHOOK_SECRET_HASH: z.string().optional(),
  FLW_BASE_URL: z.string().optional(),
  FLW_TOKEN_URL: z.string().optional(),
  FLW_SCENARIO_KEY: z.string().optional(),
  FLW_CUSTOMER_EMAIL: z.string().email().optional(),
  PUBLIC_API_URL: z.string().optional(),

  // Worker withdrawals (modules/wallet/withdrawals) — who actually sends the
  // money to a worker's MTN / Airtel number.
  //  off          (default) the Withdraw button says withdrawals are not open
  //               yet; nothing is ever debited. Safe everywhere.
  //  fake         a stand-in that "sends" instantly and moves NO real money,
  //               for local development and the test suites. A number ending
  //               0000 is declined, 1111 stays pending, 2222 is unreachable.
  //  flutterwave  real payouts through the same Flutterwave account that
  //               collects (FLW_*). Needs, on that account: Transfers via API
  //               switched on, this server's IP whitelisted, a funded UGX
  //               balance. Real money moves: turn on deliberately.
  WITHDRAW_PROVIDER: z.enum(['off', 'fake', 'flutterwave']).default('off'),

  // The payout-balance check (modules/wallet/payoutBalance): what the
  // Flutterwave balance has to cover is what workers are owed. The balance
  // counts as "low" when it covers that with less than this much to spare.
  PAYOUT_BALANCE_BUFFER_UGX: z.coerce.number().int().min(0).default(100000),
  // With WITHDRAW_PROVIDER=fake there is no real balance to read; this is the
  // one the check sees instead (so the screen and the tests have a number).
  FAKE_PAYOUT_BALANCE_UGX: z.coerce.number().int().min(0).default(5000000),

  // Name lookup by phone (modules/nameLookup): a new client's registered
  // name from MTN MoMo or Airtel Money. All optional — a network with no
  // credentials is simply skipped, and with neither configured new clients
  // get a generated name (user###).
  MTN_MOMO_BASE_URL: z.string().optional(),
  MTN_MOMO_SUBSCRIPTION_KEY: z.string().optional(),
  MTN_MOMO_API_USER: z.string().optional(),
  MTN_MOMO_API_KEY: z.string().optional(),
  MTN_MOMO_TARGET_ENV: z.string().optional(),
  AIRTEL_BASE_URL: z.string().optional(),
  AIRTEL_CLIENT_ID: z.string().optional(),
  AIRTEL_CLIENT_SECRET: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

let _env: Env | null = null;

export function getEnv(): Env {
  if (!_env) {
    _env = envSchema.parse(process.env);
  }
  return _env;
}
