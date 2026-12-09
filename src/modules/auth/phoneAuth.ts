import { Router, Request, Response, NextFunction } from 'express';
import argon2 from 'argon2';
import crypto from 'crypto';
import { z } from 'zod';
import { getPool } from '@/db';
import { signAccessToken, signRefreshToken } from '@/utils/jwt';
import { createAppError } from '@/middleware/errorHandler';
import { sendOtpSms, normalizeUgPhone, displayUgPhone } from '@/utils/sms';
import { newClientName } from '@/modules/nameLookup';

/** Stored for a new client until they give their name. Never a fake person. */
const NEUTRAL_NAME = 'Customer';
import { getEnv } from '@/config';
import rateLimit from 'express-rate-limit';

const router = Router();

/**
 * One phone number, one code, every role.
 *
 * A number that matches an existing staff account (manager, worker,
 * orgadmin) logs that person straight in as themselves — the OTP is the
 * whole check, same trust level as the customer flow, by explicit choice:
 * this is faster for staff at the cost of the password no longer being a
 * second factor for that path. A number that matches an existing client
 * logs them in the same way. A number nobody recognises becomes a new
 * client, and only then is a name actually asked for — an existing person
 * never sees that screen, because their name is already on file.
 *
 * Checked in that order — staff, then client — because a phone number is
 * only supposed to belong to one identity; if it were ever recorded on
 * both a staff row and a client row, staff wins, since that is the more
 * privileged account and the one a manager would expect to reach.
 */

const OTP_RATE_LIMIT = 3;
const OTP_RATE_WINDOW = 60 * 60 * 1000;
const otpRateLimits = new Map<string, { count: number; windowStart: number }>();

/**
 * Three codes an hour is right for real numbers — it is what stops an
 * attacker walking a range, and what stops us paying for a flood of SMS.
 *
 * It is wrong for the test suites, which sign the same handful of seeded
 * numbers in dozens of times across seven files and would otherwise spend
 * their budget before the first suite finished. TEST_MODE already changes
 * this endpoint's behaviour (it returns the code in the response instead of
 * sending an SMS), so the limit rides on the same switch. Production never
 * sets TEST_MODE, so the real limit there is unchanged.
 */
function otpRateLimit(testWay: boolean): number {
  return testWay ? 1000 : OTP_RATE_LIMIT;
}

/**
 * Whether a number gets the test way (code in the response, no SMS, no
 * limits). With TEST_MODE_SCOPE=staff that is only staff and platform
 * numbers, so a client on a server that is being tested still gets a real,
 * rate-limited SMS and the response gives nothing away.
 */
function usesTestWay(isStaffOrPlatform: boolean, phone: string): boolean {
  const env = getEnv();
  return env.TEST_MODE && (env.TEST_MODE_SCOPE === 'all' || isStaffOrPlatform || isTestPhone(phone));
}

/** A number listed in TEST_PHONES (exact match, normalised), e.g. the demo client. */
function isTestPhone(phone: string): boolean {
  const list = getEnv().TEST_PHONES;
  if (!list) return false;
  return list.split(',').map((p) => normalizeUgPhone(p.trim())).filter(Boolean).includes(phone);
}

function checkOtpRateLimit(phone: string, testWay: boolean): void {
  const now = Date.now();
  const record = otpRateLimits.get(phone);
  if (!record || now - record.windowStart > OTP_RATE_WINDOW) {
    otpRateLimits.set(phone, { count: 1, windowStart: now });
    return;
  }
  if (record.count >= otpRateLimit(testWay)) {
    throw createAppError(429, 'OTP_RATE_LIMITED', 'Too many requests. Try again later.');
  }
  record.count++;
}

/**
 * The fixed code for an App Store / Play reviewer's number, or null for
 * everyone else. See REVIEW_PHONES in config.
 */
function reviewCodeFor(phone: string): string | null {
  const env = getEnv();
  if (!env.REVIEW_OTP || !env.REVIEW_PHONES) return null;
  const listed = env.REVIEW_PHONES.split(',')
    .map((p) => normalizeUgPhone(p.trim()))
    .filter(Boolean);
  return listed.includes(phone) ? env.REVIEW_OTP : null;
}

// crypto, not Math.random: a sign-in code must not be predictable.
function generateOtp(): string {
  return crypto.randomInt(0, 10000).toString().padStart(4, '0');
}

/**
 * Per-IP limits, on top of the per-phone one: without them one machine
 * could walk through many numbers, or hammer /verify. Off in TEST_MODE,
 * where the suites sign in hundreds of times from one address — but only
 * with TEST_MODE_SCOPE=all: with 'staff', clients get real SMS, and a
 * limit per address is what stops a flood of texts to other people's phones.
 */
const ipLimit = (max: number) => rateLimit({
  windowMs: 15 * 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  // Behind nginx without a forwarded address every request looks like it
  // comes from 127.0.0.1, and one shared limit would lock out everyone.
  // Better no per-IP limit than that; the per-phone limit still applies.
  skip: (req) => (getEnv().TEST_MODE && getEnv().TEST_MODE_SCOPE === 'all') || /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.ip || ''),
  validate: { trustProxy: false, xForwardedForHeader: false },
  handler: (_req, _res, next) => next(createAppError(429, 'RATE_LIMITED', 'Too many tries. Wait a few minutes and try again.')),
});
// Generous on purpose: Ugandan mobile networks put many phones behind one
// address (carrier NAT), and a branch's staff share its Wi-Fi at shift start.
// These stop one machine walking through numbers, not a busy branch.
const startLimiter = ipLimit(30);
const verifyLimiter = ipLimit(60);

const startSchema = z.object({ phone: z.string().min(9).max(20) });

/**
 * POST /auth/phone/start
 * Sends a code. Same shape whether the number is staff, client, or new, so
 * the response cannot be used to find out who has an account or what role
 * they hold. (`role` and `is_new` are added in TEST_MODE only, for the
 * test suites.)
 */
router.post('/start', startLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = startSchema.parse(req.body);
    const phone = normalizeUgPhone(data.phone);
    if (!phone) {
      next(createAppError(422, 'INVALID_PHONE', 'Enter a valid Ugandan mobile number'));
      return;
    }

    const pool = getPool();
    const reviewCode = reviewCodeFor(phone);

    // Who owns this number, looked up BEFORE anything is sent or counted: it
    // decides whether the number gets the test way or the real path.
    const platform = await pool.query(
      `SELECT id FROM platform_admins WHERE phone = $1 AND status = 'active' LIMIT 1`,
      [phone]
    );
    const isPlatform = platform.rows.length > 0;

    const staff = isPlatform
      ? { rows: [] as any[] }
      : await pool.query(
          `SELECT role FROM staff_users WHERE phone = $1 AND status = 'active' LIMIT 1`,
          [phone]
        );
    const isStaff = !isPlatform && staff.rows.length > 0;

    const client = isPlatform || isStaff
      ? { rows: [] as any[] }
      : await pool.query(`SELECT id FROM clients WHERE phone = $1 ORDER BY phone_verified DESC, created_at ASC LIMIT 1`, [phone]);
    const isExistingClient = !isPlatform && !isStaff && client.rows.length > 0;

    const testWay = usesTestWay(isPlatform || isStaff, phone);

    // Reviewers sign in and out many times; their code costs no SMS.
    if (!reviewCode) checkOtpRateLimit(phone, testWay);

    const otpCode = reviewCode ?? generateOtp();
    const otpHash = await argon2.hash(otpCode);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await pool.query(
      `INSERT INTO otp_codes (phone, code_hash, purpose, expires_at)
       VALUES ($1, $2, 'phone_login', $3)`,
      [phone, otpHash, expiresAt]
    );

    // A reviewer's number is never texted: the code is in the review notes.
    // With TEST_MODE_SCOPE=staff, a staff number is not texted either — the
    // code comes back in the response, and the number may belong to a real
    // person who should not get a text (or cost one) for a test account.
    // (With TEST_MODE_SCOPE=all, sendSms itself refuses a live send.)
    const sms: { sent: boolean; error?: string; skipped?: boolean } = reviewCode ? { sent: true }
      : (testWay && getEnv().TEST_MODE_SCOPE === 'staff') ? { sent: false, skipped: true }
      : await sendOtpSms(phone, otpCode);

    res.json({
      ok: true,
      data: {
        phone,
        phone_display: displayUgPhone(phone),
        // Tells the app whether to show the "your name" step next, and
        // what kind of account this code will sign in to. null means
        // "nobody has this number yet" — the only case that asks for a name.
        // Whether the number has an account, and which role, is only for
        // the test suites. In production it would let anyone look up who is
        // an admin or a manager by number; the app reads both from /verify.
        ...(testWay ? {
          is_new: !isPlatform && !isStaff && !isExistingClient,
          role: isPlatform ? 'sysadmin' : isStaff ? staff.rows[0].role : isExistingClient ? 'client' : null,
        } : {}),
        sent: sms.sent,
        // The gateway's own error text ("auth rejected", account details)
        // is for our logs, not the customer; the app shows its own message.
        // A send skipped on purpose (test way) is not a delivery failure.
        ...(sms.sent || sms.skipped ? {} : { delivery_error: 'SMS_NOT_SENT' }),
        ...(testWay && sms.skipped ? { sms_skipped: true } : {}),
        // Sandbox never reaches a real handset, so without this there would
        // be no way to actually get the code during testing. TEST_MODE
        // only: handing the code back lets anyone sign in as any number,
        // so a public server must run with TEST_MODE off.
        ...(testWay && !reviewCode ? { otp_code: otpCode } : {}),
      },
    });
  } catch (err) {
    next(err);
  }
});

const verifySchema = z.object({
  phone: z.string().min(9).max(20),
  code: z.string().length(4),
  // Only used when the number is genuinely new — an existing account of
  // any kind already has a name and this is ignored for it.
  full_name: z.string().min(1).max(120).optional(),
});

/**
 * POST /auth/phone/verify
 * Checks the code, then routes to whichever identity actually owns the
 * number: staff, an existing client, or (only then) a newly created one.
 */
router.post('/verify', verifyLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const pool = getPool();
  const conn = await pool.connect();
  try {
    const data = verifySchema.parse(req.body);
    const phone = normalizeUgPhone(data.phone);
    if (!phone) {
      next(createAppError(422, 'INVALID_PHONE', 'Enter a valid Ugandan mobile number'));
      return;
    }

    const otpResult = await conn.query(
      `SELECT id, code_hash, attempts, expires_at
         FROM otp_codes
        WHERE phone = $1 AND purpose = 'phone_login' AND consumed_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
      [phone]
    );
    if (otpResult.rows.length === 0) {
      next(createAppError(400, 'OTP_NOT_FOUND', 'No code found. Request a new one.'));
      return;
    }
    const otp = otpResult.rows[0];

    if (new Date(otp.expires_at) < new Date()) {
      next(createAppError(400, 'OTP_EXPIRED', 'That code has expired. Request a new one.'));
      return;
    }
    // Count the try BEFORE checking it, in one conditional update: checking
    // first let many guesses sent at once all pass the 'attempts < 5' test
    // before any of them was counted.
    const counted = await conn.query(
      'UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1 AND attempts < 5 RETURNING id',
      [otp.id]
    );
    if (counted.rows.length === 0) {
      next(createAppError(429, 'OTP_TOO_MANY_ATTEMPTS', 'Too many tries. Request a new code.'));
      return;
    }
    const valid = await argon2.verify(otp.code_hash, data.code);
    if (!valid) {
      next(createAppError(400, 'OTP_INVALID', 'That code is not right.'));
      return;
    }

    // A brand-new number becomes a client, and a client never types their
    // name: it comes from MTN / Airtel, or is made up — a placeholder while
    // no network keys are configured (modules/nameLookup).
    // Looked up BEFORE the transaction — with retries across two networks
    // it can take seconds, and a transaction must not sit open on a
    // phone company's API.
    let lookedUpName: string | null = null;
    // True when no real name was found: the stored name is the neutral
    // NEUTRAL_NAME and the app asks the person for theirs before going in.
    // A made-up name (a placeholder person, or user###) shown back to a new
    // customer read as a bug — and store review flags it.
    let nameNeeded = false;
    if (!data.full_name?.trim()) {
      const known = await conn.query(
        `SELECT 1 FROM platform_admins WHERE phone = $1
         UNION ALL SELECT 1 FROM staff_users WHERE phone = $1
         UNION ALL SELECT 1 FROM clients WHERE phone = $1
         LIMIT 1`,
        [phone]
      );
      if (known.rows.length === 0) {
        const result = await newClientName(phone);
        nameNeeded = result.source === 'placeholder' || result.source === 'generated';
        lookedUpName = nameNeeded ? NEUTRAL_NAME : result.name;
        console.log(`[NAME] new client name from ${result.source}`, result.attempts);
      }
    }

    await conn.query('BEGIN');
    // Conditional, so the same code used twice at once (a double-tap, made
    // likelier by the lookup above) can only sign in once.
    const consumed = await conn.query(
      'UPDATE otp_codes SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id',
      [otp.id]
    );
    if (consumed.rows.length === 0) {
      await conn.query('ROLLBACK');
      next(createAppError(400, 'OTP_NOT_FOUND', 'That code was already used. Request a new one.'));
      return;
    }

    // ── Platform admin wins the number first — the most privileged tier ──
    const platformRow = (await conn.query(
      `SELECT id, full_name, status FROM platform_admins WHERE phone = $1 LIMIT 1`,
      [phone]
    )).rows[0];

    if (platformRow) {
      if (platformRow.status !== 'active') {
        await conn.query('ROLLBACK');
        next(createAppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended'));
        return;
      }

      const tokenPayload = { sub: platformRow.id, type: 'platform' as const };
      const accessToken = signAccessToken(tokenPayload);
      const refreshToken = signRefreshToken(tokenPayload);
      const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
      const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      await conn.query(
        'INSERT INTO refresh_tokens (owner_type, owner_id, token_hash, expires_at) VALUES ($1,$2,$3,$4)',
        ['platform', platformRow.id, tokenHash, expiresAt]
      );
      // See the staff branch below: a phone-code sign-in proves identity,
      // and there is no password to change, so the old flag is cleared.
      await conn.query(
        'UPDATE platform_admins SET must_change_password = false, last_login_at = now() WHERE id = $1',
        [platformRow.id]
      );

      await conn.query('COMMIT');
      res.json({
        ok: true,
        data: {
          account_type: 'platform',
          role: 'sysadmin',
          access_token: accessToken,
          refresh_token: refreshToken,
          full_name: platformRow.full_name,
          phone_display: displayUgPhone(phone),
        },
      });
      return;
    }

    // ── Staff wins the number next, if it has it ──────────────────────
    const staffRow = (await conn.query(
      `SELECT id, org_id, branch_id, role, full_name, status
         FROM staff_users WHERE phone = $1 LIMIT 1`,
      [phone]
    )).rows[0];

    if (staffRow) {
      if (staffRow.status !== 'active') {
        await conn.query('ROLLBACK');
        next(createAppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended'));
        return;
      }

      const tokenPayload = {
        sub: staffRow.id, type: 'staff' as const,
        role: staffRow.role, org_id: staffRow.org_id, branch_id: staffRow.branch_id,
      };
      const accessToken = signAccessToken(tokenPayload);
      const refreshToken = signRefreshToken(tokenPayload);
      const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
      const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      await conn.query(
        'INSERT INTO refresh_tokens (owner_type, owner_id, token_hash, expires_at) VALUES ($1,$2,$3,$4)',
        ['staff', staffRow.id, tokenHash, expiresAt]
      );
      // Sign-in is phone + one-time code only; nothing in the app can change
      // a password. Accounts seeded or created under the old password flow
      // still carried must_change_password = true, and the auth gate then
      // answered 403 PASSWORD_CHANGE_REQUIRED to almost every staff request
      // with no way out. Proving the phone is the identity check now, so a
      // successful code sign-in clears the flag.
      await conn.query(
        'UPDATE staff_users SET must_change_password = false, last_login_at = now() WHERE id = $1',
        [staffRow.id]
      );

      await conn.query('COMMIT');
      res.json({
        ok: true,
        data: {
          account_type: 'staff',
          role: staffRow.role,
          access_token: accessToken,
          refresh_token: refreshToken,
          full_name: staffRow.full_name,
          phone_display: displayUgPhone(phone),
        },
      });
      return;
    }

    // ── Otherwise, a client — existing or new ────────────────────────
    let row = (await conn.query(
      `SELECT id, org_id, full_name, phone_verified FROM clients WHERE phone = $1
       ORDER BY phone_verified DESC, created_at ASC LIMIT 1`,
      [phone]
    )).rows[0];
    // Told to the app so it can show the new account (and the name it was
    // given) before going in; a returning client goes straight to home.
    //
    // A walk-in profile counts as new on its first sign-in: a worker made
    // it at the bay from the number alone (phone_verified false, name
    // "Customer"), so this is the person's first time in the app — they
    // see their account, with the points already on it, and give a name.
    const isNew = !row || !row.phone_verified;
    if (row && !row.phone_verified && row.full_name === NEUTRAL_NAME) nameNeeded = true;

    if (!row) {
      // Which organisation does a brand-new customer belong to?
      //
      // Nothing in a sign-up says: they type a phone number, and that is all.
      // This used to be `LIMIT 1` with no ORDER BY, so Postgres returned
      // whichever active org it felt like — in practice the SECOND one. Every
      // new customer landed in an org with no staff, and the moment a worker
      // scanned their code the wash was refused with WRONG_ORG, which the app
      // showed as "that code has expired". The code was fine; the customer was
      // in the wrong tenant.
      //
      // Until customers pick a branch at sign-up, the oldest active org is the
      // stable answer — it is the real one on a single-tenant deployment, and
      // deterministic on any other, which an unordered LIMIT 1 never was.
      const orgResult = await conn.query(
        "SELECT id FROM organizations WHERE status = 'active' ORDER BY created_at ASC LIMIT 1"
      );
      if (orgResult.rows.length === 0) {
        await conn.query('ROLLBACK');
        next(createAppError(500, 'NO_ORG', 'No active organization found'));
        return;
      }
      const orgId = orgResult.rows[0].id;
      const local = phone.replace('+256', '0');

      // Looked up before the transaction (see above). The generated
      // fallback covers the one case it wasn't: the number was claimed by
      // someone else between that check and here.
      const resolvedName = data.full_name?.trim() || lookedUpName || NEUTRAL_NAME;
      if (resolvedName === NEUTRAL_NAME) nameNeeded = true;

      row = (await conn.query(
        `INSERT INTO clients
           (org_id, full_name, phone, phone_verified,
            username, email, email_verified, password_hash)
         VALUES ($1, $2, $3, true, $4, $5, false, NULL)
         RETURNING id, org_id, full_name`,
        [orgId, resolvedName, phone, `u${local}`, `${local}@phone.local`]
      )).rows[0];
    } else {
      await conn.query(
        `UPDATE clients SET phone_verified = true, updated_at = now() WHERE id = $1`,
        [row.id]
      );
    }

    const tokenPayload = { sub: row.id, type: 'client' as const, org_id: row.org_id };
    const accessToken = signAccessToken(tokenPayload);
    const refreshToken = signRefreshToken(tokenPayload);
    const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await conn.query(
      'INSERT INTO refresh_tokens (owner_type, owner_id, token_hash, expires_at) VALUES ($1,$2,$3,$4)',
      ['client', row.id, tokenHash, expiresAt]
    );

    await conn.query('COMMIT');
    res.json({
      ok: true,
      data: {
        account_type: 'client',
        is_new: isNew,
        // Ask for their name (see nameNeeded above). Only for a new account.
        name_needed: isNew && nameNeeded,
        access_token: accessToken,
        refresh_token: refreshToken,
        full_name: row.full_name,
        phone: phone,
        phone_display: displayUgPhone(phone),
      },
    });
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    conn.release();
  }
});

export default router;
