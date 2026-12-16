import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verify } from '../../src/core/signing.ts';
import { createService, type Service } from '../../src/service.ts';
import { freshDatabaseUrl, receiver, testConfig, TOKEN, until } from '../helpers.ts';

describe('HTTP API', () => {
  let service: Service;
  let hook: Awaited<ReturnType<typeof receiver>>;
  const auth = { authorization: `Bearer ${TOKEN}` };

  beforeAll(async () => {
    service = await createService(testConfig({ DATABASE_URL: await freshDatabaseUrl() }), {
      statsMs: 50,
    });
    hook = await receiver();
  });

  afterAll(async () => {
    await service.close(500);
    await hook.close();
  });

  const call = async (
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    payload?: unknown,
    headers = {},
  ) => {
    const response = await service.app.inject({
      method,
      url,
      headers: { ...auth, ...headers },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return {
      status: response.statusCode,
      headers: response.headers,
      body: response.json<Record<string, unknown>>(),
    };
  };

  it('needs the token everywhere except health checks', async () => {
    expect((await service.app.inject({ url: '/health/live' })).statusCode).toBe(200);
    expect((await service.app.inject({ url: '/health/ready' })).json()).toEqual({ status: 'ok' });
    const denied = await service.app.inject({ url: '/api/endpoints' });
    expect(denied.statusCode).toBe(401);
    expect(denied.headers['www-authenticate']).toContain('Basic');
    expect(denied.headers['content-type']).toContain('application/problem+json');
    const basic = `Basic ${Buffer.from(`ops:${TOKEN}`).toString('base64')}`;
    expect(
      (await service.app.inject({ url: '/dashboard', headers: { authorization: basic } }))
        .statusCode,
    ).toBe(200);
    expect((await service.app.inject({ url: '/', headers: auth })).headers.location).toBe(
      '/dashboard',
    );
  });

  it('registers an endpoint and shows its secret once', async () => {
    const created = await call('POST', '/api/endpoints', {
      url: hook.url,
      event_types: ['order.*'],
      rate_limit: 20,
    });
    expect(created.status).toBe(201);
    expect(created.body['secret']).toMatch(/^whsec_/);
    expect(created.headers.location).toBe(`/api/endpoints/${String(created.body['id'])}`);

    const shown = await call('GET', `/api/endpoints/${String(created.body['id'])}`);
    expect(shown.body).not.toHaveProperty('secret');
    expect(shown.body['secrets']).toEqual([
      expect.objectContaining({ hint: expect.stringMatching(/^…/) }),
    ]);
    expect(shown.body['breaker']).toMatchObject({ state: 'closed' });
    expect((await call('GET', '/api/endpoints')).body).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: created.body['id'] })]),
    );
  });

  it('rejects bad endpoints with a problem detail', async () => {
    const bad = await call('POST', '/api/endpoints', {
      url: hook.url,
      event_types: ['not valid'],
      extra: 1,
    });
    expect(bad.status).toBe(400);
    expect(bad.body['issues']).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: ['event_types', 0] })]),
    );
    expect((await call('POST', '/api/endpoints', { url: 'ftp://x' })).body['title']).toBe(
      'Invalid URL',
    );
    expect((await call('GET', '/api/endpoints/nope')).status).toBe(404);
    expect((await call('GET', '/api/endpoints/3f1c2b9e-1111-4a2b-8c3d-000000000000')).status).toBe(
      404,
    );
    expect(
      (await call('PATCH', '/api/endpoints/3f1c2b9e-1111-4a2b-8c3d-000000000000', {})).status,
    ).toBe(404);
  });

  it('refuses private addresses when they are not allowed', async () => {
    const strict = await createService(
      testConfig({
        DATABASE_URL: await freshDatabaseUrl(),
        ALLOW_PRIVATE_NETWORKS: 'false',
        ROLE: 'api',
      }),
    );
    const response = await strict.app.inject({
      method: 'POST',
      url: '/api/endpoints',
      headers: auth,
      payload: { url: 'http://169.254.169.254/latest/meta-data' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ detail: expect.stringMatching(/private/) });
    await strict.close();
  });

  it('accepts events, fans them out, and delivers them signed', async () => {
    const created = await call('POST', '/api/endpoints', { url: hook.url });
    const secret = String(created.body['secret']);
    const before = hook.received.length;

    const accepted = await call('POST', '/api/events', { type: 'order.paid', data: { id: 'o_9' } });
    expect(accepted.status).toBe(202);
    expect(accepted.body['deliveries']).toBe(2); // this endpoint and the order.* one above
    await until(() => hook.received.length === before + 2, 5000, 'two deliveries');

    const signedForThis = hook.received.slice(before).filter((q) => {
      try {
        verify(secret, q.headers, q.body);
        return true;
      } catch {
        return false;
      }
    });
    expect(signedForThis).toHaveLength(1);

    const event = await call('GET', `/api/events/${String(accepted.body['id'])}`);
    expect(event.body['payload']).toEqual({ id: 'o_9' });
    expect(event.body['deliveries']).toHaveLength(2);
  });

  it('honours Idempotency-Key', async () => {
    const send = (data: unknown) =>
      call(
        'POST',
        '/api/events',
        { type: 'user.created', data },
        { 'idempotency-key': 'signup-42' },
      );
    const first = await send({ user: 42 });
    const again = await send({ user: 42 });
    const changed = await send({ user: 43 });
    expect(first.status).toBe(202);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body['id'], duplicate: true });
    expect(changed.status).toBe(422);
    const tooLong = await call(
      'POST',
      '/api/events',
      { type: 'a', data: 1 },
      { 'idempotency-key': 'k'.repeat(201) },
    );
    expect(tooLong.status).toBe(400);
    expect((await call('POST', '/api/events', { type: 'bad type', data: 1 })).status).toBe(400);
  });

  it('lists, shows and replays deliveries', async () => {
    const created = await call('POST', '/api/endpoints', { url: hook.url, event_types: ['ping'] });
    const endpointId = String(created.body['id']);
    await call('POST', '/api/events', { type: 'ping', data: null });
    let deliveryId = '';
    await until(
      async () => {
        const list = await call(
          'GET',
          `/api/deliveries?endpoint_id=${endpointId}&status=succeeded`,
        );
        const rows = list.body as unknown as { id: string }[];
        deliveryId = rows[0]?.id ?? '';
        return rows.length === 1;
      },
      5000,
      'the delivery to succeed',
    );

    const shown = await call('GET', `/api/deliveries/${deliveryId}`);
    expect(shown.body).toMatchObject({ status: 'succeeded', event_type: 'ping', seq: 1 });
    expect(shown.body['attempts']).toEqual([
      expect.objectContaining({ status_code: 200, outcome: 'succeeded' }),
    ]);

    const replay = await call('POST', `/api/deliveries/${deliveryId}/replay`);
    expect(replay.status).toBe(201);
    expect(replay.body).toMatchObject({ replay_of: deliveryId, seq: 2 });
    expect((await call('POST', `/api/deliveries/${String(replay.body['id'])}/replay`)).status).toBe(
      409,
    );
    expect((await call('GET', '/api/deliveries?status=lost')).status).toBe(400);
    expect((await call('GET', '/api/deliveries/3f1c2b9e-1111-4a2b-8c3d-000000000000')).status).toBe(
      404,
    );

    const range = await call('POST', `/api/endpoints/${endpointId}/replay`, {
      from: '2020-01-01T00:00:00Z',
      statuses: ['dead'],
    });
    expect(range).toMatchObject({ status: 202, body: { replayed: 0 } });
  });

  it('rotates secrets and updates endpoints', async () => {
    const created = await call('POST', '/api/endpoints', { url: hook.url, event_types: ['none'] });
    const id = String(created.body['id']);
    const rotated = await call('POST', `/api/endpoints/${id}/secret/rotate`);
    expect(rotated.body['secret']).toMatch(/^whsec_/);
    expect(rotated.body['secret']).not.toBe(created.body['secret']);
    expect(rotated.body['secrets']).toHaveLength(2);

    const patched = await call('PATCH', `/api/endpoints/${id}`, {
      description: 'billing',
      disabled: true,
    });
    expect(patched.body).toMatchObject({ description: 'billing', disabled_at: expect.any(String) });
    expect((await call('PATCH', `/api/endpoints/${id}`, { url: 'gopher://x' })).status).toBe(400);
  });

  it('streams attempts and snapshots to the dashboard', async () => {
    await service.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = service.app.server.address() as AddressInfo;
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/api/stream`, {
      headers: auth,
      signal: controller.signal,
    });
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = '';
    await call('POST', '/api/events', { type: 'order.streamed', data: {} });
    const deadline = Date.now() + 5000;
    while (
      !(text.includes('event: stats') && text.includes('event: attempt')) &&
      Date.now() < deadline
    ) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    controller.abort();
    expect(text).toContain('event: stats');
    expect(text).toContain('event: attempt');
    expect(text).toMatch(/"outcome":"succeeded"/);
  });
});
