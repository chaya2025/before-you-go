import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import type Anthropic from '@anthropic-ai/sdk';
import { Profile, evaluate, ALL_VISA_PROFILES, ALL_PROCESSES, LicenseClass } from '@byg/engine';
import { explain, distill, deterministicSummary, modelIsConfigured, type Lang, type Explanation } from './explain';
import { createExplainCache, cacheKey, type ExplainCache } from './explain-cache';
import { readDocument, DOC_KINDS, MEDIA_TYPES, type DocKind } from './read-document';
import { createUploadLink, deleteDocument, fetchDocument, isOurKey, maxBytesFor } from './storage';
import { supabaseQuota, supabaseExplainQuota, bearer, type QuotaFn } from './quota';

/**
 * ============================================================================
 * THE API
 * ============================================================================
 *
 * Deliberately thin. It validates the request, calls the engine, and returns
 * what the engine said. No rule, no threshold, no date arithmetic lives here.
 *
 * ⭐ Why that matters: if the server were allowed to interpret anything, the
 * same person could get a different answer from the website than from the
 * tests. Everything that decides lives in @byg/engine, tested on its own.
 *
 * ⚠️ Privacy (hard rule 1). Nothing is stored. Nothing is logged beyond the
 * route and the status code. The body carries someone's immigration status, so
 * it never reaches a disk, a database, or an error report.
 *
 * ⚠️ This file BUILDS the server; it does not start it. Starting is a side
 * effect and lives in server.ts. Splitting them is what lets the tests run the
 * whole API in memory, with no port and no network — the same edge-versus-core
 * separation the engine and the CLI already use.
 */

/**
 * The dev servers Vite might pick. A list, not a wildcard.
 *
 * In production the website is served by this same server, so requests are
 * same-origin and CORS never comes into it. `WEB_ORIGIN` exists only for the
 * day the website moves to its own domain: set it and that origin is allowed,
 * without ever loosening this to `*`. The body carries someone's immigration
 * status, so a wildcard is not an option.
 */
export const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5173',
  ...(process.env.WEB_ORIGIN ? [process.env.WEB_ORIGIN] : []),
];

export async function buildApp(
  opts: {
    logger?: boolean;
    quota?: QuotaFn;
    /** The daily /explain counter. Tests pass a stand-in. */
    explainQuota?: QuotaFn;
    explainCache?: ExplainCache;
    /** Tests only: a stand-in for Claude. */
    readClient?: Anthropic | null;
    /** Tests only: a stand-in for Claude on /explain. */
    explainClient?: Anthropic | null;
  } = {},
): Promise<FastifyInstance> {
  const quota = opts.quota ?? supabaseQuota;
  const explainQuota = opts.explainQuota ?? supabaseExplainQuota;
  const summaries = opts.explainCache ?? createExplainCache();
  const explainModelOn = () =>
    opts.explainClient === undefined ? modelIsConfigured() : opts.explainClient !== null;
  const app = Fastify({
    logger: opts.logger === false
      ? false
      : {
          level: 'info',
          // ⚠️ Route and status only. Never the body.
          serializers: {
            req: (req) => ({ method: req.method, url: req.url }),
            res: (res) => ({ statusCode: res.statusCode }),
          },
        },
  });

  await app.register(cors, { origin: ALLOWED_ORIGINS });

  app.get('/health', async () => ({ ok: true }));

  /**
   * Everything the intake form needs in order to ask ש1 and ש4.
   *
   * ⭐ The website holds NO domain knowledge. It does not keep a list of visa
   * types, and does not know which ones usually come with a teudat zehut. It
   * asks. A change to the data file then reaches the screen without the website
   * being touched at all.
   */
  app.get('/api/v1/statuses', async () => ({
    statuses: ALL_VISA_PROFILES.map((v) => ({
      value: v.visa_type,
      label: v.label,
      /**
       * ⭐ Added 30.8 so the website stops guessing. It needs to know which
       * date to ask for, and that follows from the CATEGORY, not from the visa
       * code. Sending the category means the mapping lives in the data, where
       * it can be corrected once — גיליון 14 has already moved תושב קבע once.
       */
      nohal_category: v.nohal_category,
      /** Powers the ש4 confirmation: "לפי המעמד שבחרת כנראה אין לך ת״ז. נכון?" */
      usually_has_teudat_zehut: v.usually_has_teudat_zehut,
      /** The physical document he carries, so the question can be concrete. */
      identity_document: v.identity_document,
      caveat: v.caveat ?? null,
    })),
    license_classes: LicenseClass.options,
  }));

  /**
   * ⭐ What this system can check you are ready for.
   *
   * ⚠️ Served rather than hardcoded in the website, for exactly the reason the
   * visa list is: apps/web holds no domain knowledge. When a second process
   * becomes real, the landing page changes without the website being touched.
   *
   * `status` is honest — a 'planned' process is rendered as not-yet-available
   * and is not clickable.
   */
  app.get('/api/v1/processes', async () => ({ processes: ALL_PROCESSES }));

  /**
   * The one endpoint that matters. A profile in, a readiness answer out.
   *
   * `today` is accepted from the caller so answers are reproducible and so the
   * UI can ask "what will this look like in six months". It is arithmetic
   * input, not a security boundary.
   */
  app.post('/api/v1/readiness', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return reply.status(400).send({ error: 'expected a JSON object' });
    }

    const { today, ...profileInput } = body as { today?: string };

    const parsed = Profile.safeParse(profileInput);
    if (!parsed.success) {
      // Field-level errors, so the form can point at the offending question
      // instead of saying "something went wrong".
      return reply.status(422).send({
        error: 'invalid profile',
        issues: parsed.error.issues.map((i) => ({
          field: i.path.join('.') || '(root)',
          message: i.message,
        })),
      });
    }

    const asOf =
      typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today)
        ? today
        : new Date().toISOString().slice(0, 10);

    return evaluate(parsed.data, asOf);
  });

  /**
   * ⭐ THE LANGUAGE LAYER. The finished decision, said in plain words.
   *
   * ⚠️ ITS OWN ENDPOINT, and that is a cost decision as much as a design one.
   * Ticking a step on the roadmap re-runs the whole engine; folding this into
   * /readiness would fire a paid model call on every checkbox click. The
   * deterministic path stays free, and this is asked for once, on purpose.
   *
   * ⚠️ It takes a PROFILE and evaluates it here rather than accepting a Result
   * from the browser. A Result posted by a client is a Result a client could
   * have edited, and this endpoint would then be putting friendly words around
   * a decision the engine never made.
   *
   * ⚠️ Never returns an error for a model failure. No key, no credit, no
   * network — all of them come back 200 with the deterministic text and
   * `source: "deterministic"`, because the product has to work with the model
   * switched off.
   *
   * ⭐ LOGIN + A DAILY LIMIT, like /read-document and the chat. It calls Claude
   * Opus, so an open endpoint was an open tab on the Anthropic bill. Logged
   * out, over the limit, or counter down → the deterministic text, free.
   * Repeats of the same answer come from a cache and are not counted.
   */
  app.post('/api/v1/explain', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return reply.status(400).send({ error: 'expected a JSON object' });
    }

    const { today, lang, ...profileInput } = body as { today?: string; lang?: string };

    const parsed = Profile.safeParse(profileInput);
    if (!parsed.success) {
      return reply.status(422).send({
        error: 'invalid profile',
        issues: parsed.error.issues.map((i) => ({
          field: i.path.join('.') || '(root)',
          message: i.message,
        })),
      });
    }

    const asOf =
      typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today)
        ? today
        : new Date().toISOString().slice(0, 10);

    const result = evaluate(parsed.data, asOf);
    const language: Lang = lang === 'en' ? 'en' : 'he';
    const rules = (reason: Explanation['reason']): Explanation => ({
      text: deterministicSummary(result, language),
      source: 'deterministic',
      reason,
    });

    // No model here: the free answer, and nothing to count.
    if (!explainModelOn()) return rules('no_key');

    // ⭐ Same finished answer, same words: served from memory, not counted.
    const key = cacheKey(language, distill(result, language));
    const cached = summaries.get(key);
    if (cached) return cached;

    /**
     * ⭐ THE COST LOCK. The model is for logged-in users, 10 a
     * day, counted BEFORE the call so a burst of parallel requests cannot all
     * slip under the limit. Everyone else still gets a real answer: the
     * deterministic one, free, with a 200 (fails soft, like every other
     * model failure here). A counter we cannot reach means no paid call.
     */
    const use = await explainQuota(bearer(request.headers.authorization), true);
    if (use.status === 'no_login') return rules('no_login');
    if (use.status === 'unavailable') return rules('unavailable');
    if (!use.allowed) return rules('limit');

    const answer = await explain(result, language, opts.explainClient === undefined ? {} : { client: opts.explainClient });
    if (answer.source === 'model') summaries.set(key, answer);
    return answer;
  });

  /**
   * ⭐ M3: UPLOAD A DOCUMENT, in two calls.
   *
   *   1. /upload-link  → a one-time ticket to put ONE file straight into the
   *      private S3 bucket (5 minutes, size cap, file type fixed). The file
   *      never passes through this server, so Lambda's 6 MB limit is gone.
   *   2. /read-document → we fetch that file from the bucket and read it.
   *
   * ⚠️ The reading is a SUGGESTION. The website drops it into the boxes he
   * would have typed into; he confirms; only then does /readiness see it.
   * Always 200 with `ok: false` for anything the reader could not do, so the
   * screen can say "try again or type it".
   *
   * ⭐ LOGIN + THE QUIET LIMIT (M3.3). Both calls need his login token. The
   * ticket only asks how many reads are left; the read uses one up. Files are
   * stored under his user id, and only his own can be read back. Out of reads
   * → `ok: false, reason: 'limit'`, and the screen says to type it instead.
   *
   * ⭐ After a good read the file is deleted from the bucket (D-202). A failed
   * read leaves it for the bucket's 1-day lifecycle rule (SEC D-1).
   *
   * ⚠️ Fake documents only until SEC (D-190).
   */
  app.post('/api/v1/upload-link', async (request, reply) => {
    const body = request.body as { kind?: unknown; media_type?: unknown } | null;
    if (!body || !DOC_KINDS.includes(body.kind as DocKind) || !(MEDIA_TYPES as readonly unknown[]).includes(body.media_type)) {
      return reply.status(400).send({ error: 'expected { kind, media_type }' });
    }
    const q = await quota(bearer(request.headers.authorization), false);
    if (q.status === 'no_login') return reply.status(401).send({ error: 'log in to upload' });
    if (q.status === 'unavailable') return reply.status(503).send({ error: 'upload is not available right now' });
    if (!q.allowed) return { ok: false, reason: 'limit' };

    const link = await createUploadLink(body.kind as DocKind, body.media_type as string, q.user_id);
    if (!link) return reply.status(503).send({ error: 'upload is not configured here' });
    return { ok: true, ...link, max_bytes: maxBytesFor(body.media_type as string) };
  });

  app.post('/api/v1/read-document', async (request, reply) => {
    const body = request.body as { kind?: unknown; key?: unknown } | null;
    const kind = body?.kind as DocKind;
    if (!body || !DOC_KINDS.includes(kind) || typeof body.key !== 'string') {
      return reply.status(400).send({ error: 'expected { kind, key }' });
    }
    const token = bearer(request.headers.authorization);
    const who = await quota(token, false);
    if (who.status === 'no_login') return reply.status(401).send({ error: 'log in to upload' });
    if (who.status === 'unavailable') return reply.status(503).send({ error: 'upload is not available right now' });
    // His own file only, checked BEFORE a read is used up.
    if (!isOurKey(body.key, kind, who.user_id)) return reply.status(400).send({ error: 'expected { kind, key }' });

    const use = await quota(token, true);
    if (use.status !== 'ok') return reply.status(503).send({ error: 'upload is not available right now' });
    if (!use.allowed) return { ok: false, reason: 'limit' };

    const file = await fetchDocument(body.key);
    if (!file) return { ok: false, reason: 'call_failed' };
    const reading = await readDocument({ kind, ...file }, { client: opts.readClient });
    // ⭐ Good read: the file has done its job, delete it now (D-202).
    // Failed read: keep it, the 1-day lifecycle rule deletes it (SEC D-1).
    // Awaited, because Lambda may freeze the moment we answer.
    if (reading.ok) await deleteDocument(body.key);
    return reading;
  });

  /**
   * So the website can tell the difference between "the plain-language layer is
   * switched off here" and "it failed". Different sentences belong on screen.
   */
  app.get('/api/v1/capabilities', async () => ({ plain_language: modelIsConfigured() }));

  return app;
}
