import crypto from 'crypto';
import { getEnv } from '@/config';
import { logger } from '@/app';
import { normalizeUgPhone, maskPhone } from '@/utils/sms';

/**
 * Flutterwave API v4 adapter: access token, mobile-money charge, charge
 * status, webhook signature. Nothing here touches the database —
 * payments/index.ts owns that — so tests can replace these functions.
 *
 * What the v4 docs say, and what this relies on (developer.flutterwave.com,
 * v4 pages: authentication, environments, api-headers, payment orchestrator
 * flow, charges, mobile networks, webhooks):
 *  - OAuth client credentials. POST the token URL (form-encoded client_id,
 *    client_secret, grant_type=client_credentials). A token lasts 10 minutes;
 *    refresh about a minute early.
 *  - One call charges mobile money: POST /orchestration/direct-charges with
 *    the customer, the mobile_money payment method, amount, currency and our
 *    reference (6–42 chars, letters, digits and hyphens, unique).
 *  - The answer is a charge (chg_…) with status pending / succeeded / failed /
 *    voided and a next_action: payment_instruction (a prompt on the phone —
 *    the customer approves with their PIN) or redirect_url (a Flutterwave
 *    page to open).
 *  - GET /charges/{id} is the authoritative status; a webhook only tells us
 *    to look again (the docs say to re-query before giving value).
 *
 * Not in the docs, so handled defensively:
 *  - Uganda's exact network names: looked up at run time from
 *    GET /mobile-networks?country=UG, falling back to "MTN" / "AIRTEL".
 *  - Whether X-Idempotency-Key / X-Trace-Id accept hyphens: ours are hex only.
 *
 * Credentials are looked up per organisation with a fall-back to Era92's own
 * (the env). Today every organisation resolves to the env account; giving an
 * organisation its own is then a change to `credentialsFor` alone.
 */

const BASE = {
  sandbox: 'https://developersandbox-api.flutterwave.com',
  live: 'https://f4bexperience.flutterwave.com',
};
const TOKEN_URL = 'https://idp.flutterwave.com/realms/flutterwave/protocol/openid-connect/token';
const UG_COUNTRY_CODE = '256';
const DEFAULT_EMAIL = 'payments@era92.com';

export interface FlwCreds {
  clientId: string;
  clientSecret: string;
  env: 'sandbox' | 'live';
  baseUrl: string;
  tokenUrl: string;
}

export function credentialsFor(_orgId?: string): FlwCreds | null {
  const env = getEnv();
  if (!env.FLW_CLIENT_ID || !env.FLW_CLIENT_SECRET) return null;
  return {
    clientId: env.FLW_CLIENT_ID,
    clientSecret: env.FLW_CLIENT_SECRET,
    env: env.FLW_ENV,
    baseUrl: (env.FLW_BASE_URL || BASE[env.FLW_ENV]).replace(/\/+$/, ''),
    tokenUrl: env.FLW_TOKEN_URL || TOKEN_URL,
  };
}

export function flutterwaveEnabled(): boolean {
  return credentialsFor() !== null;
}

/** The public address Flutterwave and the customer's browser reach us on. */
export function publicBase(): string {
  const url = getEnv().PUBLIC_API_URL;
  if (!url) throw new Error('PUBLIC_API_URL is not set');
  return url.replace(/\/+$/, '');
}

/**
 * A failure from Flutterwave (or from reaching it). `rejected` is true when
 * Flutterwave looked at the request and said no (4xx) — usually the number
 * or network — as opposed to being unreachable or broken (5xx, timeout).
 */
export class FlutterwaveError extends Error {
  readonly provider = 'flutterwave';
  constructor(message: string, readonly httpStatus: number, readonly rejected: boolean, readonly code?: string) {
    super(message);
  }
}

// The docs allow 12–255 alphanumeric characters for idempotency keys and
// trace ids; hex keeps clear of any doubt about hyphens.
const newId = () => crypto.randomBytes(16).toString('hex');

// ─── Access token ───────────────────────────────────────────────────────────

const tokenCache = new Map<string, { token: string; expires: number }>();

async function getToken(creds: FlwCreds, force = false): Promise<string> {
  const key = `${creds.tokenUrl}:${creds.clientId}`;
  const hit = tokenCache.get(key);
  if (!force && hit && hit.expires - 60_000 > Date.now()) return hit.token;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(creds.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        grant_type: 'client_credentials',
      }).toString(),
      signal: ctrl.signal,
    });
    const json: any = await res.json().catch(() => null);
    if (!res.ok || !json?.access_token) {
      // Never log the secret; the error text from the identity server is enough.
      throw new FlutterwaveError(`Flutterwave token request failed (${res.status}): ${json?.error_description || json?.error || 'no token'}`, res.status, false);
    }
    const lifetime = Number(json.expires_in) > 0 ? Number(json.expires_in) * 1000 : 10 * 60_000;
    tokenCache.set(key, { token: json.access_token, expires: Date.now() + lifetime });
    return json.access_token;
  } catch (err: any) {
    if (err instanceof FlutterwaveError) throw err;
    throw new FlutterwaveError(`Flutterwave token request failed: ${err?.name === 'AbortError' ? 'timed out' : err?.message}`, 0, false);
  } finally {
    clearTimeout(timer);
  }
}

// ─── API calls ──────────────────────────────────────────────────────────────

async function call(creds: FlwCreds, path: string, init: { method?: string; body?: unknown; idempotencyKey?: string } = {}, retried = false): Promise<any> {
  const token = await getToken(creds, retried);
  const env = getEnv();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const res = await fetch(`${creds.baseUrl}${path}`, {
      method: init.method || 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Trace-Id': newId(),
        ...(init.idempotencyKey ? { 'X-Idempotency-Key': init.idempotencyKey } : {}),
        ...(creds.env === 'sandbox' && env.FLW_SCENARIO_KEY ? { 'X-Scenario-Key': env.FLW_SCENARIO_KEY } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }

    // A token can be revoked before it expires: get a fresh one, once. The
    // idempotency key makes the repeat safe for a charge.
    if (res.status === 401 && !retried) return call(creds, path, init, true);

    if (!res.ok || json?.status === 'failed') {
      const e = json?.error || {};
      const detail = e.message || json?.message || text.slice(0, 200);
      const fields = Array.isArray(e.validation_errors) && e.validation_errors.length
        ? ` [${e.validation_errors.map((v: any) => `${v.field_name || v.field || ''}: ${v.message || ''}`).join('; ')}]`
        : '';
      throw new FlutterwaveError(`Flutterwave ${path} failed (${res.status}): ${detail}${fields}`, res.status, res.status >= 400 && res.status < 500, e.code ? String(e.code) : undefined);
    }
    return json;
  } catch (err: any) {
    if (err instanceof FlutterwaveError) throw err;
    throw new FlutterwaveError(`Flutterwave ${path} failed: ${err?.name === 'AbortError' ? 'timed out' : err?.message}`, 0, false);
  } finally {
    clearTimeout(timer);
  }
}

// ─── Networks ───────────────────────────────────────────────────────────────

export type Network = 'mtn' | 'airtel';

/**
 * The network a Ugandan number belongs to, from its prefix — used when the
 * app doesn't say (builds from before the choice was sent). Numbers moved to
 * another network keep their old prefix, so the app's own choice wins.
 */
export function networkFromPhone(e164: string): Network | null {
  const p = e164.replace(/^\+256/, '').slice(0, 2);
  if (['76', '77', '78', '39', '31'].includes(p)) return 'mtn';
  if (['70', '74', '75', '20'].includes(p)) return 'airtel';
  return null;
}

// Flutterwave's own name for each network in Uganda, from its API, for a day.
const networkCache = new Map<string, { at: number; values: Partial<Record<Network, string>> }>();

async function networkValue(creds: FlwCreds, which: Network): Promise<string> {
  const fallback = which === 'mtn' ? 'MTN' : 'AIRTEL';
  const key = `${creds.baseUrl}:UG`;
  let hit = networkCache.get(key);
  if (!hit || Date.now() - hit.at > 24 * 3600_000) {
    try {
      const r = await call(creds, '/mobile-networks?country=UG');
      const list: any[] = Array.isArray(r?.data) ? r.data : [];
      const values: Partial<Record<Network, string>> = {};
      for (const n of list) {
        const label = `${n?.network || ''} ${n?.name || ''}`;
        const value = String(n?.network || n?.name || '');
        if (!value) continue;
        if (/mtn/i.test(label) && !values.mtn) values.mtn = value;
        if (/airtel/i.test(label) && !values.airtel) values.airtel = value;
      }
      hit = { at: Date.now(), values };
      networkCache.set(key, hit);
    } catch (err: any) {
      logger.warn({ err: String(err?.message) }, '[FLW] could not list Uganda networks, using defaults');
      return fallback;
    }
  }
  return hit.values[which] || fallback;
}

// ─── Charges ────────────────────────────────────────────────────────────────

export type NextAction =
  | { type: 'payment_instruction'; note: string | null }
  | { type: 'redirect_url'; url: string }
  | { type: string };

export interface ChargeResult {
  chargeId: string;
  /** Ours: settled one way or the other, or still waiting on the customer. */
  state: 'succeeded' | 'failed' | 'pending';
  /** Flutterwave's own word: pending, succeeded, failed, voided. */
  status: string;
  nextAction: NextAction | null;
  amount: number | null;
  currency: string | null;
  /** The network Flutterwave says was charged. */
  network: string | null;
  /** The processor's message, e.g. why a charge failed. */
  processorMessage: string | null;
  reference: string | null;
  env: 'sandbox' | 'live';
}

function toResult(d: any, env: 'sandbox' | 'live'): ChargeResult {
  const status = String(d?.status || 'pending').toLowerCase();
  const state = status === 'succeeded' ? 'succeeded' : status === 'failed' || status === 'voided' ? 'failed' : 'pending';

  // next_action is documented as { type, <type>: {...} }; read the flat shape
  // too, in case a response is simpler than the reference page.
  const na = d?.next_action;
  let nextAction: NextAction | null = null;
  if (na?.type === 'payment_instruction') {
    nextAction = { type: 'payment_instruction', note: na.payment_instruction?.note ?? na.note ?? null };
  } else if (na?.type === 'redirect_url') {
    const url = na.redirect_url?.url ?? (typeof na.redirect_url === 'string' ? na.redirect_url : null) ?? na.url ?? null;
    nextAction = url ? { type: 'redirect_url', url } : { type: 'redirect_url' } as NextAction;
  } else if (na?.type) {
    nextAction = { type: String(na.type) };
  }

  const mm = d?.payment_method_details?.mobile_money || d?.payment_method?.mobile_money || {};
  return {
    chargeId: String(d?.id || ''),
    state,
    status,
    nextAction,
    amount: d?.amount != null ? Number(d.amount) : null,
    currency: d?.currency ? String(d.currency) : null,
    network: mm.network ? String(mm.network) : null,
    processorMessage: d?.processor_response?.message ? String(d.processor_response.message) : null,
    reference: d?.reference ? String(d.reference) : null,
    env,
  };
}

export interface StartChargeInput {
  /** Ours, unique: 6–42 letters, digits and hyphens. */
  reference: string;
  amountUgx: number;
  /** Any form normalizeUgPhone accepts. */
  phone: string;
  network: Network;
  /** Where the customer's browser goes after a redirect_url step. */
  redirectUrl?: string;
  meta?: Record<string, string>;
  orgId?: string;
  /** One per attempt: a retry of the same request is then not a second charge. */
  idempotencyKey: string;
}

/** Charges the customer's mobile money. The answer is usually still pending. */
export async function startCharge(input: StartChargeInput): Promise<ChargeResult> {
  const creds = credentialsFor(input.orgId);
  if (!creds) throw new FlutterwaveError('Flutterwave is not configured', 0, false);
  const e164 = normalizeUgPhone(input.phone);
  if (!e164) throw new FlutterwaveError('Not a Ugandan mobile number', 422, true);
  const local = e164.slice(4); // 9 digits, no country code
  const network = await networkValue(creds, input.network);

  const r = await call(creds, '/orchestration/direct-charges', {
    method: 'POST',
    idempotencyKey: input.idempotencyKey,
    body: {
      amount: Math.round(input.amountUgx),
      currency: 'UGX',
      reference: input.reference,
      customer: {
        email: getEnv().FLW_CUSTOMER_EMAIL || DEFAULT_EMAIL,
        phone: { country_code: UG_COUNTRY_CODE, number: local },
      },
      payment_method: {
        type: 'mobile_money',
        mobile_money: { country_code: UG_COUNTRY_CODE, network, phone_number: local },
      },
      ...(input.redirectUrl ? { redirect_url: input.redirectUrl } : {}),
      ...(input.meta ? { meta: input.meta } : {}),
    },
  });
  const result = toResult(r?.data, creds.env);
  if (!result.chargeId) throw new FlutterwaveError('Flutterwave returned no charge id', 502, false);
  logger.info({ reference: input.reference, chargeId: result.chargeId, status: result.status, next: result.nextAction?.type, phone: maskPhone(e164) }, '[FLW] charge started');
  return result;
}

/**
 * The authoritative answer for a charge. A webhook is only a hint to call
 * this: nothing in a webhook body is acted on directly.
 */
export async function getCharge(chargeId: string, orgId?: string): Promise<ChargeResult> {
  const creds = credentialsFor(orgId);
  if (!creds) throw new FlutterwaveError('Flutterwave is not configured', 0, false);
  const r = await call(creds, `/charges/${encodeURIComponent(chargeId)}`);
  const result = toResult(r?.data, creds.env);
  logger.info({ chargeId, status: result.status }, '[FLW] status');
  return result;
}

// ─── Transfers (payouts to a worker's mobile money) ─────────────────────────
//
// From the v4 "Initiate an Orchestrator transfer" page (POST /direct-transfers)
// and "Retrieve a transfer" (GET /transfers/{id}). Not confirmed against a
// live Uganda payout yet, so read these as the first thing to check when the
// first real withdrawal is tried:
//  - msisdn is sent with the country code (2567…), digits only: the page's
//    only example has one. If Flutterwave wants it local, change `msisdn`.
//  - the network is looked up from /mobile-networks like for charges.
//  - status words: NEW / PENDING / INITIATED = still going, SUCCESSFUL = sent,
//    FAILED / CANCELLED = not sent.
//  - the account needs Transfers-via-API switched on in the dashboard, this
//    server's IP whitelisted, and a funded UGX balance.

export interface TransferResult {
  transferId: string;
  /** Ours: sent, not sent, or still going. */
  state: 'succeeded' | 'failed' | 'pending';
  /** Flutterwave's own word: NEW, PENDING, SUCCESSFUL, FAILED… */
  status: string;
  /** Why it failed, when Flutterwave says. */
  failureReason: string | null;
  /** The fee Flutterwave took, if it says. */
  fee: number | null;
}

function toTransferResult(d: any): TransferResult {
  const status = String(d?.status || 'PENDING').toUpperCase();
  const state = status === 'SUCCESSFUL' || status === 'SUCCEEDED' ? 'succeeded'
    : status === 'FAILED' || status === 'CANCELLED' || status === 'CANCELED' ? 'failed'
    : 'pending';
  const why = d?.provider_response?.message ?? d?.complete_message ?? d?.processor_response?.message ?? null;
  return {
    transferId: String(d?.id || ''),
    state,
    status,
    failureReason: state === 'failed' ? (why ? String(why).slice(0, 300) : 'The payout was declined') : null,
    fee: d?.fee != null && Number.isFinite(Number(d.fee)) ? Number(d.fee) : null,
  };
}

export interface StartTransferInput {
  /** Ours, unique: 6–42 letters, digits and hyphens. */
  reference: string;
  amountUgx: number;
  phone: string;
  network: Network;
  /** The registered name where we have it, else the worker's own. */
  recipientName: string;
  narration?: string;
  /** Same key on every retry of the same payout: it is then never sent twice. */
  idempotencyKey: string;
  orgId?: string;
}

/** Sends UGX to a mobile-money number. The answer is usually still pending. */
export async function startTransfer(input: StartTransferInput): Promise<TransferResult> {
  const creds = credentialsFor(input.orgId);
  if (!creds) throw new FlutterwaveError('Flutterwave is not configured', 0, false);
  const e164 = normalizeUgPhone(input.phone);
  if (!e164) throw new FlutterwaveError('Not a Ugandan mobile number', 422, true);
  const network = await networkValue(creds, input.network);

  const parts = input.recipientName.trim().split(/\s+/).filter(Boolean);
  const first = parts[0] || 'Worker';
  const last = parts.length > 1 ? parts.slice(1).join(' ') : first;

  const r = await call(creds, '/direct-transfers', {
    method: 'POST',
    idempotencyKey: input.idempotencyKey,
    body: {
      action: 'instant',
      type: 'mobile_money',
      reference: input.reference,
      narration: (input.narration || 'era92 Carwash withdrawal').slice(0, 180),
      payment_instruction: {
        source_currency: 'UGX',
        destination_currency: 'UGX',
        amount: { value: Math.round(input.amountUgx), applies_to: 'destination_currency' },
        recipient: {
          type: 'mobile_money',
          name: { first, last },
          mobile_money: { network, country: 'UG', msisdn: e164.replace(/\D/g, '') },
        },
      },
    },
  });
  const result = toTransferResult(r?.data);
  if (!result.transferId) throw new FlutterwaveError('Flutterwave returned no transfer id', 502, false);
  logger.info({ reference: input.reference, transferId: result.transferId, status: result.status, phone: maskPhone(e164) }, '[FLW] transfer started');
  return result;
}

/** The authoritative answer for a transfer we started. */
export async function getTransfer(transferId: string, orgId?: string): Promise<TransferResult> {
  const creds = credentialsFor(orgId);
  if (!creds) throw new FlutterwaveError('Flutterwave is not configured', 0, false);
  const r = await call(creds, `/transfers/${encodeURIComponent(transferId)}`);
  const result = toTransferResult(r?.data);
  logger.info({ transferId, status: result.status }, '[FLW] transfer status');
  return result;
}

// ─── Wallet balance (what payouts can draw on) ──────────────────────────────
//
// From the v4 "Fetch a currency's wallet balance" page: GET /wallets/balances/
// {currency} with X-Trace-Id, answering { status, message, data: { currency,
// available_balance } }. The docs call available_balance "your balance for
// transfers": it is the number a payout is checked against. Read-only.

export interface WalletBalance {
  currency: string;
  /** Whole units of the currency (UGX has no cents). */
  available: number;
}

export async function getWalletBalance(currency = 'UGX', orgId?: string): Promise<WalletBalance> {
  const creds = credentialsFor(orgId);
  if (!creds) throw new FlutterwaveError('Flutterwave is not configured', 0, false);
  const r = await call(creds, `/wallets/balances/${encodeURIComponent(currency)}`);
  const available = Number(r?.data?.available_balance);
  if (!Number.isFinite(available)) throw new FlutterwaveError('Flutterwave returned no balance', 502, false);
  logger.info({ currency, available }, '[FLW] wallet balance');
  return { currency: String(r?.data?.currency || currency), available: Math.floor(available) };
}

/** The app only distinguishes MTN and Airtel. */
export function channelFor(network: string | null): Network {
  return /airtel/i.test(network || '') ? 'airtel' : 'mtn';
}

// ─── Webhooks ───────────────────────────────────────────────────────────────

/**
 * Checks the `flutterwave-signature` header: HMAC-SHA256 of the exact raw
 * body with the dashboard's secret hash, base64 (the v4 webhooks page).
 * Some of the same page's samples compare the header to the secret hash
 * itself, so that form is accepted too — both need the secret.
 *
 * null when no secret hash is configured: the caller still only re-queries
 * Flutterwave, so an unsigned webhook can cause a status check, never a
 * payment.
 */
export function verifyWebhookSignature(rawBody: Buffer | undefined, header: string | undefined): boolean | null {
  const secret = getEnv().FLW_WEBHOOK_SECRET_HASH;
  if (!secret) return null;
  if (!header || !rawBody) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
  const same = (a: string, b: string) => {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };
  return same(header, expected) || same(header, secret);
}
