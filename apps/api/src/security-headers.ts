import type { FastifyInstance } from 'fastify';

/**
 * ============================================================================
 * SECURITY HEADERS
 * ============================================================================
 *
 * Instructions the server gives the browser with every answer: what the page
 * may load, who may put it inside a frame, and "always use https here".
 *
 * ⭐ Written by hand rather than with @fastify/helmet: it is about twenty lines,
 * and one less package is one less thing to audit and keep up to date.
 *
 * ⚠️ THE CSP IS AN ALLOW-LIST. Anything the site loads that is not named here
 * is silently blocked by the browser. The list, and why each entry is on it:
 *
 *   script   our own files only. Vite builds no inline scripts.
 *   style    our own files + Google Fonts' stylesheet (@import in theme.css).
 *            React's style={{…}} sets properties from JS, which CSP allows.
 *   font     Google Fonts' font files.
 *   img      our own + data: (the small SVG icons inside the CSS) + blob:
 *            (a preview of a chosen file) + the Google profile photo.
 *   connect  our own API and the ask service (same address in production),
 *            Supabase (accounts), and the private S3 bucket that uploads go
 *            straight into (a presigned POST from the browser, M3).
 *
 * A new outside service in the website means a new line here. If something
 * stops loading after a change, the browser console names the blocked address.
 */

/** The Supabase address the API itself is configured with, if any. */
function supabaseOrigins(): string[] {
  const out = ['https://*.supabase.co', 'wss://*.supabase.co'];
  const url = process.env.SUPABASE_URL;
  if (url) {
    try {
      const origin = new URL(url).origin;
      // A custom domain would not match *.supabase.co.
      if (!origin.endsWith('.supabase.co')) out.push(origin);
    } catch {
      // Not a URL. The wildcard above still covers the normal case.
    }
  }
  return out;
}

/**
 * The upload bucket, exactly as createPresignedPost addresses it
 * (https://<bucket>.s3.<region>.amazonaws.com/). Named precisely rather than
 * *.amazonaws.com, so the page cannot post to anyone else's bucket.
 */
function bucketOrigins(): string[] {
  const bucket = process.env.BYG_DOCS_BUCKET;
  if (!bucket) return [];
  const region = process.env.AWS_REGION ?? 'eu-central-1';
  return [`https://${bucket}.s3.${region}.amazonaws.com`];
}

export function contentSecurityPolicy(): string {
  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    'script-src': ["'self'"],
    'style-src': ["'self'", 'https://fonts.googleapis.com'],
    'font-src': ["'self'", 'https://fonts.gstatic.com'],
    'img-src': ["'self'", 'data:', 'blob:', 'https://*.googleusercontent.com'],
    'connect-src': ["'self'", ...supabaseOrigins(), ...bucketOrigins()],
    'frame-ancestors': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'"],
    'object-src': ["'none'"],
  };
  return Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(' ')}`)
    .join('; ');
}

export function securityHeaders(): Record<string, string> {
  return {
    'content-security-policy': contentSecurityPolicy(),
    // Older browsers that ignore frame-ancestors. Stops click-jacking.
    'x-frame-options': 'DENY',
    // One year of "https only". No `preload`: that is a promise to browser
    // vendors that is slow to take back, and a decision for later.
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    // The site uses none of these. Saying so means an injected script can't.
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  };
}

/**
 * Adds the headers to every answer, the website's files and the API alike.
 * Computed once, at start, because the environment does not change after that.
 */
export function registerSecurityHeaders(app: FastifyInstance): void {
  const headers = securityHeaders();
  app.addHook('onSend', async (_request, reply, payload) => {
    for (const [name, value] of Object.entries(headers)) {
      if (!reply.hasHeader(name)) reply.header(name, value);
    }
    return payload;
  });
}
