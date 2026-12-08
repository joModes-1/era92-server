import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { getPool } from '@/db';
import { getEnv } from '@/config';
import { logger } from '@/app';
import { createAppError } from '@/middleware/errorHandler';
import { notify } from '@/modules/notify';
import { normalizeUgPhone } from '@/utils/sms';
import {
  startCharge, getCharge, flutterwaveEnabled, channelFor, publicBase, networkFromPhone,
  verifyWebhookSignature, FlutterwaveError, ChargeResult,
} from './flutterwave';

/**
 * Online payment of a wash through Flutterwave (API v4, mobile money).
 *
 *   POST /me/payments           client: charge their MTN / Airtel number
 *   GET  /me/payments/:id       client: where is this payment
 *   GET  /me/payments/available client: is online payment switched on
 *   POST /payments/webhook      Flutterwave: "something changed" (public, signed)
 *   GET  /payments/return       where the customer's browser lands after a
 *                               Flutterwave page (only when one is needed)
 *
 * Paying does not settle the wash. It marks it paid, so the worker is told
 * there is nothing to collect and confirms with one tap; the wallet and
 * commission rules in settlement stay exactly as they were.
 *
 * Every outcome comes from asking Flutterwave (GET /charges/{id}); the
 * webhook, the return page and the app's polling only decide WHEN to ask.
 *
 * payments.order_tracking_id holds Flutterwave's charge id (chg_…); the
 * column kept its PesaPal-era name. Rows from PesaPal stay as history.
 */

const PROVIDER = 'flutterwave';

/**
 * Records what Flutterwave said about a payment. Idempotent and safe to run
 * concurrently: the webhook, the return page and polling may all call it.
 */
async function applyResult(paymentId: string, r: ChargeResult): Promise<any> {
  const pool = getPool();
  if (r.state === 'pending') {
    const cur = await pool.query(`SELECT * FROM payments WHERE id = $1`, [paymentId]);
    return cur.rows[0] || null;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock so a webhook, the return page and a poll arriving together agree.
    const locked = await client.query(`SELECT * FROM payments WHERE id = $1 FOR UPDATE`, [paymentId]);
    const cur = locked.rows[0];
    if (!cur || cur.status !== 'pending') { await client.query('COMMIT'); return cur; }

    if (r.state === 'succeeded') {
      // The money that arrived must match what we asked for, in shillings,
      // or it is flagged and not credited.
      const wrongAmount = r.amount != null && Math.round(r.amount) !== Number(cur.amount_ugx);
      const wrongCurrency = r.currency != null && r.currency.toUpperCase() !== 'UGX';
      if (wrongAmount || wrongCurrency) {
        logger.error({ paymentId, asked: cur.amount_ugx, got: r.amount, currency: r.currency }, '[FLW] amount mismatch, not credited');
        await client.query(
          `UPDATE payments SET status = 'failed', provider_status = $2, updated_at = now() WHERE id = $1`,
          [paymentId, `Amount mismatch: ${r.amount} ${r.currency || ''}`.trim()]
        );
        await client.query('COMMIT');
        return { ...cur, status: 'failed' };
      }
      const channel = channelFor(r.network || cur.provider_method);
      await client.query(
        `UPDATE payments SET status = 'succeeded', provider_status = $2, provider_method = COALESCE($3, provider_method),
                confirmation_code = $4, paid_at = now(), updated_at = now() WHERE id = $1`,
        [paymentId, r.status, r.network, r.chargeId]
      );
      await client.query(
        `UPDATE washes SET paid_online_at = now(), online_payment_ref = $2, online_payment_method = $3,
                declared_payment_method = $3, updated_at = now() WHERE id = $1`,
        [cur.wash_id, r.chargeId, channel]
      );
      await client.query('COMMIT');
      notify('client', cur.client_id || '', 'payment_received', { wash_id: cur.wash_id, amount_ugx: cur.amount_ugx });
      return { ...cur, status: 'succeeded', provider_method: r.network || cur.provider_method };
    }

    await client.query(
      `UPDATE payments SET status = 'failed', provider_status = $2, updated_at = now() WHERE id = $1`,
      [paymentId, r.processorMessage || r.status]
    );
    await client.query('COMMIT');
    return { ...cur, status: 'failed', provider_status: r.processorMessage || r.status };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Brings a payment up to date with Flutterwave. */
export async function refreshPayment(paymentId: string): Promise<any> {
  const pool = getPool();
  const found = await pool.query(`SELECT * FROM payments WHERE id = $1`, [paymentId]);
  const p = found.rows[0];
  if (!p) return null;
  // Settled already, never reached Flutterwave, or an old PesaPal row:
  // nothing to ask.
  if (p.status !== 'pending' || !p.order_tracking_id || p.provider !== PROVIDER) return p;
  const r = await getCharge(p.order_tracking_id, p.org_id);
  return applyResult(paymentId, r);
}

// ─── Client routes (authenticated; mounted at /me/payments) ──────────────
export const clientPaymentRouter = Router();

/**
 * Where the customer's browser goes after a Flutterwave page: the app's own
 * link, which closes the in-app browser and drops them back in the app.
 * Only this app's scheme (or Expo Go's, in development) — anything else
 * would make /payments/return an open redirect.
 */
const APP_RETURN = /^(carwash92|exp):\/\/[\w\-.:/]*$/;

const startSchema = z.object({
  wash_id: z.string().uuid(),
  phone: z.string().max(20).optional(),
  // The network the customer chose. Builds from before this was sent leave
  // it out; the number's prefix decides then.
  network: z.enum(['mtn', 'airtel']).optional(),
  return_url: z.string().max(200).regex(APP_RETURN).optional(),
});

/**
 * GET /me/payments/available — whether mobile money can be paid in the app.
 * Lets the app hide MTN / Airtel when Flutterwave isn't configured, instead
 * of offering them and then failing with "not available yet". Declared
 * before GET /:id so "available" isn't read as a payment id.
 */
clientPaymentRouter.get('/available', (_req: Request, res: Response) => {
  res.json({ ok: true, data: { online: flutterwaveEnabled() } });
});

clientPaymentRouter.post('/', async (req: Request, res: Response, next: NextFunction) => {
  let paymentId: string | null = null;
  try {
    if (!req.actor || req.actor.type !== 'client') throw createAppError(403, 'FORBIDDEN', 'Client access required');
    if (!flutterwaveEnabled()) throw createAppError(503, 'PAYMENTS_OFF', 'Online payment is not available yet');
    const body = startSchema.parse(req.body);
    const pool = getPool();

    const phone = normalizeUgPhone(body.phone || '');
    if (!phone) throw createAppError(422, 'INVALID_PHONE', 'Enter the MTN or Airtel number to pay from');
    const network = body.network || networkFromPhone(phone);
    if (!network) throw createAppError(422, 'CHOOSE_NETWORK', 'Choose MTN or Airtel for this number');

    const w = await pool.query(
      `SELECT w.id, w.org_id, w.status, w.is_redemption, w.quoted_amount_ugx, w.points_value_ugx,
              w.paid_online_at, w.job_no
         FROM washes w WHERE w.id = $1 AND w.client_id = $2`,
      [body.wash_id, req.actor.sub]
    );
    const wash = w.rows[0];
    if (!wash) throw createAppError(404, 'NOT_FOUND', 'Wash not found');
    if (!['requested', 'in_progress', 'ready'].includes(wash.status)) throw createAppError(409, 'BAD_STATE', 'This wash is already closed');
    if (wash.paid_online_at) throw createAppError(409, 'ALREADY_PAID', 'This wash is already paid');

    const amount = wash.is_redemption ? 0 : Math.max(0, Number(wash.quoted_amount_ugx) - Number(wash.points_value_ugx || 0));
    if (amount <= 0) throw createAppError(422, 'NOTHING_TO_PAY', 'There is nothing to pay for this wash');

    // Our reference: unique, 6–42 letters, digits and hyphens (Flutterwave's rule).
    const ref = `CW-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`.toUpperCase();

    // The row exists before Flutterwave is called, so a webhook that arrives
    // before this request finishes still finds it (by reference).
    const env = getEnv().FLW_ENV;
    const ins = await pool.query(
      `INSERT INTO payments (org_id, wash_id, client_id, provider, environment, merchant_reference, amount_ugx, payer_phone, provider_method)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [wash.org_id, wash.id, req.actor.sub, PROVIDER, env, ref, amount, phone, network]
    );
    paymentId = ins.rows[0].id as string;

    const charge = await startCharge({
      reference: ref,
      amountUgx: amount,
      phone,
      network,
      redirectUrl: `${publicBase()}/api/v1/payments/return?ref=${encodeURIComponent(ref)}`
        + (body.return_url ? `&app=${encodeURIComponent(body.return_url)}` : ''),
      meta: { wash_id: wash.id, ...(wash.job_no ? { job_no: String(wash.job_no) } : {}) },
      orgId: wash.org_id,
      // One per attempt: a network retry of this same request is not a second charge.
      idempotencyKey: crypto.createHash('sha256').update(ref).digest('hex'),
    });
    await pool.query(
      `UPDATE payments SET order_tracking_id = $2, provider_status = $3, updated_at = now() WHERE id = $1`,
      [paymentId, charge.chargeId, charge.status]
    );

    // Rarely settled at once (already approved, or refused outright).
    const now = charge.state === 'pending' ? null : await applyResult(paymentId, charge);
    if (now?.status === 'failed') {
      throw createAppError(402, 'PAYMENT_DECLINED', charge.processorMessage
        ? `The payment did not go through: ${charge.processorMessage}`
        : 'The payment did not go through. You have not been charged. Try again.');
    }

    const na = charge.nextAction as any;
    res.json({
      ok: true,
      data: {
        payment_id: paymentId,
        amount_ugx: amount,
        environment: charge.env,
        status: now?.status || 'pending',
        // What the customer does next:
        //  'payment_instruction' — approve the prompt on their phone (PIN);
        //  'redirect_url'        — open redirect_url and finish there.
        next_action: na?.type || null,
        instruction: na?.type === 'payment_instruction' ? (na.note || null) : null,
        redirect_url: na?.type === 'redirect_url' ? (na.url || null) : null,
      },
    });
  } catch (err: any) {
    // The attempt never became a charge: close the row so it isn't left pending.
    if (paymentId && err instanceof FlutterwaveError) {
      await getPool().query(
        `UPDATE payments SET status = 'failed', provider_status = $2, updated_at = now() WHERE id = $1 AND status = 'pending'`,
        [paymentId, err.message.slice(0, 300)]
      ).catch(() => {});
    }
    if (err?.name === 'ZodError') { next(createAppError(400, 'VALIDATION_ERROR', 'Request validation failed', err.errors)); return; }
    if (err instanceof FlutterwaveError) {
      logger.error({ err: err.message, status: err.httpStatus }, '[FLW] could not start payment');
      next(err.rejected
        ? createAppError(422, 'PAYMENT_REJECTED', 'This number could not be charged. Check the number and the network (MTN or Airtel), then try again.')
        : createAppError(502, 'PAYMENT_PROVIDER', 'Could not reach the payment provider. Try again.'));
      return;
    }
    if (!err?.status && !err?.statusCode && /PUBLIC_API_URL/.test(String(err?.message))) {
      logger.error({ err: String(err.message) }, '[FLW] PUBLIC_API_URL missing');
      next(createAppError(502, 'PAYMENT_PROVIDER', 'Could not reach the payment provider. Try again.'));
      return;
    }
    next(err);
  }
});

clientPaymentRouter.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!req.actor || req.actor.type !== 'client') throw createAppError(403, 'FORBIDDEN', 'Client access required');
    const own = await getPool().query(`SELECT id FROM payments WHERE id = $1 AND client_id = $2`, [req.params.id, req.actor.sub]);
    if (own.rows.length === 0) throw createAppError(404, 'NOT_FOUND', 'Payment not found');
    // Ask Flutterwave now, so the app does not wait for the webhook. If it
    // can't be reached, answer with what we know; the next poll asks again.
    let p: any;
    try {
      p = await refreshPayment(String(req.params.id));
    } catch (err: any) {
      if (!(err instanceof FlutterwaveError)) throw err;
      logger.warn({ err: err.message }, '[FLW] status check failed, answering from the database');
      p = (await getPool().query(`SELECT * FROM payments WHERE id = $1`, [req.params.id])).rows[0];
    }
    // paid_with: the network Flutterwave says was charged, for the receipt.
    res.json({ ok: true, data: { id: p.id, status: p.status, amount_ugx: p.amount_ugx, wash_id: p.wash_id, paid_with: p.provider_method || null, failure_reason: p.status === 'failed' ? p.provider_status || null : null } });
  } catch (err) {
    next(err);
  }
});

// ─── Public routes (Flutterwave and the customer's browser; mounted at /payments) ──
export const publicPaymentRouter = Router();

/**
 * POST /payments/webhook — Flutterwave says a charge changed. Signed with the
 * dashboard's secret hash (flutterwave-signature). The body only locates a
 * payment we created; the outcome comes from asking Flutterwave. Answers 200
 * quickly (Flutterwave retries otherwise) unless the signature is wrong.
 */
publicPaymentRouter.post('/webhook', async (req: Request, res: Response) => {
  const signed = verifyWebhookSignature((req as any).rawBody, req.header('flutterwave-signature') || undefined);
  if (signed === false) {
    logger.warn('[FLW] webhook with a bad signature ignored');
    res.status(401).json({ ok: false });
    return;
  }
  if (signed === null) logger.warn('[FLW] FLW_WEBHOOK_SECRET_HASH not set: webhook accepted unsigned (it only triggers a status check)');

  const d = req.body?.data || {};
  const chargeId = typeof d.id === 'string' ? d.id : '';
  const ref = typeof d.reference === 'string' ? d.reference : '';
  try {
    if (chargeId || ref) {
      const row = await getPool().query(
        `SELECT id FROM payments WHERE provider = $3 AND (order_tracking_id = $1 OR merchant_reference = $2) LIMIT 1`,
        [chargeId, ref, PROVIDER]
      );
      if (row.rows[0]) {
        // A webhook can beat our own request to record the charge id.
        if (chargeId) {
          await getPool().query(
            `UPDATE payments SET order_tracking_id = $2 WHERE id = $1 AND order_tracking_id IS NULL`,
            [row.rows[0].id, chargeId]
          );
        }
        await refreshPayment(row.rows[0].id);
      }
    }
  } catch (err: any) {
    // Logged, still 200: our own polling will catch up, and a retry storm
    // from Flutterwave would not help.
    logger.error({ err: String(err?.message) }, '[FLW] webhook handling failed');
  }
  res.status(200).json({ ok: true });
});

publicPaymentRouter.get('/return', async (req: Request, res: Response) => {
  const ref = String(req.query.ref || '');
  let message = 'Thank you. You can close this page and go back to the era92 Carwash app.';
  try {
    const row = await getPool().query(`SELECT id FROM payments WHERE merchant_reference = $1`, [ref]);
    if (row.rows[0]) {
      const p = await refreshPayment(row.rows[0].id);
      if (p?.status === 'succeeded') message = 'Payment received. Go back to the era92 Carwash app.';
      else if (p?.status === 'failed') message = 'The payment did not go through. Go back to the app to try again.';
    }
  } catch { /* informational page; the app polls for the real status */ }

  // Paid from the phone app: hand straight back to it. The in-app browser
  // is waiting for exactly this link, closes, and the app checks the status
  // itself — nothing in the link is trusted. The page below stays as the
  // fallback for the website and for a browser that won't follow the link.
  const app = String(req.query.app || '');
  if (APP_RETURN.test(app)) {
    const sep = app.includes('?') ? '&' : '?';
    res.redirect(302, `${app}${sep}ref=${encodeURIComponent(ref)}`);
    return;
  }
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>era92 Carwash</title>
<style>body{font-family:system-ui,sans-serif;background:#F3F2FA;color:#121628;display:grid;place-items:center;min-height:100vh;margin:0}
.c{background:#fff;border-radius:20px;padding:32px 28px;max-width:360px;text-align:center;box-shadow:0 8px 28px rgba(60,30,150,.12)}
h1{font-size:20px;margin:0 0 8px}p{color:#4A5169;line-height:1.5;margin:0}</style></head>
<body><div class="c"><h1>era92 Carwash</h1><p>${message}</p></div></body></html>`);
});
