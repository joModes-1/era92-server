/**
 * Notification module — sends Expo push notifications.
 * Rule: notification failure must NEVER fail the triggering operation.
 * Send after commit, swallow-and-log every error.
 */

import { getPool } from '@/db';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_BATCH_SIZE = 100;

interface PushMessage {
  to: string;
  title: string;
  body: string;
  data?: Record<string, any>;
  sound?: string;
  /**
   * Expo's default is "normal" on Android, which the phone may hold back while
   * it sleeps in a pocket. A car waiting to be taken is time-critical, so those
   * go out as "high" and wake the phone.
   */
  priority?: 'default' | 'normal' | 'high';
}

/**
 * Send push notifications via Expo. Never throws — logs errors only.
 */
async function sendPush(messages: PushMessage[]): Promise<void> {
  if (messages.length === 0) return;

  try {
    // Send in batches of 100
    for (let i = 0; i < messages.length; i += EXPO_BATCH_SIZE) {
      const batch = messages.slice(i, i + EXPO_BATCH_SIZE);
      const response = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batch),
      });

      if (!response.ok) {
        console.error(`[NOTIFY] Expo push failed: ${response.status} ${await response.text()}`);
      }
    }
  } catch (err: any) {
    console.error(`[NOTIFY] Push send error: ${err.message}`);
  }
}

/**
 * Get push tokens for a user.
 */
async function getPushTokens(ownerType: string, ownerId: string): Promise<string[]> {
  const pool = getPool();
  const result = await pool.query(
    `SELECT push_token FROM devices WHERE owner_type = $1 AND owner_id = $2`,
    [ownerType, ownerId]
  );
  return result.rows.map((r: any) => r.push_token);
}

/**
 * notify() — the single entry point for all notifications.
 * Call AFTER the database transaction commits.
 */
export async function notify(
  recipientType: 'client' | 'staff',
  recipientId: string,
  event: string,
  payload: Record<string, any> = {}
): Promise<void> {
  if (!recipientId) return;

  const tokens = await getPushTokens(recipientType, recipientId);
  if (tokens.length === 0) return;

  const messages: PushMessage[] = [];

  switch (event) {
    case 'wash_started':
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Wash Started',
        body: `Your ${payload.vehicle_class || 'car'} wash (${payload.service_name || 'Full wash'}) is in progress. Quoted: UGX ${payload.amount_ugx || '...'}`,
        data: { event, wash_id: payload.wash_id, branch_name: payload.branch_name },
        sound: 'default',
      })));
      break;

    case 'ready_for_collection':
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Car Ready',
        body: `Your car is ready for collection at ${payload.branch_name || 'the bay'}`,
        data: { event, wash_id: payload.wash_id, job_no: payload.job_no },
        sound: 'default',
      })));
      break;

    case 'payment_received':
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Payment received',
        body: `We received UGX ${Number(payload.amount_ugx || 0).toLocaleString()}. Thank you.`,
        data: { event, wash_id: payload.wash_id },
        sound: 'default',
      })));
      break;

    case 'paid':
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Payment Confirmed',
        // Points replaced the stamp card, so the receipt reports what this
        // wash earned and the new balance instead of "Washes: n/7".
        body: `UGX ${payload.amount_ugx ?? '...'} paid. Receipt: ${payload.receipt_no || 'N/A'}.` +
          (payload.points_earned ? ` +${payload.points_earned} points (balance ${payload.points_balance}).` : ''),
        data: { event, wash_id: payload.wash_id, receipt_no: payload.receipt_no },
        sound: 'default',
      })));
      break;

    case 'reward_earned':
      messages.push(...tokens.map((to) => ({
        to,
        title: '🎉 Free Wash Earned!',
        body: `Your next wash is free! You now have ${payload.free_wash_credits || 1} free wash credit(s).`,
        data: { event, free_wash_credits: payload.free_wash_credits },
        sound: 'default',
      })));
      break;

    // "Wash 2 cars for the price of 1": the free car of the pair is done.
    // (There is no "reward unlocked" message any more — both cars are
    // booked together, so nothing is waiting to be earned.)
    case 'promo_used':
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Promo complete',
        body: 'Your free car from the 2-for-1 offer is done. Thanks for washing with us!',
        data: { event, wash_id: payload.wash_id, job_no: payload.job_no },
        sound: 'default',
      })));
      break;

    case 'job_collected_by':
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Job Collected',
        body: `Your job ${payload.job_no || ''} was collected by ${payload.collected_by_name || 'another worker'}. Amount: UGX ${payload.amount_ugx || '...'}`,
        data: { event, wash_id: payload.wash_id },
        sound: 'default',
      })));
      break;

    case 'job_paid_online':
      // The client paid by mobile money and the car closed itself.
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Paid by mobile money',
        body: `${payload.plate ? `${payload.plate}: ` : ''}the client has paid${payload.amount_ugx ? ` UGX ${Number(payload.amount_ugx).toLocaleString()}` : ''}. The car is closed, no slide needed.`,
        data: { event, wash_id: payload.wash_id },
        sound: 'default',
      })));
      break;

    case 'withdrawal_done':
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Withdrawal sent',
        body: `UGX ${Number(payload.amount_ugx || 0).toLocaleString()} was sent to ${payload.phone_display || 'your phone'}.`,
        data: { event, withdrawal_id: payload.withdrawal_id },
        sound: 'default',
      })));
      break;

    case 'withdrawal_failed':
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Withdrawal did not go through',
        body: `UGX ${Number(payload.amount_ugx || 0).toLocaleString()} to ${payload.phone_display || 'your phone'} could not be sent. The money is back in your account.`,
        data: { event, withdrawal_id: payload.withdrawal_id },
        sound: 'default',
        priority: 'high' as const,
      })));
      break;

    case 'wash_requested':
      // Fanned out by the caller to every worker with an open shift at the
      // branch — nobody is attached to the wash yet, so there is no single
      // "the worker" to notify. See POST /me/washes in clientWashRoutes.ts.
      messages.push(...tokens.map((to) => ({
        to,
        title: 'New wash request',
        body: `${payload.vehicle_class_name || 'A car'} — ${payload.service_name || 'wash'} is waiting to be accepted.`,
        data: { event, wash_id: payload.wash_id, job_no: payload.job_no },
        sound: 'default',
        priority: 'high' as const,
      })));
      break;

    case 'wash_assigned':
      // The accept window ran out and the dispatcher gave this job to the
      // worker — they did not tap anything, so tell them it is theirs.
      messages.push(...tokens.map((to) => ({
        to,
        title: 'New car assigned to you',
        body: `Job ${payload.job_no || ''}: ${payload.vehicle_class_name || 'a car'} — ${payload.service_name || 'wash'}.`,
        data: { event, wash_id: payload.wash_id, job_no: payload.job_no },
        sound: 'default',
        priority: 'high' as const,
      })));
      break;

    case 'unassigned_wash':
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Client waiting, no worker',
        body: `Job ${payload.job_no || ''} has waited ${payload.minutes || 0} minutes at ${payload.branch_name || 'the branch'} and nobody on site can take it.`,
        data: { event, wash_id: payload.wash_id, job_no: payload.job_no },
        sound: 'default',
      })));
      break;

    case 'wash_reversed':
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Wash Reversed',
        body: `A wash has been reversed. Reason: ${payload.reason || 'See manager'}`,
        data: { event, wash_id: payload.wash_id },
        sound: 'default',
      })));
      break;

    // ── Manager-facing operational alerts ──
    // These two exist because the nightly summary and the stale-wash alert
    // used to be sent as 'wash_started', passing their text through that
    // template's `service_name` slot. A manager's phone read "Wash Started —
    // Your Daily Summary wash (…) is in progress. Quoted: UGX 0". They are
    // their own events now so the copy can say what it means, and so an
    // edit to the customer-facing wash copy cannot silently rewrite them.

    case 'stale_wash':
      messages.push(...tokens.map((to) => ({
        to,
        title: 'Car waiting too long',
        body: `Job ${payload.job_no || ''} has been ready for over ${payload.minutes || 0} minutes at ${payload.branch_name || 'the bay'}.`,
        data: { event, wash_id: payload.wash_id, job_no: payload.job_no },
        sound: 'default',
      })));
      break;

    case 'daily_summary':
      messages.push(...tokens.map((to) => ({
        to,
        title: `${payload.branch_name || 'Branch'} — yesterday`,
        body:
          `${payload.washes ?? 0} washes · UGX ${Number(payload.gross_ugx || 0).toLocaleString()}` +
          (Number(payload.variance_ugx || 0) !== 0
            ? ` · variance UGX ${Number(payload.variance_ugx).toLocaleString()}`
            : ''),
        data: { event, date: payload.date, branch_id: payload.branch_id },
        sound: 'default',
      })));
      break;

    default:
      console.log(`[NOTIFY] Unknown event: ${event}`);
      return;
  }

  console.log(`[NOTIFY] Sending ${messages.length} push(es) for ${recipientType}:${recipientId} event=${event}`);
  await sendPush(messages);
}
