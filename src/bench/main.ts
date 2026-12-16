import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import pg from 'pg';
import { loadConfig } from '../config.ts';
import { createService } from '../service.ts';
import { chart } from './chart.ts';
import type { Arrival, Behaviour, FromReceivers, ToReceivers } from './receivers.ts';

/**
 * The isolation benchmark. Ten endpoints subscribe to every event; a producer sends events through the HTTP API
 * at a steady rate; each event fans out to all ten. In each scenario receiver 0 behaves differently and the
 * other nine are healthy, and we measure how long the healthy nine waited, from the producer sending an event
 * to the receiver getting it. Each scenario runs with isolation on (per-endpoint in-flight cap and circuit
 * breaker, the defaults) and, for contrast, off (one shared pool, no breaker).
 *
 *   pnpm bench            the full run behind docs/bench.md (about 3 minutes)
 *   pnpm bench --quick    a short run to check it works
 *   pnpm bench --only hanging   one scenario (results aren't written)
 */

const { values } = parseArgs({
  options: { quick: { type: 'boolean', default: false }, only: { type: 'string' } },
});
const RATE = values.quick ? 20 : 40; // events a second; each becomes 10 deliveries
const SECONDS = values.quick ? 8 : 30;
const DRAIN_MS = values.quick ? 15_000 : 30_000;
const ENDPOINTS = 10;
const TOKEN = 'bench-token-0123456789';

interface Scenario {
  id: string;
  label: string;
  bad: Behaviour | undefined;
  isolation: boolean;
}

const SCENARIOS: Scenario[] = [
  { id: 'baseline', label: 'All ten healthy', bad: undefined, isolation: true },
  { id: 'failing', label: 'One answers 500 to everything', bad: 'failing', isolation: true },
  { id: 'failing-off', label: 'One answers 500 to everything', bad: 'failing', isolation: false },
  { id: 'hanging', label: 'One never answers (10 s timeout)', bad: 'hanging', isolation: true },
  {
    id: 'hanging-off',
    label: 'One never answers (10 s timeout)',
    bad: 'hanging',
    isolation: false,
  },
];

export interface Result {
  scenario: Scenario;
  events: number;
  expected: number;
  delivered: number;
  duplicates: number;
  badSignatures: number;
  badReceiverRequests: number;
  ingestFailures: number;
  latency: { p50: number; p95: number; p99: number; max: number };
  /** p99 latency to the healthy receivers, by the second the event was sent in. */
  timeline: { second: number; p99: number }[];
  /** Events a second the producer actually achieved, and how long each phase took. */
  sendRate: number;
  seconds: { send: number; drain: number; close: number };
}

const quantile = (sorted: number[], q: number) =>
  sorted.length === 0
    ? Number.NaN
    : (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? NaN);

async function freshDatabase(base: string): Promise<string> {
  const name = `bench_${randomBytes(4).toString('hex')}`;
  const client = new pg.Client({ connectionString: base });
  await client.connect();
  await client.query(`create database ${name}`);
  await client.end();
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

async function run(scenario: Scenario, postgresUrl: string, redisUrl: string): Promise<Result> {
  const child = fork(new URL('./receivers.ts', import.meta.url), { stdio: 'inherit' });
  const ask = <K extends FromReceivers['kind']>(message: ToReceivers, kind: K) =>
    new Promise<Extract<FromReceivers, { kind: K }>>((resolve) => {
      const listener = (reply: FromReceivers) => {
        if (reply.kind !== kind) return;
        child.off('message', listener);
        resolve(reply as Extract<FromReceivers, { kind: K }>);
      };
      child.on('message', listener);
      child.send(message);
    });

  const behaviours: Behaviour[] = Array.from({ length: ENDPOINTS }, (_, i) =>
    i === 0 && scenario.bad ? scenario.bad : 'healthy',
  );
  const { ports } = await ask({ kind: 'start', behaviours }, 'ports');

  const config = loadConfig({
    NODE_ENV: 'production',
    LOG_LEVEL: 'warn',
    DATABASE_URL: await freshDatabase(postgresUrl),
    REDIS_URL: redisUrl,
    API_TOKEN: TOKEN,
    SECRET_KEY: 'bench-only-not-a-secret',
    ALLOW_PRIVATE_NETWORKS: 'true',
    PORT: '0',
    ...(scenario.isolation ? {} : { DEFAULT_MAX_IN_FLIGHT: '64', BREAKER_FAILURE_THRESHOLD: '0' }),
  });
  const service = await createService(config);
  await service.app.listen({ host: '127.0.0.1', port: 0 });
  const api = `http://127.0.0.1:${(service.app.server.address() as AddressInfo).port}`;
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

  const secrets: string[] = [];
  for (const port of ports) {
    const response = await fetch(`${api}/api/endpoints`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: `http://127.0.0.1:${port}/hook` }),
    });
    secrets.push(((await response.json()) as { secret: string }).secret);
  }
  await ask({ kind: 'secrets', secrets }, 'ready');

  // Send at a steady rate, on a schedule rather than one after another, so a slow ingest can't slow the load.
  const events = RATE * SECONDS;
  const start = Date.now();
  let ingestFailures = 0;
  const sends: Promise<void>[] = [];
  for (let i = 0; i < events; i++) {
    const wait = start + (i * 1000) / RATE - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    sends.push(
      fetch(`${api}/api/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type: 'bench.tick', data: { i, sent_at: Date.now() } }),
      })
        .then((response) => {
          if (response.status !== 202) ingestFailures += 1;
          return response.body?.cancel();
        })
        .catch(() => {
          ingestFailures += 1;
        }),
    );
  }
  await Promise.all(sends);
  const sendSeconds = (Date.now() - start) / 1000;

  const healthy = behaviours.map((b, i) => (b === 'healthy' ? i : -1)).filter((i) => i >= 0);
  const expected = events * healthy.length;
  const drainStart = Date.now();
  const deadline = drainStart + DRAIN_MS;
  let report = await ask({ kind: 'report' }, 'report');
  while (
    new Set(report.arrivals.map((a) => `${a.receiver}/${a.id}`)).size < expected &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    report = await ask({ kind: 'report' }, 'report');
  }

  const closeStart = Date.now();
  await service.close(500);
  child.kill();
  const closeSeconds = (Date.now() - closeStart) / 1000;
  const drainSeconds = (closeStart - drainStart) / 1000;

  const first = new Map<string, Arrival>();
  for (const arrival of report.arrivals) {
    const key = `${arrival.receiver}/${arrival.id}`;
    if (!first.has(key)) first.set(key, arrival);
  }
  const arrivals = [...first.values()].filter((a) => healthy.includes(a.receiver));
  const latencies = arrivals.map((a) => a.latencyMs).sort((a, b) => a - b);

  const bySecond = new Map<number, number[]>();
  for (const a of arrivals) {
    const second = Math.floor((a.sentAt - start) / 1000);
    bySecond.set(second, [...(bySecond.get(second) ?? []), a.latencyMs]);
  }
  const timeline = [...bySecond.entries()]
    .sort(([a], [b]) => a - b)
    .map(([second, values]) => ({
      second,
      p99: quantile(
        values.sort((a, b) => a - b),
        0.99,
      ),
    }));

  return {
    scenario,
    events,
    expected,
    delivered: arrivals.length,
    duplicates: report.arrivals.length - first.size,
    badSignatures: report.arrivals.filter((a) => !a.signed).length,
    badReceiverRequests: scenario.bad ? (report.requests[0] ?? 0) : 0,
    ingestFailures,
    latency: {
      p50: quantile(latencies, 0.5),
      p95: quantile(latencies, 0.95),
      p99: quantile(latencies, 0.99),
      max: latencies.at(-1) ?? Number.NaN,
    },
    timeline,
    sendRate: Math.round((events / sendSeconds) * 10) / 10,
    seconds: {
      send: Math.round(sendSeconds),
      drain: Math.round(drainSeconds),
      close: Math.round(closeSeconds * 10) / 10,
    },
  };
}

const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

function markdown(results: Result[], machine: string): string {
  const rows = results.map((r) => {
    const delivered = `${r.delivered.toLocaleString('en')} of ${r.expected.toLocaleString('en')}`;
    return `| ${r.scenario.label} | ${r.scenario.isolation ? 'on' : 'off'} | ${delivered} | ${fmtMs(r.latency.p50)} | ${fmtMs(r.latency.p95)} | ${fmtMs(r.latency.p99)} | ${fmtMs(r.latency.max)} |`;
  });
  return `# Benchmark: one bad receiver, nine healthy ones

Generated by \`pnpm bench\` on ${new Date().toISOString().slice(0, 10)}. ${machine}

**Setup.** Ten endpoints, each subscribed to every event. A producer sends ${RATE} events a second for ${SECONDS} seconds through the HTTP API (${RATE * SECONDS} events, ${RATE * SECONDS * ENDPOINTS} deliveries). Receiver 0 misbehaves; receivers 1 to 9 answer in 5 to 25 ms. Latency is from the producer sending an event to a healthy receiver getting it, so it includes ingest, the queue, signing and the request. One process runs the API and the worker (64 request slots); the receivers run in a separate process. Postgres 18 and Redis 8 run in Docker.

**Isolation on** is the default configuration: at most 8 requests in flight per endpoint, and a circuit that opens after 5 consecutive failures. **Off** lets one endpoint use all 64 slots and turns the breaker off.

| Bad receiver | Isolation | Healthy deliveries | p50 | p95 | p99 | max |
| --- | --- | --- | --- | --- | --- | --- |
${rows.join('\n')}

The producer kept to the schedule in every scenario (achieved rates: ${results.map((r) => `${r.sendRate}/s`).join(', ')}). A healthy delivery that hadn't arrived ${DRAIN_MS / 1000} seconds after the last event was sent is counted as not delivered; its latency is missing from the percentiles, so in a row with missing deliveries the true percentiles are higher than shown.

Every healthy delivery carried a valid signature (bad signatures: ${results.reduce((n, r) => n + r.badSignatures, 0)}). Repeats seen by healthy receivers: ${results.reduce((n, r) => n + r.duplicates, 0)}. Ingest failures: ${results.reduce((n, r) => n + r.ingestFailures, 0)}.

![p99 latency to the nine healthy receivers, per second, with one receiver that never answers](bench-isolation.svg)

## What the numbers say

${results
  .filter((r) => r.scenario.bad)
  .map(
    (r) =>
      `- **${r.scenario.label}, isolation ${r.scenario.isolation ? 'on' : 'off'}**: the bad receiver was sent ${r.badReceiverRequests.toLocaleString('en')} requests; the healthy nine got ${r.delivered.toLocaleString('en')} of ${r.expected.toLocaleString('en')}, p99 ${fmtMs(r.latency.p99)}.`,
  )
  .join('\n')}

## Limits of this benchmark

- One machine, so the producer, the service, the receivers and the databases share CPUs. Absolute numbers will differ elsewhere; the comparison between rows is the point.
- One worker process. Several workers share the in-flight caps and circuits through Postgres and Redis (tested), but weren't measured here.
- The healthy receivers are fast and local. A real receiver over the internet adds its own network time.
- ${SECONDS} seconds per scenario: long enough to fill the bad receiver's slots many times over, but not to see the circuit's longer waits (it doubles up to 5 minutes) or the dead-letter queue (after 12 attempts, over about 3 hours by default).
`;
}

const started = Date.now();
console.log(`Starting Postgres and Redis (${values.quick ? 'quick run' : 'full run'})…`);
const [postgres, redis] = await Promise.all([
  new PostgreSqlContainer('postgres:18.7-alpine').start(),
  new RedisContainer('redis:8.12.2-alpine').start(),
]);

const results: Result[] = [];
try {
  for (const scenario of SCENARIOS.filter(
    (s) => values.only === undefined || s.id === values.only,
  )) {
    process.stdout.write(`${scenario.label} (isolation ${scenario.isolation ? 'on' : 'off'})… `);
    const result = await run(scenario, postgres.getConnectionUri(), redis.getConnectionUrl());
    results.push(result);
    console.log(
      `${result.delivered}/${result.expected} delivered, p50 ${fmtMs(result.latency.p50)}, p99 ${fmtMs(result.latency.p99)}; ` +
        `sent ${result.sendRate}/s, phases ${JSON.stringify(result.seconds)}`,
    );
  }
} finally {
  await Promise.all([postgres.stop(), redis.stop()]);
}

const cpus = os.cpus();
const host = process.env['BENCH_HOST'] ? `${process.env['BENCH_HOST']}; ` : '';
const machine = `${host}${cpus.length} CPUs and ${Math.round(os.totalmem() / 2 ** 30)} GiB visible to the run, Node ${process.version} on ${os.platform()}/${os.arch()}.`;
// A run where the producer fell behind (the machine slept or was starved) measured the machine, not the service.
const slow = results.filter((r) => r.sendRate < RATE * 0.95);
if (slow.length > 0) {
  console.error(
    `Not writing results: the producer fell behind in ${slow.map((r) => `${r.scenario.id} (${r.sendRate}/s)`).join(', ')}. ` +
      'Run again on an idle machine that stays awake.',
  );
  process.exitCode = 1;
} else if (!values.quick && values.only === undefined) {
  writeFileSync(new URL('../../docs/bench.md', import.meta.url), markdown(results, machine));
  writeFileSync(
    new URL('../../docs/bench-results.json', import.meta.url),
    `${JSON.stringify(results, null, 2)}\n`,
  );
  const on = results.find((r) => r.scenario.id === 'hanging');
  const off = results.find((r) => r.scenario.id === 'hanging-off');
  if (on && off)
    writeFileSync(new URL('../../docs/bench-isolation.svg', import.meta.url), chart(on, off));
  console.log('Wrote docs/bench.md, docs/bench-results.json and docs/bench-isolation.svg');
}
console.log(`Done in ${Math.round((Date.now() - started) / 1000)} s.`);
