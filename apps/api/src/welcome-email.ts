import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import nodemailer, { type Transporter } from 'nodemailer';

/**
 * ============================================================================
 * WELCOME EMAIL (D-242, first built in n8n, now code)
 * ============================================================================
 *
 * When a user's email is confirmed, a database trigger in Supabase posts
 * { type: 'confirmed', record: { email } } here, with a shared secret in the
 * `x-byg-secret` header. This route sends one welcome email from the BYG Gmail.
 *
 * It replaces three n8n pieces one to one:
 *   n8n Webhook + header auth  → the route + secret check below
 *   n8n Gmail node, 3 tries    → sendWithRetry
 *   n8n error workflow         → the alert email to the BYG inbox
 *
 * ⚠️ Privacy (hard rule 1). The address is used to send, and that is all. It is
 * never logged, never stored, never put in the alert. Error MESSAGES from the
 * mail server can contain the address, so only the error CODE is ever kept.
 *
 * ⚠️ Fails closed. No secret configured on the server = 503 for everyone, never
 * "open to anyone".
 *
 * Env (Lambda configuration, never in the repo):
 *   WELCOME_HOOK_SECRET  the same value as the Supabase Vault secret
 *   GMAIL_USER           the BYG Gmail address (sender, and alert inbox)
 *   GMAIL_APP_PASSWORD   a Google app password for that account
 */

export const WELCOME_SUBJECT = 'ברוכים הבאים ל-BeforeYouGo · Welcome to BeforeYouGo';
export const WELCOME_HTML = readFileSync(join(import.meta.dirname, 'welcome-email.html'), 'utf8');
const SENDER_NAME = 'BeforeYouGo';
const TRIES = 3;
const WAIT_MS = 5000; // n8n's wait between tries

export type Mail = { to: string; subject: string; html: string; fromName: string };
export type MailFn = (mail: Mail) => Promise<void>;
type Env = Partial<Record<'WELCOME_HOOK_SECRET' | 'GMAIL_USER' | 'GMAIL_APP_PASSWORD', string>>;
export type WelcomeOptions = { send?: MailFn; env?: Env; waitMs?: number };

/** The real sender: Gmail over SMTP with an app password. Built lazily, only when needed. */
function gmailSender(env: Env): MailFn {
  let transport: Transporter | undefined;
  return async ({ to, subject, html, fromName }) => {
    transport ??= nodemailer.createTransport({
      service: 'gmail',
      // Google shows app passwords in groups of 4 with spaces; a pasted copy must still work.
      auth: { user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD?.replace(/\s/g, '') },
    });
    await transport.sendMail({ from: { name: fromName, address: env.GMAIL_USER ?? '' }, to, subject, html });
  };
}

/**
 * One address, nothing else. Rejects lists, line breaks (header injection) and
 * anything over the 254-character limit an address can have.
 */
export function isEmail(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= 254
    && /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(value);
}

function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Error code only (EAUTH, ECONNECTION...). Never the message: it can hold the address. */
const codeOf = (err: unknown) =>
  (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : 'UNKNOWN');

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function alertHtml(code: string, tries: number): string {
  const when = new Date().toISOString().replace('T', ' ').slice(0, 19);
  return `<div style="font-family: Arial, sans-serif; font-size: 14px; color: #222;">
<h2 style="color: #d9534f; margin-bottom: 8px;">BYG Welcome email failed</h2>
<p>A new user's welcome email was not sent after ${tries} tries.</p>
<p><b>Time (UTC):</b> ${escape(when)}<br><b>Error:</b> ${escape(code)}</p>
<p>The user's address is not included, on purpose. Check CloudWatch for the request.</p>
</div>`;
}

export function registerWelcomeEmail(app: FastifyInstance, opts: WelcomeOptions = {}): void {
  const env: Env = opts.env ?? process.env;
  const send = opts.send ?? gmailSender(env);
  const waitMs = opts.waitMs ?? WAIT_MS;

  app.post('/hooks/welcome-email', async (request, reply) => {
    const secret = env.WELCOME_HOOK_SECRET;
    if (!secret) return reply.code(503).send({ error: 'not configured' });
    if (!sameSecret(request.headers['x-byg-secret'], secret)) return reply.code(401).send({ error: 'unauthorized' });

    const email = (request.body as { record?: { email?: unknown } } | undefined)?.record?.email;
    if (!isEmail(email)) return reply.code(400).send({ error: 'bad request' });

    let lastCode = 'UNKNOWN';
    for (let attempt = 1; attempt <= TRIES; attempt++) {
      try {
        await send({ to: email, subject: WELCOME_SUBJECT, html: WELCOME_HTML, fromName: SENDER_NAME });
        request.log.info({ welcome: 'sent', attempt }, 'welcome email sent');
        return { sent: true };
      } catch (err) {
        lastCode = codeOf(err);
        request.log.warn({ welcome: 'try failed', attempt, code: lastCode }, 'welcome email try failed');
        if (attempt < TRIES && waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      }
    }

    try {
      if (env.GMAIL_USER) {
        await send({ to: env.GMAIL_USER, subject: 'BYG Welcome email failed', html: alertHtml(lastCode, TRIES), fromName: SENDER_NAME });
      }
    } catch (err) {
      request.log.error({ welcome: 'alert failed', code: codeOf(err) }, 'welcome email alert failed');
    }
    request.log.error({ welcome: 'failed', code: lastCode }, 'welcome email failed');
    return reply.code(502).send({ error: 'send failed' });
  });
}
