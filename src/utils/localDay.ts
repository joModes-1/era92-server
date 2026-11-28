/**
 * Today's date (YYYY-MM-DD) as the business counts it — in Uganda, not UTC.
 *
 * `new Date().toISOString().slice(0, 10)` is the UTC date, which in Uganda
 * (UTC+3) is still yesterday until 3 a.m.: a report opened just after
 * midnight showed the wrong day. Uganda has no daylight saving, so a fixed
 * +3 hours is exact. `offsetDays` moves from today, e.g. -7 for a week ago.
 */
export const BUSINESS_UTC_OFFSET_HOURS = 3;
export const BUSINESS_TIME_ZONE = 'Africa/Kampala';

export function localDay(offsetDays = 0): string {
  const ms = Date.now() + BUSINESS_UTC_OFFSET_HOURS * 3600_000 + offsetDays * 86400_000;
  return new Date(ms).toISOString().slice(0, 10);
}
