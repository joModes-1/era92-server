import { Router, Request, Response, NextFunction } from 'express';
import { getPool } from '@/db';
import { getEnv } from '@/config';
import { authenticate } from '@/middleware/auth';
import { requirePlatform } from '@/middleware/requirePlatform';
import { recentPayoutChecks, runPayoutBalanceCheck } from '@/modules/wallet/payoutBalance';

/**
 * The platform's view of "is there enough in Flutterwave for what workers are
 * owed" (modules/wallet/payoutBalance). Platform admins only: the Flutterwave
 * account is the platform's, not any one organisation's.
 */
const router = Router();
router.use(authenticate, requirePlatform);

/** GET /platform/payout-balance — the latest check and the few before it. */
router.get('/payout-balance', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const env = getEnv();
    const checks = await recentPayoutChecks(getPool(), 14);
    res.json({
      ok: true,
      data: {
        latest: checks[0] ?? null,
        history: checks,
        buffer_ugx: env.PAYOUT_BALANCE_BUFFER_UGX,
        // Whether withdrawals actually pay out through Flutterwave on this server.
        payouts: env.WITHDRAW_PROVIDER,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /platform/payout-balance/check — look now. A check made in the last 10
 * seconds is returned as it is, so a double click is one look at Flutterwave.
 */
router.post('/payout-balance/check', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const pool = getPool();
    const [last] = await recentPayoutChecks(pool, 1);
    if (last && Date.now() - new Date(last.checked_at).getTime() < 10_000) {
      return res.json({ ok: true, data: last });
    }
    res.json({ ok: true, data: await runPayoutBalanceCheck('manual', pool) });
  } catch (err) {
    next(err);
  }
});

export default router;
