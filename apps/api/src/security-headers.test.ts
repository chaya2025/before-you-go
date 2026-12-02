import { describe, it, expect, afterEach, vi } from 'vitest';
import { buildApp } from './app';
import { contentSecurityPolicy } from './security-headers';

/**
 * The headers that tell the browser what the page may load and that it may
 * not be framed. A typo here fails silently in production (the browser just
 * blocks things), so the shape is pinned.
 */

afterEach(() => vi.unstubAllEnvs());

describe('security headers', () => {
  it('are on every answer', async () => {
    const app = await buildApp({ logger: false });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['strict-transport-security']).toMatch(/^max-age=\d+/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    await app.close();
  });

  it('are on error answers too', async () => {
    const app = await buildApp({ logger: false });
    const res = await app.inject({ method: 'GET', url: '/no-such-page' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['x-frame-options']).toBe('DENY');
    await app.close();
  });

  it('allow only our own scripts', () => {
    expect(contentSecurityPolicy()).toContain("script-src 'self';");
    expect(contentSecurityPolicy()).not.toContain('unsafe-inline');
    expect(contentSecurityPolicy()).not.toContain('unsafe-eval');
  });

  it('let the site reach Supabase, Google Fonts and the Google photo', () => {
    const csp = contentSecurityPolicy();
    expect(csp).toContain('https://*.supabase.co');
    expect(csp).toContain('https://fonts.googleapis.com');
    expect(csp).toContain('https://fonts.gstatic.com');
    expect(csp).toContain('https://*.googleusercontent.com');
  });

  it('let uploads reach exactly the configured bucket', () => {
    vi.stubEnv('BYG_DOCS_BUCKET', 'byg-docs');
    vi.stubEnv('AWS_REGION', 'eu-central-1');
    expect(contentSecurityPolicy()).toContain('https://byg-docs.s3.eu-central-1.amazonaws.com');
    expect(contentSecurityPolicy()).not.toContain('*.amazonaws.com');
  });

  it('add a Supabase custom domain when the API is configured with one', () => {
    vi.stubEnv('SUPABASE_URL', 'https://auth.example.org');
    expect(contentSecurityPolicy()).toContain('https://auth.example.org');
  });
});
