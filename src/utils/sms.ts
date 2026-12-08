import { getEnv } from '@/config';
import { logger } from '@/app';

/**
 * SMS via Africa's Talking.
 *
 * Same rule as the email module: sending must never throw into the caller.
 * A customer's verification code failing to send is a problem to report,
 * not a reason to fail the request that triggered it — every function here
 * returns a result object instead.
 */

const AT_URL_LIVE = 'https://api.africastalking.com/version1/messaging';
const AT_URL_SANDBOX = 'https://api.sandbox.africastalking.com/version1/messaging';

/**
 * Normalises a Ugandan number to the international form the API requires.
 *
 * People type what they know: 0706…, 256706…, +256706…, or with spaces.
 * The gateway accepts exactly one of those, so the conversion happens here
 * rather than being a rule every caller has to remember.
 */
export function normalizeUgPhone(input: string): string | null {
  const digits = String(input || '').replace(/[^\d+]/g, '');
  if (!digits) return null;

  if (digits.startsWith('+256') && digits.length === 13) return digits;
  if (digits.startsWith('256') && digits.length === 12) return `+${digits}`;
  // Local form: 0706965418 -> +256706965418
  if (digits.startsWith('0') && digits.length === 10) return `+256${digits.slice(1)}`;
  // Bare subscriber number, no trunk prefix: 706965418
  if (digits.length === 9 && !digits.startsWith('0')) return `+256${digits}`;

  return null;
}

/** How a number should read back to the person who typed it. */
export function displayUgPhone(e164: string): string {
  const m = /^\+256(\d{9})$/.exec(e164);
  if (!m) return e164;
  const n = m[1];
  return `0${n.slice(0, 2)} ${n.slice(2, 5)} ${n.slice(5)}`;
}

/** +256706***418 — enough to tell numbers apart in the logs, not to read them. */
export function maskPhone(e164: string): string {
  return e164.length > 8 ? `${e164.slice(0, 7)}***${e164.slice(-3)}` : '***';
}

export interface SmsResult {
  sent: boolean;
  messageId?: string;
  cost?: string;
  error?: string;
  /** True when nothing was sent on purpose (test mode), as opposed to a send that failed. */
  skipped?: boolean;
}

/**
 * Test mode for everyone (TEST_MODE on, scope 'all') must never spend a real
 * text. The code is handed back in the response anyway, so a live send was
 * pure cost: every sign-in in a test run texted a real number and nobody
 * could see it happening, because the test passed. The sandbox account is
 * harmless and stays allowed, so a server pointed at it still behaves like
 * a real one.
 */
function liveSendBlockedByTestMode(isSandbox: boolean): boolean {
  const env = getEnv();
  return env.TEST_MODE && env.TEST_MODE_SCOPE === 'all' && !isSandbox;
}

function yoolaKey(): string | null {
  return getEnv().YOOLA_API_KEY || null;
}

function credentials(): { username: string; apiKey: string } | null {
  const env = getEnv();
  const username = env.AFRICASTALKING_USERNAME;
  const apiKey = env.AFRICASTALKING;
  if (!username || !apiKey) return null;
  return { username, apiKey };
}

/** Is SMS configured at all? Lets callers fall back rather than guess. */
export function smsEnabled(): boolean {
  return getEnv().SMS_PROVIDER === 'yoola' ? yoolaKey() !== null : credentials() !== null;
}

/**
 * Sends one message through Yoola SMS: POST {base}/send_sms with a JSON body
 * of api_key, phone (digits, no +) and message. Same contract as the
 * Africa's Talking path: never throws, time-boxed because sign-in waits on
 * it, and a failure comes back as a result object.
 */
async function sendViaYoola(phone: string, message: string, apiKey: string): Promise<SmsResult> {
  const base = (getEnv().YOOLA_BASE_URL || 'https://yoolasms.com/api/v1').replace(/\/+$/, '');
  const MAX_ATTEMPTS = 2;
  const deadline = Date.now() + 10000;
  let lastError = 'unknown error';

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) { lastError = lastError === 'unknown error' ? 'timed out' : lastError; break; }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(8000, remaining));
    try {
      const res = await fetch(`${base}/send_sms`, {
        signal: ctrl.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ api_key: apiKey, phone: phone.replace(/^\+/, ''), message }),
      });
      const text = await res.text();
      let body: any;
      try { body = JSON.parse(text); } catch { body = null; }

      if (res.ok && body?.status === 'success') {
        const messageId = body?.message_id ?? body?.data?.message_id ?? body?.messages?.[0]?.message_id;
        logger.info(`[SMS] Sent via Yoola to ${maskPhone(phone)}`);
        return { sent: true, messageId: messageId != null ? String(messageId) : undefined };
      }

      // A named refusal (no credits, bad number, bad key): retrying will not
      // change it. A 5xx is the gateway's own trouble and is worth one more go.
      lastError = body?.message || body?.error || `HTTP ${res.status}`;
      if (res.status >= 500 && attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      break;
    } catch (e: any) {
      lastError = e?.name === 'AbortError' ? 'timed out' : (e?.message || 'network error');
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  logger.error(`[SMS] Yoola failed to ${maskPhone(phone)}: ${lastError}`);
  return { sent: false, error: lastError };
}

/**
 * Sends one message, retrying on transient failures.
 *
 * The retry is not defensive padding: the gateway intermittently returns
 * 401 for a request that succeeds moments later with identical credentials.
 * Observed repeatedly in testing. Without a retry roughly one message in
 * three would vanish with no error the user could act on.
 */
export async function sendSms(to: string, message: string): Promise<SmsResult> {
  if (getEnv().SMS_PROVIDER === 'yoola') {
    const key = yoolaKey();
    if (!key) {
      logger.warn('[SMS] Yoola selected but YOOLA_API_KEY is not set — skipping send');
      return { sent: false, error: 'SMS not configured' };
    }
    const yPhone = normalizeUgPhone(to);
    if (!yPhone) return { sent: false, error: `Unrecognised phone number: ${to}` };
    // Yoola has no sandbox, so test mode for everyone never reaches it.
    if (liveSendBlockedByTestMode(false)) {
      logger.info(`[SMS] TEST_MODE: not sending to ${maskPhone(yPhone)}`);
      return { sent: false, skipped: true, error: 'TEST_MODE: live SMS not sent' };
    }
    return sendViaYoola(yPhone, message, key);
  }

  const creds = credentials();
  if (!creds) {
    logger.warn('[SMS] Not configured — skipping send');
    return { sent: false, error: 'SMS not configured' };
  }

  const phone = normalizeUgPhone(to);
  if (!phone) {
    return { sent: false, error: `Unrecognised phone number: ${to}` };
  }

  if (liveSendBlockedByTestMode(creds.username === 'sandbox')) {
    logger.info(`[SMS] TEST_MODE: not sending to ${maskPhone(phone)}`);
    return { sent: false, skipped: true, error: 'TEST_MODE: live SMS not sent' };
  }

  // Sandbox is Africa's Talking' own test environment, reached through a
  // different host — sending sandbox credentials to the live endpoint gets
  // a flat auth rejection, not a sandboxed send.
  const url = creds.username === 'sandbox' ? AT_URL_SANDBOX : AT_URL_LIVE;

  const MAX_ATTEMPTS = 3;
  // Sign-in waits on this call, so it is time-boxed: each attempt gets at
  // most 6 s and all attempts together 10 s. Without a limit a hung gateway
  // held the person on "Continue" for as long as it liked.
  const ATTEMPT_TIMEOUT_MS = 6000;
  const deadline = Date.now() + 10000;
  let lastError = 'unknown error';

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) { lastError = lastError === 'unknown error' ? 'timed out' : lastError; break; }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(ATTEMPT_TIMEOUT_MS, remaining));
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        method: 'POST',
        headers: {
          apiKey: creds.apiKey,
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          username: creds.username,
          to: phone,
          message,
        }),
      });

      const text = await res.text();

      if (res.status === 401) {
        // The intermittent one. Worth another go.
        lastError = 'auth rejected';
        if (attempt < MAX_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        break;
      }

      let body: any;
      try { body = JSON.parse(text); } catch { body = null; }

      const recipient = body?.SMSMessageData?.Recipients?.[0];
      if (recipient?.status === 'Success') {
        logger.info(`[SMS] Sent to ${maskPhone(phone)} (${recipient.cost})`);
        return { sent: true, messageId: recipient.messageId, cost: recipient.cost };
      }

      // A named failure from the gateway — a bad sender ID, no credit, an
      // invalid number. Retrying will not change any of those.
      lastError = recipient?.status
        || body?.SMSMessageData?.Message
        || `HTTP ${res.status}`;
      break;
    } catch (e: any) {
      lastError = e?.name === 'AbortError' ? 'timed out' : (e?.message || 'network error');
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 400 * attempt));
        continue;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  logger.error(`[SMS] Failed to ${maskPhone(phone)}: ${lastError}`);
  return { sent: false, error: lastError };
}

/** The verification code sent when someone signs up or signs in. */
export async function sendOtpSms(phone: string, code: string): Promise<SmsResult> {
  return sendSms(
    phone,
    `${code} is your era92 Carwash verification code. It expires in 10 minutes. Do not share it with anyone.`
  );
}
