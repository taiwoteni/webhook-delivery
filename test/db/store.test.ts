import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type Db } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { type Endpoint, Store } from '../../src/db/store.ts';
import { freshDatabaseUrl } from '../helpers.ts';

const secret = { sealed: Buffer.from('sealed'), hint: '…abcd' };
const lease = { leaseMs: 60_000, probe: false };

describe('Store', () => {
  let db: Db;
  let store: Store;

  beforeAll(async () => {
    db = createDatabase(await freshDatabaseUrl());
    expect(await migrate(db)).toEqual(['001_create_delivery_tables.sql']);
    expect(await migrate(db)).toEqual([]);
    store = new Store(db);
  });

  afterAll(async () => {
    await db.destroy();
  });

  beforeEach(async () => {
    await sql`truncate attempts, deliveries, events, endpoint_secrets, endpoint_counters, endpoints`.execute(
      db,
    );
  });

  const endpoint = (url: string, event_types: string[] = [], extra: Partial<Endpoint> = {}) =>
    store.createEndpoint(
      { url, description: '', event_types, rate_limit: null, max_in_flight: null, ...extra },
      secret,
    );

  const ingest = (
    type: string,
    extra: { ordering_key?: string; idempotency_key?: string; hash?: string } = {},
  ) =>
    store.ingest({
      type,
      payload: { n: 1 },
      ordering_key: extra.ordering_key ?? null,
      idempotency_key: extra.idempotency_key ?? null,
      request_hash: extra.hash ?? 'h',
    });

  const statuses = async (endpointId: string) =>
    (await store.listDeliveries({ endpoint_id: endpointId, limit: 100 }))
      .map((d) => d.status)
      .sort();

  it('fans an event out to the endpoints subscribed to its type, numbering each endpoint in order', async () => {
    const all = await endpoint('https://a.example/hook');
    const orders = await endpoint('https://b.example/hook', ['order.*']);
    const paid = await endpoint('https://c.example/hook', ['order.paid']);
    const users = await endpoint('https://d.example/hook', ['user.created']);
    const off = await endpoint('https://e.example/hook');
    await store.updateEndpoint(off.id, { disabled: true });

    expect(await ingest('order.paid')).toMatchObject({ deliveries: 3, duplicate: false });
    expect(await ingest('order.refunded')).toMatchObject({ deliveries: 2 });
    expect(await ingest('ordering.thing')).toMatchObject({ deliveries: 1 }); // order.* is a prefix of a segment
    expect(await ingest('user.created')).toMatchObject({ deliveries: 2 });

    const seqs = async (e: Endpoint) =>
      (await store.listDeliveries({ endpoint_id: e.id, limit: 100 }))
        .map((d) => d.seq)
        .sort((a, b) => a - b);
    expect(await seqs(all)).toEqual([1, 2, 3, 4]);
    expect(await seqs(orders)).toEqual([1, 2]);
    expect(await seqs(paid)).toEqual([1]);
    expect(await seqs(users)).toEqual([1]);
    expect(await seqs(off)).toEqual([]);
  });

  it('returns the first event for a repeated idempotency key, and refuses a different body', async () => {
    await endpoint('https://a.example/hook');
    const first = await ingest('order.paid', { idempotency_key: 'k1', hash: 'h1' });
    const again = await ingest('order.paid', { idempotency_key: 'k1', hash: 'h1' });
    const other = await ingest('order.paid', { idempotency_key: 'k1', hash: 'h2' });

    expect('event' in first && 'event' in again && again.event.id === first.event.id).toBe(true);
    expect(again).toMatchObject({ duplicate: true, deliveries: 1 });
    expect(other).toEqual({ conflict: true });
    const { rows } = await sql<{ n: number }>`select count(*) as n from events`.execute(db);
    expect(rows[0]?.n).toBe(1);
  });

  it('keeps sequence numbers gap-free under concurrent ingest', async () => {
    const a = await endpoint('https://a.example/hook');
    const b = await endpoint('https://b.example/hook');
    await Promise.all(Array.from({ length: 40 }, () => ingest('x.y')));
    for (const e of [a, b]) {
      const seqs = (await store.listDeliveries({ endpoint_id: e.id, limit: 100 })).map(
        (d) => d.seq,
      );
      expect(seqs.sort((x, y) => x - y)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    }
  });

  it('never claims past the in-flight cap, even with workers claiming at once', async () => {
    const e = await endpoint('https://a.example/hook');
    for (let i = 0; i < 20; i++) await ingest('x.y');

    const claims = await Promise.all(
      Array.from({ length: 6 }, () => store.claim(e.id, { want: 10, maxInFlight: 5, ...lease })),
    );
    const claimed = claims.flatMap((c) => c?.deliveries ?? []);
    expect(claimed).toHaveLength(5);
    expect(new Set(claimed.map((d) => d.id)).size).toBe(5);
    expect(await statuses(e.id)).toEqual([
      ...Array<string>(5).fill('in_flight'),
      ...Array<string>(15).fill('pending'),
    ]);
  });

  it('claims oldest first, and hands out the event, its payload and the active secrets', async () => {
    const e = await endpoint('https://a.example/hook');
    await ingest('first');
    await ingest('second');
    const claim = await store.claim(e.id, { want: 1, maxInFlight: 5, ...lease });
    expect(claim?.deliveries).toEqual([
      expect.objectContaining({ type: 'first', seq: 1, payload: { n: 1 }, attempt_count: 1 }),
    ]);
    expect(claim?.secrets).toEqual([secret.sealed]);
    expect(claim?.endpoint.url).toBe('https://a.example/hook');
  });

  it('holds back a delivery until every earlier one with the same ordering key has finished', async () => {
    const e = await endpoint('https://a.example/hook');
    await ingest('o', { ordering_key: 'order-1' }); // seq 1
    await ingest('o', { ordering_key: 'order-2' }); // seq 2
    await ingest('o', { ordering_key: 'order-1' }); // seq 3
    await ingest('o'); // seq 4, no key

    const first = await store.claim(e.id, { want: 10, maxInFlight: 10, ...lease });
    expect(first?.deliveries.map((d) => d.seq)).toEqual([1, 2, 4]);

    // seq 1 fails and waits for a retry: seq 3 still waits behind it.
    const one = first?.deliveries.find((d) => d.seq === 1);
    await store.complete(
      e.id,
      { id: one?.id ?? '', attempt: 1, token: first?.token ?? '' },
      {
        started_at: new Date(),
        duration_ms: 5,
        status_code: 500,
        error: null,
        response_excerpt: null,
      },
      'retrying',
      0,
    );
    const second = await store.claim(e.id, { want: 10, maxInFlight: 10, ...lease });
    expect(second?.deliveries.map((d) => d.seq)).toEqual([1]);

    await store.complete(
      e.id,
      { id: one?.id ?? '', attempt: 2, token: second?.token ?? '' },
      {
        started_at: new Date(),
        duration_ms: 5,
        status_code: 200,
        error: null,
        response_excerpt: null,
      },
      'succeeded',
    );
    const third = await store.claim(e.id, { want: 10, maxInFlight: 10, ...lease });
    expect(third?.deliveries.map((d) => d.seq)).toEqual([3]);
  });

  it('lets a probe through only when nothing is in flight', async () => {
    const e = await endpoint('https://a.example/hook');
    for (let i = 0; i < 3; i++) await ingest('x');
    expect(
      (await store.claim(e.id, { want: 5, maxInFlight: 5, leaseMs: 60_000, probe: true }))
        ?.deliveries,
    ).toHaveLength(1);
    expect(
      (await store.claim(e.id, { want: 5, maxInFlight: 5, leaseMs: 60_000, probe: true }))
        ?.deliveries,
    ).toHaveLength(0);
  });

  it('records attempts, and only the holder of a claim can move the delivery', async () => {
    const e = await endpoint('https://a.example/hook');
    await ingest('x');
    const claim = await store.claim(e.id, { want: 1, maxInFlight: 5, ...lease });
    const d = claim?.deliveries[0];
    const attempt = {
      started_at: new Date(),
      duration_ms: 12,
      status_code: 503,
      error: null,
      response_excerpt: 'busy',
    };

    expect(
      await store.complete(
        e.id,
        { id: d?.id ?? '', attempt: 1, token: randomUUID() },
        attempt,
        'dead',
      ),
    ).toBe(false);
    expect(
      await store.complete(
        e.id,
        { id: d?.id ?? '', attempt: 1, token: claim?.token ?? '' },
        attempt,
        'retrying',
        60_000,
      ),
    ).toBe(true);

    const stored = await store.getDelivery(d?.id ?? '');
    expect(stored).toMatchObject({ status: 'pending', attempt_count: 1, last_status_code: 503 });
    expect(stored?.next_attempt_at.getTime()).toBeGreaterThan(Date.now() + 50_000);
    // Both attempts are in the log: the stale one happened too.
    expect(stored?.attempts.map((a) => a.outcome)).toEqual(['dead', 'retrying']);
    expect(await store.dueEndpoints()).toEqual([]);
  });

  it('puts back deliveries whose lease expired, dead-lettering those out of attempts', async () => {
    const e = await endpoint('https://a.example/hook');
    await ingest('x');
    await ingest('y');
    const claim = await store.claim(e.id, { want: 2, maxInFlight: 5, leaseMs: 1, probe: false });
    await sql`update deliveries set attempt_count = 3 where seq = 2`.execute(db);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(await store.recoverLeases(3)).toBe(2);
    const rows = await store.listDeliveries({ endpoint_id: e.id, limit: 10 });
    expect(rows.find((d) => d.seq === 1)).toMatchObject({
      status: 'pending',
      last_error: expect.stringMatching(/lease expired/),
    });
    expect(rows.find((d) => d.seq === 2)).toMatchObject({ status: 'dead' });
    expect(claim?.deliveries).toHaveLength(2);
  });

  it('dead-letters deliveries pending longer than the maximum age', async () => {
    const e = await endpoint('https://a.example/hook');
    await ingest('x');
    await sql`update deliveries set created_at = now() - interval '2 hours'`.execute(db);
    await ingest('y');
    expect(await store.expireOld(60 * 60 * 1000)).toBe(1);
    expect(await statuses(e.id)).toEqual(['dead', 'pending']);
  });

  it('replays one finished delivery as a new delivery of the same event', async () => {
    const e = await endpoint('https://a.example/hook');
    await ingest('x');
    const [original] = await store.listDeliveries({ endpoint_id: e.id, limit: 1 });
    expect(await store.replayDelivery(original?.id ?? '')).toBe('unfinished');
    await sql`update deliveries set status = 'dead'`.execute(db);

    const replay = await store.replayDelivery(original?.id ?? '');
    expect(replay).toMatchObject({
      event_id: original?.event_id,
      seq: 2,
      status: 'pending',
      replay_of: original?.id,
    });
    expect(await store.replayDelivery('3f1c2b9e-1111-4a2b-8c3d-000000000000')).toBe('not_found');
  });

  it("replays a time range: each event's latest delivery, if it has a chosen status, in order", async () => {
    const e = await endpoint('https://a.example/hook');
    for (let i = 0; i < 5; i++) await ingest(`t${i}`);
    await sql`update deliveries set status = case when seq in (2, 4) then 'dead' else 'succeeded' end`.execute(
      db,
    );

    const from = new Date(Date.now() - 60_000);
    const to = new Date(Date.now() + 1000);
    expect(await store.replayRange(e.id, { from, to, statuses: ['dead'], limit: 100 })).toBe(2);
    const replays = (
      await store.listDeliveries({ endpoint_id: e.id, status: 'pending', limit: 10 })
    ).sort((a, b) => a.seq - b.seq);
    expect(replays.map((d) => [d.seq, d.event_type])).toEqual([
      [6, 't1'],
      [7, 't3'],
    ]);
    // Their latest deliveries are now pending, so the same request finds nothing more.
    expect(await store.replayRange(e.id, { from, to, statuses: ['dead'], limit: 100 })).toBe(0);
    expect(await store.replayRange(e.id, { from, to, statuses: ['succeeded'], limit: 2 })).toBe(2);
  });

  it('rotates secrets with an overlap, and updates endpoints field by field', async () => {
    const e = await endpoint('https://a.example/hook', [], { rate_limit: 5 });
    await store.rotateSecret(e.id, { sealed: Buffer.from('new'), hint: '…new1' }, 60_000);
    const secrets = await store.secretInfo(e.id);
    expect(secrets.map((s) => s.hint)).toEqual(['…new1', '…abcd']);
    expect(secrets[1]?.expires_at?.getTime()).toBeGreaterThan(Date.now());

    await store.rotateSecret(e.id, { sealed: Buffer.from('newer'), hint: '…new2' }, 0);
    expect((await store.secretInfo(e.id)).map((s) => s.hint)).toEqual(['…new2']);

    const updated = await store.updateEndpoint(e.id, { description: 'billing', max_in_flight: 3 });
    expect(updated).toMatchObject({
      description: 'billing',
      max_in_flight: 3,
      rate_limit: 5,
      url: e.url,
    });
    expect((await store.updateEndpoint(e.id, { rate_limit: null }))?.rate_limit).toBeNull();
    expect((await store.updateEndpoint(e.id, { disabled: true }))?.disabled_at).toBeInstanceOf(
      Date,
    );
    expect((await store.updateEndpoint(e.id, { disabled: false }))?.disabled_at).toBeNull();
    expect(
      await store.updateEndpoint('3f1c2b9e-1111-4a2b-8c3d-000000000000', { description: 'x' }),
    ).toBeUndefined();
  });

  it('reports per-endpoint queue and last-minute stats', async () => {
    const e = await endpoint('https://a.example/hook');
    await ingest('x');
    await ingest('y');
    const claim = await store.claim(e.id, { want: 1, maxInFlight: 5, ...lease });
    const d = claim?.deliveries[0];
    await store.complete(
      e.id,
      { id: d?.id ?? '', attempt: 1, token: claim?.token ?? '' },
      {
        started_at: new Date(),
        duration_ms: 40,
        status_code: 200,
        error: null,
        response_excerpt: null,
      },
      'succeeded',
    );
    const [stats] = await store.endpointStats();
    expect(stats).toMatchObject({
      pending: 1,
      in_flight: 0,
      dead: 0,
      succeeded_1m: 1,
      failed_1m: 0,
      p50_ms: 40,
    });
  });
});
