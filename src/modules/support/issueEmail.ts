/**
 * Emails a reported problem to the owner over SMTP (SMTP_* and SUPPORT_EMAIL
 * in the environment).
 *
 * Rule: this must NEVER fail or slow the report. The report is saved first;
 * this runs after, and whatever happens is written on the report row
 * (emailed_at when the mail server accepted it, email_error when it did not),
 * so the Reports screen and the logs can say what became of it.
 */

import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import { getEnv } from '@/config';

export interface IssueMail {
  id: string;
  reference: string;
  created_at: Date | string;
  category: string;
  severity: string;
  subject: string;
  body: string;
  context?: Record<string, any>;
  reporter: {
    name: string;
    email: string | null;
    role: string | null;
    orgName: string | null;
    branchName: string | null;
  };
}

interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  to: string;
}

/** The mail settings, or null when email is not set up (then nothing is sent). */
export function smtpConfig(): SmtpConfig | null {
  const env = getEnv();
  const host = (env.SMTP_HOST || '').trim();
  const to = (env.SUPPORT_EMAIL || '').trim();
  if (!host || !to) return null;
  const port = Number(env.SMTP_PORT) || 587;
  const user = (env.SMTP_USER || '').trim() || undefined;
  const from = (env.EMAIL_FROM || '').trim() || user || to;
  return {
    host,
    port,
    // Port 465 is TLS from the first byte; anything else (587) starts plain and
    // is upgraded with STARTTLS, which is required below so it never stays plain.
    secure: (env.SMTP_SECURE || '').trim().toLowerCase() === 'true' || port === 465,
    user,
    pass: env.SMTP_PASS || undefined,
    from,
    to,
  };
}

let cached: { key: string; transporter: Transporter } | null = null;

function transporterFor(cfg: SmtpConfig): Transporter {
  const key = [cfg.host, cfg.port, cfg.secure, cfg.user].join('|');
  if (cached?.key === key) return cached.transporter;
  const transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: !cfg.secure,
    auth: cfg.user && cfg.pass ? { user: cfg.user, pass: cfg.pass } : undefined,
    // A slow or unreachable mail server is given up on, not waited for.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  cached = { key, transporter };
  return transporter;
}

/** One line: a subject typed with a line break must not become a second header. */
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

export function buildIssueMail(r: IssueMail, cfg: Pick<SmtpConfig, 'from' | 'to'>) {
  const who = [r.reporter.name, r.reporter.role && `(${r.reporter.role})`].filter(Boolean).join(' ');
  const where = [r.reporter.orgName, r.reporter.branchName].filter(Boolean).join(' / ');
  const ctx = r.context && Object.keys(r.context).length
    ? `\n\nApp details\n${JSON.stringify(r.context, null, 2).slice(0, 1500)}`
    : '';
  const text = [
    `${r.reference}  ·  ${r.severity.toUpperCase()}  ·  ${r.category.replace(/_/g, ' ')}`,
    '',
    r.subject,
    '',
    r.body,
    '',
    '—',
    `Reported by: ${who || 'unknown'}`,
    where ? `Where: ${where}` : '',
    r.reporter.email ? `Their email: ${r.reporter.email}` : '',
    `Sent: ${new Date(r.created_at).toISOString()}`,
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n') + ctx;

  return {
    from: cfg.from,
    to: cfg.to,
    // Reply goes to the person who reported it when they gave an email.
    replyTo: r.reporter.email || undefined,
    subject: oneLine(`[era92 carwash] ${r.reference} ${r.severity === 'blocking' || r.severity === 'high' ? `(${r.severity}) ` : ''}${r.subject}`).slice(0, 200),
    text,
  };
}

/**
 * Send the report and record what happened. Never throws.
 * Returns whether the mail server accepted it (for tests and logs).
 */
export async function emailIssueReport(
  pool: { query: (sql: string, params?: any[]) => Promise<any> },
  report: IssueMail
): Promise<boolean> {
  let cfg: SmtpConfig | null = null;
  try {
    cfg = smtpConfig();
    if (!cfg) return false; // email not set up: the report is just saved, as before
    const info = await transporterFor(cfg).sendMail(buildIssueMail(report, cfg));
    const accepted = Array.isArray(info.accepted) && info.accepted.length > 0;
    if (!accepted) throw new Error(`mail server did not accept the message (${info.response || 'no response'})`);
    await pool.query('UPDATE issue_reports SET emailed_at = now(), email_error = NULL WHERE id = $1', [report.id]);
    console.log(`[ISSUE-MAIL] ${report.reference} emailed`);
    return true;
  } catch (err: any) {
    const message = String(err?.message || err).slice(0, 500);
    console.error(`[ISSUE-MAIL] ${report.reference} not emailed: ${message}`);
    await pool.query('UPDATE issue_reports SET email_error = $2 WHERE id = $1', [report.id, message]).catch(() => {});
    return false;
  }
}
