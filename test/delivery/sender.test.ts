import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSender } from '../../src/delivery/sender.ts';

describe('sender', () => {
  let server: http.Server;
  let base: string;
  const sender = createSender({ timeoutMs: 300, allowPrivateNetworks: true });
  const strict = createSender({ timeoutMs: 300, allowPrivateNetworks: false });

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        switch (req.url) {
          case '/ok':
            res.writeHead(204).end();
            return;
          case '/echo':
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({ headers: req.headers, body: Buffer.concat(chunks).toString() }),
            );
            return;
          case '/busy':
            res.writeHead(429, { 'retry-after': '7' }).end('slow down');
            return;
          case '/redirect':
            res.writeHead(302, { location: '/ok' }).end();
            return;
          case '/big':
            res.writeHead(500);
            res.end('x'.repeat(100_000));
            return;
          case '/hang':
            return; // never answers
          default:
            res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    sender.close();
    strict.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const send = (path: string, s = sender) =>
    s.send({ url: base + path, headers: { 'webhook-id': 'evt_1' }, body: '{"a":1}' });

  it('posts the body with the signature headers, and calls 2xx a success', async () => {
    expect(await send('/ok')).toMatchObject({ ok: true, statusCode: 204 });
    const echo = await send('/echo');
    const seen = JSON.parse(echo.excerpt ?? '{}') as {
      headers: Record<string, string>;
      body: string;
    };
    expect(seen.body).toBe('{"a":1}');
    expect(seen.headers).toMatchObject({
      'webhook-id': 'evt_1',
      'content-type': 'application/json',
      'user-agent': 'webhook-delivery/0.1',
    });
  });

  it('reads Retry-After, keeps only the start of the body, and does not follow redirects', async () => {
    expect(await send('/busy')).toMatchObject({
      ok: false,
      statusCode: 429,
      retryAfterMs: 7000,
      excerpt: 'slow down',
    });
    const big = await send('/big');
    expect(big).toMatchObject({ ok: false, statusCode: 500 });
    expect(big.excerpt).toHaveLength(1024);
    expect(await send('/redirect')).toMatchObject({ ok: false, statusCode: 302 });
  });

  it('gives up at the deadline, and reports connection errors', async () => {
    const hang = await send('/hang');
    expect(hang).toMatchObject({ ok: false, error: 'timed out after 300 ms' });
    expect(hang.durationMs).toBeGreaterThanOrEqual(290);
    const refused = await sender.send({ url: 'http://127.0.0.1:1/x', headers: {}, body: '' });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/ECONNREFUSED/);
  });

  it('refuses private addresses unless they are allowed, also when a name resolves to one', async () => {
    expect(await send('/ok', strict)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^blocked/),
    });
    const port = (server.address() as AddressInfo).port;
    const named = await strict.send({ url: `http://localhost:${port}/ok`, headers: {}, body: '' });
    expect(named).toMatchObject({ ok: false, error: expect.stringMatching(/^blocked: localhost/) });
  });
});
