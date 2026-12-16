import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { type BreakerOptions, type Limits, MemoryLimits } from '../src/core/limits.ts';
import { RedisLimits } from '../src/redis/limits.ts';
import { sleep } from './helpers.ts';

/** The same cases against both implementations, so the Lua and the TypeScript rules can't drift apart. */
const options: BreakerOptions = { threshold: 3, openMs: 150, maxOpenMs: 400, probeLeaseMs: 1000 };

const implementations: [string, () => Promise<Limits>][] = [
  ['MemoryLimits', () => Promise.resolve(new MemoryLimits(options))],
  ['RedisLimits', () => RedisLimits.connect(inject('redisUrl'), options)],
];

describe.each(implementations)('%s', (_name, make) => {
  let limits: Limits;
  const id = () => randomUUID();

  beforeAll(async () => {
    limits = await make();
  });
  afterAll(async () => {
    await limits.close();
  });

  it('opens after the threshold of consecutive failures, and a success resets the count', async () => {
    const e = id();
    expect(await limits.admit(e)).toBe('closed');
    await limits.record(e, false, false);
    await limits.record(e, false, false);
    await limits.record(e, true, false);
    await limits.record(e, false, false);
    expect(await limits.record(e, false, false)).toBeUndefined();
    expect(await limits.admit(e)).toBe('closed');
    expect(await limits.record(e, false, false)).toBe('open');
    expect(await limits.admit(e)).toBe('open');
    const snapshot = (await limits.snapshot([e])).get(e);
    expect(snapshot?.state).toBe('open');
    expect(snapshot?.failures).toBe(3);
    expect(snapshot?.openUntil).toBeGreaterThan(Date.now() - 1000);
  });

  it('lets exactly one probe through once the wait is over; a good probe closes it', async () => {
    const e = id();
    for (let i = 0; i < 3; i++) await limits.record(e, false, false);
    await sleep(170);
    expect((await limits.snapshot([e])).get(e)?.state).toBe('half_open');
    expect(await limits.admit(e)).toBe('probe');
    expect(await limits.admit(e)).toBe('open');
    expect(await limits.record(e, true, true)).toBe('closed');
    expect(await limits.admit(e)).toBe('closed');
  });

  it('opens for twice as long after a failed probe, up to the cap', async () => {
    const e = id();
    for (let i = 0; i < 3; i++) await limits.record(e, false, false);
    await sleep(170);
    expect(await limits.admit(e)).toBe('probe');
    expect(await limits.record(e, false, true)).toBe('open');
    await sleep(170); // the first wait would be over by now; the second is 300 ms
    expect(await limits.admit(e)).toBe('open');
    await sleep(170);
    expect(await limits.admit(e)).toBe('probe');
  });

  it("doesn't extend the wait for requests that were already in flight", async () => {
    const e = id();
    for (let i = 0; i < 3; i++) await limits.record(e, false, false);
    const before = (await limits.snapshot([e])).get(e)?.openUntil;
    await sleep(20);
    expect(await limits.record(e, false, false)).toBeUndefined();
    expect((await limits.snapshot([e])).get(e)?.openUntil).toBe(before);
  });

  it('gives an unused probe back', async () => {
    const e = id();
    for (let i = 0; i < 3; i++) await limits.record(e, false, false);
    await sleep(170);
    expect(await limits.admit(e)).toBe('probe');
    await limits.releaseProbe(e);
    expect(await limits.admit(e)).toBe('probe');
  });

  it('rate-limits with a bucket that holds one second of tokens', async () => {
    const e = id();
    expect(await limits.take(e, 8, 5)).toBe(5);
    expect(await limits.take(e, 8, 5)).toBe(0);
    await limits.refund(e, 2, 5);
    expect(await limits.take(e, 8, 5)).toBe(2);
    await sleep(450); // 5 per second refills about 2
    const refilled = await limits.take(e, 8, 5);
    expect(refilled).toBeGreaterThanOrEqual(1);
    expect(refilled).toBeLessThanOrEqual(3);
  });

  it('turns the breaker off with a threshold of 0', async () => {
    const off = implementations.find(([name]) => name === _name);
    expect(off).toBeDefined();
    const disabled =
      _name === 'MemoryLimits'
        ? new MemoryLimits({ ...options, threshold: 0 })
        : await RedisLimits.connect(inject('redisUrl'), { ...options, threshold: 0 });
    const e = id();
    for (let i = 0; i < 10; i++) await disabled.record(e, false, false);
    expect(await disabled.admit(e)).toBe('closed');
    await disabled.close();
  });
});
