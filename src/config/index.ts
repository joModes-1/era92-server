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

  // All SMTP / email configuration was removed from the platform — no email
  // is sent from anywhere any more (auth codes go by SMS; issue reports save
  // in-app and are not emailed). Do not re-add these without a caller.

  // Africa's Talking, for SMS verification codes. Both optional: without
  // them SMS is simply off and phone sign-up cannot complete.
  //
  // Named AFRICASTALKING_USERNAME rather than USERNAME on purpose — USERNAME
  // is a built-in Windows environment variable, and dotenv will not override
  // one that already exists, so the file value was being silently ignored in
  // favour of the developer's Windows login name.
  AFRICASTALKING_USERNAME: z.string().optional(),
  AFRICASTALKING: z.string().optional(),

  // Set true while testing signup/login flows without spending real SMS
  // credit. With this on, sendOtpSms talks to the sandbox endpoint and the
  // OTP is always returned in the API response — sandbox never actually
  // delivers to a handset, so without this, "the code arrived" would have
  // no way to happen at all.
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

  // App Store / Play review access. Reviewers are outside Uganda and can't
  // receive our SMS, so these numbers (comma-separated, any form
  // normalizeUgPhone accepts) sign in with the fixed REVIEW_OTP instead of
  // a texted code. Only these numbers — every other number still needs a
  // real code. Leave both unset to turn review access off.
  REVIEW_PHONES: z.string().optional(),
  REVIEW_OTP: z.string().regex(/^\d{4}$/).optional(),

  // PesaPal 3.0, for collecting mobile money and card payments from clients.
  // Credentials live only in the environment, never in the repo. PESAPAL_ENV
  // picks the endpoint: sandbox moves no real money. PUBLIC_API_URL is this
  // API's public https address — PesaPal calls the IPN and return URLs on it.
  PESAPAL_CONSUMER_KEY: z.string().optional(),
  PESAPAL_CONSUMER_SECRET: z.string().optional(),
  PESAPAL_ENV: z.enum(['sandbox', 'live']).default('sandbox'),
  PUBLIC_API_URL: z.string().optional(),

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
