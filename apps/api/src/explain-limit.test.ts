import { describe, it, expect } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { buildApp } from './app';
import { createExplainCache } from './explain-cache';
import type { QuotaFn } from './quota';

/**
 * ============================================================================
 * /explain: LOGIN + DAILY LIMIT + CACHE
 * ============================================================================
 *
 * ⚠️ /explain calls Claude Opus. These tests pin down who can make it spend:
 * only a logged-in user, only within the day's limit, and a repeat of the same
 * answer never spends twice. Everyone else still gets a 200 with the
 * deterministic text, because the product works with the model switched off.
 */

const PROFILE = {
  visa_type: 'a2',
  has_teudat_zehut: false,
  teudat_zehut_confirmed: true,
  visa_valid_now: false,
  foreign_license: { kind: 'none' },
  born: '2005-03',
  today: '2026-08-31',
};

/** A stand-in for Claude that counts its calls, so no test spends a credit. */
function fakeClaude() {
  const calls = { n: 0 };
  const client = {
    messages: {
      create: async () => {
        calls.n += 1;
        return { content: [{ type: 'text', text: `model words ${calls.n}` }] };
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

/** A stand-in for Supabase's explain_use: 'good' is a login, `left` uses remain. */
function counter(left: number) {
  const used = { n: 0 };
  const quota: QuotaFn = async (token, consume) => {
    if (token !== 'good') return { status: 'no_login' };
    const allowed = left > 0;
    if (consume && allowed) {
      left -= 1;
      used.n += 1;
    }
    return { status: 'ok', user_id: 'u1', allowed, left };
  };
  return { quota, used };
}

async function setup(opts: { left?: number; quota?: QuotaFn; client?: Anthropic | null } = {}) {
  const claude = fakeClaude();
  const c = counter(opts.left ?? 10);
  const app = await buildApp({
    logger: false,
    explainQuota: opts.quota ?? c.quota,
    explainClient: opts.client === undefined ? claude.client : opts.client,
    explainCache: createExplainCache(),
  });
  const ask = async (payload: object, token?: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/explain',
      payload,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return { code: res.statusCode, body: res.json() as { text: string; source: string; reason?: string } };
  };
  return { app, ask, claude, used: c.used };
}

describe('⭐ /explain only spends for a logged-in user within the limit', () => {
  it('logged out: a real answer, the deterministic one, and no model call', async () => {
    const { app, ask, claude } = await setup();
    const r = await ask(PROFILE);
    expect(r.code).toBe(200);
    expect(r.body.source).toBe('deterministic');
    expect(r.body.reason).toBe('no_login');
    expect(r.body.text.length).toBeGreaterThan(0);
    expect(claude.calls.n).toBe(0);
    await app.close();
  });

  it('a forged token is treated as logged out', async () => {
    const { app, ask, claude } = await setup();
    const r = await ask(PROFILE, 'forged');
    expect(r.body.reason).toBe('no_login');
    expect(claude.calls.n).toBe(0);
    await app.close();
  });

  it('logged in: the model answers, and one use is counted', async () => {
    const { app, ask, claude, used } = await setup();
    const r = await ask(PROFILE, 'good');
    expect(r.body.source).toBe('model');
    expect(claude.calls.n).toBe(1);
    expect(used.n).toBe(1);
    await app.close();
  });

  it('over the limit: the deterministic answer, and no model call', async () => {
    const { app, ask, claude } = await setup({ left: 0 });
    const r = await ask(PROFILE, 'good');
    expect(r.code).toBe(200);
    expect(r.body.source).toBe('deterministic');
    expect(r.body.reason).toBe('limit');
    expect(claude.calls.n).toBe(0);
    await app.close();
  });

  it('counter unreachable: no paid call (fails closed on cost, soft on the answer)', async () => {
    const down: QuotaFn = async () => ({ status: 'unavailable' });
    const { app, ask, claude } = await setup({ quota: down });
    const r = await ask(PROFILE, 'good');
    expect(r.code).toBe(200);
    expect(r.body.reason).toBe('unavailable');
    expect(claude.calls.n).toBe(0);
    await app.close();
  });

  it('no model configured: nothing is counted', async () => {
    const { app, ask, used } = await setup({ client: null });
    const r = await ask(PROFILE, 'good');
    expect(r.body.reason).toBe('no_key');
    expect(used.n).toBe(0);
    await app.close();
  });
});

describe('⭐ the same answer is paid for once', () => {
  it('a repeat comes from the cache: one model call, one use counted', async () => {
    const { app, ask, claude, used } = await setup();
    const a = await ask(PROFILE, 'good');
    const b = await ask(PROFILE, 'good');
    expect(b.body).toEqual(a.body);
    expect(claude.calls.n).toBe(1);
    expect(used.n).toBe(1);
    await app.close();
  });

  it('another language is another answer', async () => {
    const { app, ask, claude } = await setup();
    await ask(PROFILE, 'good');
    await ask({ ...PROFILE, lang: 'en' }, 'good');
    expect(claude.calls.n).toBe(2);
    await app.close();
  });

  it('a failed model call is not cached', async () => {
    const calls = { n: 0 };
    const broken = {
      messages: {
        create: async () => {
          calls.n += 1;
          throw new Error('down');
        },
      },
    } as unknown as Anthropic;
    const { app, ask } = await setup({ client: broken });
    await ask(PROFILE, 'good');
    await ask(PROFILE, 'good');
    expect(calls.n).toBe(2);
    await app.close();
  });
});

describe('the cache itself', () => {
  const value = { text: 'x', source: 'model' as const };

  it('forgets the least recently used entry past its size', () => {
    const cache = createExplainCache({ max: 2 });
    cache.set('a', value);
    cache.set('b', value);
    cache.get('a');
    cache.set('c', value);
    expect(cache.get('a')).toBeDefined();
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')).toBeDefined();
  });

  it('forgets an entry after a day', () => {
    let t = 0;
    const cache = createExplainCache({ ttlMs: 1000, now: () => t });
    cache.set('a', value);
    t = 1001;
    expect(cache.get('a')).toBeUndefined();
  });
});
