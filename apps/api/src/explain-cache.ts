import { createHash } from 'node:crypto';
import type { Explanation } from './explain';

/**
 * ============================================================================
 * THE SUMMARY CACHE — the same answer is paid for once
 * ============================================================================
 *
 * ⭐ Keyed on EXACTLY what the model is sent: the language and the distilled
 * Result (explain.ts `distill`). Two people whose finished answers are the same
 * get the same summary, and pressing the button twice costs one call.
 *
 * ⚠️ Privacy (hard rule 1). The key is a SHA-256 of the distilled text, which
 * already carries no value a user typed. The value is the model's summary of
 * that same text. Nothing here identifies anybody.
 *
 * ⚠️ In memory, per server. On Lambda each warm container has its own, so this
 * cuts repeats; the hard ceiling on spending is the per-user daily limit.
 */

const MAX_ENTRIES = 500;
const TTL_MS = 24 * 60 * 60 * 1000;

export type ExplainCache = {
  get(key: string): Explanation | undefined;
  set(key: string, value: Explanation): void;
};

export const cacheKey = (lang: string, distilled: string) =>
  createHash('sha256').update(`${lang}\n${distilled}`).digest('hex');

export function createExplainCache(
  opts: { max?: number; ttlMs?: number; now?: () => number } = {},
): ExplainCache {
  const max = opts.max ?? MAX_ENTRIES;
  const ttl = opts.ttlMs ?? TTL_MS;
  const now = opts.now ?? Date.now;
  const entries = new Map<string, { value: Explanation; at: number }>();

  return {
    get(key) {
      const hit = entries.get(key);
      if (!hit) return undefined;
      if (now() - hit.at > ttl) {
        entries.delete(key);
        return undefined;
      }
      // Re-insert so the Map's order is least-recently-used first.
      entries.delete(key);
      entries.set(key, hit);
      return hit.value;
    },
    set(key, value) {
      entries.delete(key);
      entries.set(key, { value, at: now() });
      while (entries.size > max) {
        const oldest = entries.keys().next().value as string;
        entries.delete(oldest);
      }
    },
  };
}
