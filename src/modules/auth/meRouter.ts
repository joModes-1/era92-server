import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { getPool } from '@/db';
import { createAppError } from '@/middleware/errorHandler';
import { authenticate } from '@/middleware/auth';

const router = Router();

const updateMeSchema = z.object({
  full_name: z.string().min(1).optional(),
  email: z.string().email().optional(),
  phone: z.string().min(1).optional(),
});

/**
 * GET /me
 * Returns current user info based on token type
 */
router.get('/', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const pool = getPool();
    const actor = req.actor!;

    if (actor.type === 'platform') {
      const result = await pool.query(
        'SELECT id, full_name, username, email, phone, status, must_change_password, last_login_at FROM platform_admins WHERE id = $1',
        [actor.sub]
      );
      if (result.rows.length === 0) {
        next(createAppError(404, 'NOT_FOUND', 'Admin not found'));
        return;
      }
      res.json({ ok: true, data: { ...result.rows[0], type: 'platform', role: 'sysadmin' } });
    } else if (actor.type === 'staff') {
      const result = await pool.query(
        `SELECT s.id, s.full_name, s.username, s.email, s.phone, s.role, s.status, s.must_change_password,
                s.on_duty, s.branch_id, s.org_id, b.name as branch_name, b.code as branch_code, o.name as org_name
         FROM staff_users s
         LEFT JOIN branches b ON s.branch_id = b.id
         JOIN organizations o ON s.org_id = o.id
         WHERE s.id = $1`,
        [actor.sub]
      );
      if (result.rows.length === 0) {
        next(createAppError(404, 'NOT_FOUND', 'Staff not found'));
        return;
      }
      res.json({ ok: true, data: result.rows[0] });
    } else if (actor.type === 'client') {
      // org_id/org_name were missing here — harmless while a client's own
      // screens never needed to know their org, but the branch-QR resolve
      // call needs it (a QR encodes org_id + branch code together, since
      // code is only unique per org) and had nothing to read it from.
      const result = await pool.query(
        `SELECT c.id, c.full_name, c.username, c.email, c.email_verified, c.status, c.phone,
                c.org_id, o.name as org_name
           FROM clients c
           JOIN organizations o ON c.org_id = o.id
          WHERE c.id = $1`,
        [actor.sub]
      );
      if (result.rows.length === 0) {
        next(createAppError(404, 'NOT_FOUND', 'Client not found'));
        return;
      }
      res.json({ ok: true, data: { ...result.rows[0], type: 'client' } });
    }
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /me
 * Self-service profile update (full_name, email, phone) for any actor type.
 */
router.patch('/', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = updateMeSchema.parse(req.body);
    const pool = getPool();
    const actor = req.actor!;

    const updates: string[] = [];
    const values: any[] = [];
    let idx = 1;
    if (data.full_name !== undefined) { updates.push(`full_name = $${idx++}`); values.push(data.full_name); }
    if (data.email !== undefined) { updates.push(`email = $${idx++}`); values.push(data.email); }
    // The phone number is the sign-in identity. Changing it here, with no
    // code sent to the new number, let anyone claim a number they don't own
    // (or lock themselves out with a typo). Staff numbers are changed by
    // their manager on the Staff screen; a client's is fixed to the number
    // they verified.
    if (data.phone !== undefined) {
      next(createAppError(400, 'PHONE_CHANGE_NOT_ALLOWED',
        'Your phone number is how you sign in, so it can\'t be changed here.'));
      return;
    }

    if (updates.length === 0) {
      next(createAppError(400, 'NO_CHANGES', 'No fields to update'));
      return;
    }
    updates.push(`updated_at = now()`);
    values.push(actor.sub);

    const table = actor.type === 'platform' ? 'platform_admins' : actor.type === 'staff' ? 'staff_users' : 'clients';

    if (data.email !== undefined) {
      const existing = await pool.query(
        `SELECT id FROM ${table} WHERE lower(email) = lower($1) AND id <> $2`,
        [data.email, actor.sub]
      );
      if (existing.rows.length > 0) {
        next(createAppError(409, 'EMAIL_EXISTS', 'Email already in use'));
        return;
      }
    }

    try {
      await pool.query(`UPDATE ${table} SET ${updates.join(', ')} WHERE id = $${idx}`, values);
    } catch (err: any) {
      if (err.code === '23505') {
        next(createAppError(409, 'EMAIL_EXISTS', 'Email already in use'));
        return;
      }
      throw err;
    }

    res.json({ ok: true, data: { message: 'Profile updated' } });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /me/duty { on_duty: boolean }
 * The worker home's "You're on duty" switch. Off means no new cars are
 * offered or auto-assigned, and this worker no longer holds up the others
 * under the fewest-jobs rule; cars already being washed stay theirs.
 */
router.put('/duty', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const actor = req.actor!;
    if (actor.type !== 'staff') {
      next(createAppError(403, 'FORBIDDEN', 'Only staff have a duty switch'));
      return;
    }
    if (typeof req.body?.on_duty !== 'boolean') {
      next(createAppError(400, 'VALIDATION_ERROR', 'on_duty must be true or false'));
      return;
    }
    await getPool().query(`UPDATE staff_users SET on_duty = $2 WHERE id = $1`, [actor.sub, req.body.on_duty]);
    res.json({ ok: true, data: { on_duty: req.body.on_duty } });
  } catch (err) { next(err); }
});

export default router;
