import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { inject } from 'vitest';
import { type Config, loadConfig } from '../src/config.ts';

/** A new, empty database on the shared test Postgres. */
export async function freshDatabaseUrl(): Promise<string> {
  const base = inject('postgresUrl');
  const name = `test_${randomBytes(6).toString('hex')}`;
  const client = new pg.Client({ connectionString: base });
  await client.connect();
  await client.query(`create database ${name}`);
  await client.end();
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

export const TOKEN = 'test-token-0123456789';

/** Config for tests: fast retries and breakers, local receivers allowed. */
export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: inject('postgresUrl'),
    API_TOKEN: TOKEN,
    SECRET_KEY: 'test-only-not-a-secret',
    ALLOW_PRIVATE_NETWORKS: 'true',
    RETRY_BASE_MS: '20',
    RETRY_MAX_MS: '200',
    MAX_ATTEMPTS: '3',
    BREAKER_OPEN_MS: '300',
    BREAKER_MAX_OPEN_MS: '1000',
    REQUEST_TIMEOUT_MS: '1000',
    POLL_INTERVAL_MS: '20',
    ...overrides,
  });
}

export interface Received {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  at: number;
}

/**
 * A local receiver. `respond` decides each answer: a status, optionally after a delay. Records every request.
 */
export async function receiver(
  respond: (
    request: Received,
    count: number,
  ) => { status: number; delayMs?: number; headers?: Record<string, string> } = () => ({
    status: 200,
  }),
): Promise<{ url: string; received: Received[]; close: () => Promise<void> }> {
  const received: Received[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const request = {
        path: req.url ?? '/',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        at: Date.now(),
      };
      received.push(request);
      const { status, delayMs = 0, headers = {} } = respond(request, received.length);
      const timer = setTimeout(() => {
        if (!res.destroyed) res.writeHead(status, headers).end(status < 300 ? 'ok' : 'no');
      }, delayMs);
      res.on('close', () => {
        clearTimeout(timer);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    received,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** Polls `check` until it returns true, or fails after `timeoutMs`. */
export async function until(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  what = 'condition',
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
