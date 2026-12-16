import { describe, expect, it } from 'vitest';
import { backoffMs, decide, parseRetryAfter } from '../../src/core/retry.ts';

const policy = { maxAttempts: 5, baseMs: 1000, maxMs: 10_000 };

describe('backoff', () => {
  it('doubles each attempt, between half and all of the step', () => {
    for (const [attempt, step] of [
      [1, 1000],
      [2, 2000],
      [3, 4000],
      [4, 8000],
    ] as const) {
      expect(backoffMs(attempt, policy, () => 0)).toBe(step / 2);
      expect(backoffMs(attempt, policy, () => 1)).toBe(step);
    }
  });

  it('stops growing at the cap', () => {
    expect(backoffMs(20, policy, () => 1)).toBe(10_000);
    expect(backoffMs(20, policy, () => 0)).toBe(5000);
  });

  it('spreads retries that failed together', () => {
    const delays = new Set(Array.from({ length: 50 }, () => backoffMs(3, policy)));
    expect(delays.size).toBeGreaterThan(10);
    for (const delay of delays) expect(delay).toBeGreaterThanOrEqual(2000);
  });
});

describe('Retry-After', () => {
  const now = new Date('2026-12-15T12:00:00Z');

  it('reads seconds and HTTP dates', () => {
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter('Tue, 15 Dec 2026 12:00:30 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('Tue, 15 Dec 2026 11:00:00 GMT', now)).toBe(0);
  });

  it('ignores what it cannot read', () => {
    expect(parseRetryAfter(undefined, now)).toBeUndefined();
    expect(parseRetryAfter(' ', now)).toBeUndefined();
    expect(parseRetryAfter('soon', now)).toBeUndefined();
  });
});

describe('decide', () => {
  it('succeeds on 2xx, retries otherwise, and gives up after the last attempt', () => {
    expect(decide({ ok: true }, 1, policy)).toEqual({ outcome: 'succeeded' });
    expect(decide({ ok: false }, 1, policy, () => 0)).toEqual({
      outcome: 'retrying',
      delayMs: 500,
    });
    expect(decide({ ok: false }, 5, policy)).toEqual({ outcome: 'dead' });
  });

  it('waits longer when the receiver asks, up to the cap', () => {
    expect(decide({ ok: false, retryAfterMs: 7000 }, 1, policy, () => 0).delayMs).toBe(7000);
    expect(decide({ ok: false, retryAfterMs: 60_000 }, 1, policy, () => 0).delayMs).toBe(10_000);
    // A shorter ask never shortens the backoff.
    expect(decide({ ok: false, retryAfterMs: 10 }, 3, policy, () => 0).delayMs).toBe(2000);
  });
});
