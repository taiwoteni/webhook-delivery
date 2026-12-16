import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { Sealer } from '../../src/core/sealing.ts';
import { generateSecret, verify } from '../../src/core/signing.ts';
import { createService, type Service } from '../../src/service.ts';
import { freshDatabaseUrl, receiver, sleep, testConfig, until } from '../helpers.ts';

/** The whole service against local receivers: real Postgres, real HTTP, Redis or in-memory limits. */
describe('delivery, end to end', () => {
  let service: Service | undefined;
  const closers: (() => Promise<void>)[] = [];

  afterEach(async () => {
    await service?.close(1000);
    service = undefined;
    for (const close of closers.splice(0)) await close();
  });

  async function start(overrides: Record<string, string> = {}) {
    service = await createService(
      testConfig({ DATABASE_URL: await freshDatabaseUrl(), ...overrides }),
    );
    return service;
  }

  async function addEndpoint(
    s: Service,
    url: string,
    extra: { max_in_flight?: number; rate_limit?: number } = {},
  ): Promise<{ id: string; secret: string }> {
    const secret = generateSecret();
    const sealer = new Sealer('test-only-not-a-secret');
    const endpoint = await s.store.createEndpoint(
      {
        url,
        description: '',
        event_types: [],
        rate_limit: extra.rate_limit ?? null,
        max_in_flight: extra.max_in_flight ?? null,
      },
      { sealed: sealer.seal(secret), hint: '' },
    );
    return { id: endpoint.id, secret };
  }

  const send = (s: Service, type: string, data: unknown = {}, ordering_key: string | null = null) =>
    s.store.ingest({ type, payload: data, ordering_key, idempotency_key: null, request_hash: '' });

  const deliveries = async (s: Service, endpointId: string) =>
    s.store.listDeliveries({ endpoint_id: endpointId, limit: 200 });

  it('delivers a signed request that a Standard Webhooks receiver accepts', async () => {
    const s = await start();
    const r = await receiver();
    closers.push(r.close);
    const { id, secret } = await addEndpoint(s, r.url);

    await send(s, 'order.paid', { order: 'o_1', amount: 1250 });
    await until(() => r.received.length === 1, 5000, 'the delivery');

    const [request] = r.received;
    expect(() => {
      verify(secret, request?.headers ?? {}, request?.body ?? '');
    }).not.toThrow();
    const body = JSON.parse(request?.body ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({
      type: 'order.paid',
      data: { order: 'o_1', amount: 1250 },
      sequence: 1,
    });
    expect(Date.parse(body['timestamp'] as string)).not.toBeNaN();
    await until(
      async () => (await deliveries(s, id))[0]?.status === 'succeeded',
      2000,
      'the success record',
    );
  });

  it('retries a failing receiver with the same webhook-id and body, then succeeds', async () => {
    const s = await start({ REDIS_URL: inject('redisUrl') });
    const r = await receiver((_req, n) => ({ status: n < 3 ? 503 : 200 }));
    closers.push(r.close);
    const { id } = await addEndpoint(s, r.url);

    await send(s, 'x.y');
    await until(() => r.received.length === 3, 5000, 'three attempts');
    expect(new Set(r.received.map((q) => q.headers['webhook-id'])).size).toBe(1);
    expect(new Set(r.received.map((q) => q.body)).size).toBe(1);

    await until(async () => (await deliveries(s, id))[0]?.status === 'succeeded', 2000, 'success');
    const [delivery] = await deliveries(s, id);
    const log = await s.store.getDelivery(delivery?.id ?? '');
    expect(log?.attempts.map((a) => [a.status_code, a.outcome])).toEqual([
      [503, 'retrying'],
      [503, 'retrying'],
      [200, 'succeeded'],
    ]);
  });

  it('moves a delivery to the dead-letter queue after the last attempt, and replays it', async () => {
    const s = await start({ BREAKER_FAILURE_THRESHOLD: '0' });
    let healthy = false;
    const r = await receiver(() => ({ status: healthy ? 200 : 500 }));
    closers.push(r.close);
    const { id } = await addEndpoint(s, r.url);

    await send(s, 'x.y');
    await until(
      async () => (await deliveries(s, id))[0]?.status === 'dead',
      5000,
      'the dead letter',
    );
    expect(r.received).toHaveLength(3);

    healthy = true;
    const [dead] = await deliveries(s, id);
    await s.store.replayDelivery(dead?.id ?? '');
    await until(() => r.received.length === 4, 3000, 'the replay');
    expect(r.received[3]?.headers['webhook-id']).toBe(r.received[0]?.headers['webhook-id']);
  });

  it('keeps a slow receiver to its own slots, so the healthy ones are not held up', async () => {
    // 4 worker slots; the slow endpoint may hold at most 2 of them.
    const s = await start({
      WORKER_CONCURRENCY: '4',
      DEFAULT_MAX_IN_FLIGHT: '2',
      BREAKER_FAILURE_THRESHOLD: '0',
    });
    const slow = await receiver(() => ({ status: 200, delayMs: 800 }));
    const fast = await receiver();
    closers.push(slow.close, fast.close);
    const slowEndpoint = await addEndpoint(s, slow.url);
    const fastEndpoint = await addEndpoint(s, fast.url);

    const started = Date.now();
    for (let i = 0; i < 10; i++) await send(s, 'x.y');
    await until(() => fast.received.length === 10, 3000, 'the fast receiver');
    // The fast receiver got all 10 while the slow one was still on its first pair.
    expect(Date.now() - started).toBeLessThan(700);
    expect(slow.received.length).toBeLessThanOrEqual(2);

    const inFlight = await sql<{ n: number }>`
      select count(*) as n from deliveries where endpoint_id = ${slowEndpoint.id} and status = 'in_flight'`.execute(
      s.db,
    );
    expect(inFlight.rows[0]?.n).toBeLessThanOrEqual(2);
    expect((await deliveries(s, fastEndpoint.id)).every((d) => d.status === 'succeeded')).toBe(
      true,
    );
  });

  it('opens the circuit on a dead receiver, then probes it and closes when it recovers', async () => {
    const s = await start({
      MAX_ATTEMPTS: '10',
      BREAKER_FAILURE_THRESHOLD: '3',
      BREAKER_OPEN_MS: '400',
    });
    let up = false;
    const r = await receiver(() => ({ status: up ? 200 : 500 }));
    closers.push(r.close);
    const { id } = await addEndpoint(s, r.url);

    for (let i = 0; i < 5; i++) await send(s, 'x.y');
    await until(
      async () => (await s.limits.snapshot([id])).get(id)?.state === 'open',
      3000,
      'the circuit to open',
    );
    const whenOpened = r.received.length;
    await sleep(200);
    // While open, nothing is sent at all.
    expect(r.received.length).toBe(whenOpened);

    up = true;
    await until(
      async () => (await deliveries(s, id)).every((d) => d.status === 'succeeded'),
      5000,
      'recovery',
    );
    expect((await s.limits.snapshot([id])).get(id)?.state).toBe('closed');
  });

  it('respects the per-endpoint rate limit', async () => {
    const s = await start();
    const r = await receiver();
    closers.push(r.close);
    await addEndpoint(s, r.url, { rate_limit: 10, max_in_flight: 50 });

    for (let i = 0; i < 25; i++) await send(s, 'x.y');
    // The bucket starts full (10), then refills at 10 a second.
    await until(() => r.received.length >= 10, 2000, 'the first burst');
    await sleep(500);
    expect(r.received.length).toBeLessThanOrEqual(16);
    await until(() => r.received.length === 25, 3000, 'the rest');
  });

  it('keeps per-key order through retries', async () => {
    const s = await start();
    const r = await receiver((req) => {
      const body = JSON.parse(req.body) as { sequence: number };
      // The first delivery fails twice; everything behind it with the same key must wait.
      const failures = r.received.filter((q) => q.body === req.body).length;
      return { status: body.sequence === 1 && failures <= 2 ? 500 : 200 };
    });
    closers.push(r.close);
    await addEndpoint(s, r.url);

    await send(s, 'x', { i: 1 }, 'k');
    await send(s, 'x', { i: 2 }, 'k');
    await send(s, 'x', { i: 3 }, 'other');
    await send(s, 'x', { i: 4 }, 'k');

    await until(() => r.received.length === 6, 5000, 'all deliveries');
    const order = r.received
      .map((q) => JSON.parse(q.body) as { data: { i: number }; ordering_key: string })
      .filter((b) => b.ordering_key === 'k')
      .map((b) => b.data.i);
    expect(order).toEqual([1, 1, 1, 2, 4]);
  });

  it('recovers deliveries left in flight by a worker that died', async () => {
    const url = await freshDatabaseUrl();
    const r = await receiver();
    closers.push(r.close);

    // An API-only process ingests, and a claim is made whose lease then runs out, as if its worker had died.
    const api = await createService(testConfig({ DATABASE_URL: url, ROLE: 'api' }));
    const { id } = await addEndpoint(api, r.url);
    await send(api, 'x.y');
    expect(
      (await api.store.claim(id, { want: 1, maxInFlight: 5, leaseMs: 1, probe: false }))
        ?.deliveries,
    ).toHaveLength(1);
    await api.close();

    service = await createService(testConfig({ DATABASE_URL: url }), { sweepMs: 50 });
    await until(() => r.received.length === 1, 3000, 'the recovered delivery');
    const s = service;
    await until(async () => (await deliveries(s, id))[0]?.status === 'succeeded', 2000, 'success');
    const [delivery] = await deliveries(s, id);
    // The lost attempt counts: the request may have reached the receiver before the worker died.
    expect(delivery?.attempt_count).toBe(2);
  });
});
