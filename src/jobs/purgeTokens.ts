/**
 * purgeTokens — nightly.
 * Delete client_tokens that are consumed or expired and older than 7 days.
 */

import { getPool } from '@/db';

export async function runPurgeTokens(): Promise<void> {
  const pool = getPool();

  try {
    const result = await pool.query(`
      DELETE FROM client_tokens
      WHERE (consumed_at IS NOT NULL OR expires_at < now() - interval '7 days')
        AND created_at < now() - interval '7 days'
    `);

    console.log(`[JOB] purgeTokens: ${result.rowCount} token(s) purged`);

    // Sign-in codes. The privacy policy says they are deleted; they live
    // ten minutes, so a day's margin covers any audit of a failed sign-in.
    const otps = await pool.query(`DELETE FROM otp_codes WHERE created_at < now() - interval '1 day'`);
    // Spent or revoked sessions have no further use.
    const sessions = await pool.query(
      `DELETE FROM refresh_tokens WHERE (revoked_at IS NOT NULL OR expires_at < now()) AND created_at < now() - interval '7 days'`
    );
    console.log(`[JOB] purgeTokens: ${otps.rowCount} sign-in code(s), ${sessions.rowCount} old session(s) purged`);
  } catch (err: any) {
    console.error(`[JOB] purgeTokens error: ${err.message}`);
  }
}
