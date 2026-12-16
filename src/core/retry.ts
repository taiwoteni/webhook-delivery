/** When to try again after a failed attempt. ADR 0003 explains the choices. */

export interface RetryPolicy {
  maxAttempts: number;
  baseMs: number;
  maxMs: number;
}

/**
 * The wait before attempt `attempt + 1`, after `attempt` attempts have failed: exponential, doubling from
 * `baseMs` and capped at `maxMs`, with "equal jitter": half the step is fixed and half is random. The fixed
 * half keeps a retry from coming straight back; the random half spreads out retries that failed together,
 * such as every delivery to a receiver that went down at once.
 */
export function backoffMs(
  attempt: number,
  policy: RetryPolicy,
  random: () => number = Math.random,
): number {
  const step = Math.min(policy.maxMs, policy.baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(step / 2 + random() * (step / 2));
}

/**
 * A receiver's Retry-After header (seconds, or an HTTP date) as milliseconds from `now`, or undefined when
 * it is missing or unreadable. Never negative.
 */
export function parseRetryAfter(
  value: string | undefined,
  now: Date = new Date(),
): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now.getTime());
}

export type Outcome = 'succeeded' | 'retrying' | 'dead';

export interface Decision {
  outcome: Outcome;
  /** Set when the outcome is `retrying`. */
  delayMs?: number;
}

/**
 * What happens after an attempt. A 2xx succeeds. Anything else is retried, honouring Retry-After when the
 * receiver sends a longer wait (capped at `maxMs`), until `maxAttempts` have been made.
 */
export function decide(
  result: { ok: boolean; retryAfterMs?: number | undefined },
  attempt: number,
  policy: RetryPolicy,
  random?: () => number,
): Decision {
  if (result.ok) return { outcome: 'succeeded' };
  if (attempt >= policy.maxAttempts) return { outcome: 'dead' };
  const backoff = backoffMs(attempt, policy, random);
  const asked = Math.min(result.retryAfterMs ?? 0, policy.maxMs);
  return { outcome: 'retrying', delayMs: Math.max(backoff, asked) };
}
