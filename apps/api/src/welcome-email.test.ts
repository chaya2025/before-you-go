import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app';
import { WELCOME_SUBJECT, type MailFn, type Mail } from './welcome-email';

/**
 * ============================================================================
 * WELCOME EMAIL HOOK TESTS (D-242, rebuilt from n8n in code)
 * ============================================================================
 *
 * The database calls POST /hooks/welcome-email when a user's email is
 * confirmed. These tests run it in memory with a stand-in mailer, so no real
 * email is ever sent. Addresses are fake (example.test never resolves).
 */

const SECRET = 'test-secret-not-real';
const USER = 'new.user@example.test';
const TEMPLATE = readFileSync(join(import.meta.dirname, 'welcome-email.html'), 'utf8');

let app: FastifyInstance;
let sent: Mail[];
let logLines: string[];

/** A mailer that fails `failures` times, then works. Records every mail it is asked to send. */
function mailer(failures = 0, error: Error = Object.assign(new Error(`550 rejected ${USER}`), { code: 'EENVELOPE' })): MailFn {
  let calls = 0;
  return async (mail) => {
    calls++;
    if (mail.to === USER && calls <= failures) throw error;
    sent.push(mail);
  };
}

async function start(send: MailFn, env: Record<string, string | undefined> = {}) {
  const stream = new Writable({ write(chunk, _enc, cb) { logLines.push(String(chunk)); cb(); } });
  app = await buildApp({
    logStream: stream,
    welcome: {
      send,
      waitMs: 0,
      env: { WELCOME_HOOK_SECRET: SECRET, GMAIL_USER: 'byg.sender@example.test', ...env },
    },
  });
  await app.ready();
}

const hook = (payload: unknown, secret: string | null = SECRET) =>
  app.inject({
    method: 'POST',
    url: '/hooks/welcome-email',
    headers: secret === null ? {} : { 'x-byg-secret': secret },
    payload: payload as object,
  });

const body = (email: unknown) => ({ type: 'confirmed', record: { email } });

beforeEach(() => { sent = []; logLines = []; });
afterEach(async () => { await app?.close(); });

describe('who may call it', () => {
  it('1a. wrong secret: 401, nothing sent', async () => {
    await start(mailer());
    const res = await hook(body(USER), 'wrong');
    expect(res.statusCode).toBe(401);
    expect(sent).toHaveLength(0);
  });

  it('1b. no secret header: 401, nothing sent', async () => {
    await start(mailer());
    const res = await hook(body(USER), null);
    expect(res.statusCode).toBe(401);
    expect(sent).toHaveLength(0);
  });

  it('2. not configured (no secret set on the server): 503, nothing sent, even with an empty header', async () => {
    await start(mailer(), { WELCOME_HOOK_SECRET: undefined });
    const res = await hook(body(USER), '');
    expect(res.statusCode).toBe(503);
    expect(sent).toHaveLength(0);
  });
});

describe('what it accepts', () => {
  it.each([
    ['missing record', { type: 'confirmed' }],
    ['missing email', body(undefined)],
    ['empty email', body('')],
    ['not an address', body('not-an-email')],
    ['a number', body(42)],
    ['two addresses', body('a@example.test,b@example.test')],
    ['header injection', body('a@example.test\r\nBcc: x@example.test')],
    ['space inside', body('new user@example.test')],
    ['too long', body(`${'a'.repeat(250)}@example.test`)],
  ])('3. %s: 400, nothing sent', async (_name, payload) => {
    await start(mailer());
    const res = await hook(payload);
    expect(res.statusCode).toBe(400);
    expect(sent).toHaveLength(0);
  });
});

describe('the email', () => {
  it('4. valid call: exactly one email, same subject and HTML as the n8n workflow, from BeforeYouGo', async () => {
    await start(mailer());
    const res = await hook(body(USER));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sent: true });
    expect(sent).toHaveLength(1);
    const mail = sent[0]!;
    expect(mail.to).toBe(USER);
    expect(mail.subject).toBe('ברוכים הבאים ל-BeforeYouGo · Welcome to BeforeYouGo');
    expect(mail.subject).toBe(WELCOME_SUBJECT);
    expect(mail.html).toBe(TEMPLATE);
    expect(mail.fromName).toBe('BeforeYouGo');
  });

  it('5. fails twice, then works: sent on try 3, no alert', async () => {
    await start(mailer(2));
    const res = await hook(body(USER));
    expect(res.statusCode).toBe(200);
    expect(sent.map((m) => m.to)).toEqual([USER]);
  });

  it('6. fails 3 times: one alert to the BYG inbox with time + error code, no user address; 502', async () => {
    await start(mailer(3));
    const res = await hook(body(USER));
    expect(res.statusCode).toBe(502);
    expect(sent).toHaveLength(1);
    const alert = sent[0]!;
    expect(alert.to).toBe('byg.sender@example.test');
    expect(alert.subject).toBe('BYG Welcome email failed');
    expect(alert.html).toContain('EENVELOPE');
    expect(alert.html).toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(alert.html).not.toContain(USER);
    expect(JSON.stringify(alert)).not.toContain('new.user');
  });

  it('6b. the alert itself failing does not crash the endpoint: still 502', async () => {
    await start(async () => { throw Object.assign(new Error('down'), { code: 'ECONNECTION' }); });
    const res = await hook(body(USER));
    expect(res.statusCode).toBe(502);
  });
});

describe('privacy', () => {
  it('7. the user address never appears in any log line (success or failure)', async () => {
    await start(mailer());
    await hook(body(USER));
    await app.close();
    await start(mailer(3));
    await hook(body(USER));
    await hook(body('bad'));
    const all = logLines.join('\n');
    expect(logLines.length).toBeGreaterThan(0);
    expect(all).not.toContain(USER);
    expect(all).not.toContain('new.user');
    expect(all).not.toContain(SECRET);
  });
});
