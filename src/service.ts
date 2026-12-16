import { sql } from 'kysely';
import type { FastifyInstance } from 'fastify';
import type { Config } from './config.ts';
import { type Limits, MemoryLimits } from './core/limits.ts';
import { Sealer } from './core/sealing.ts';
import { createDatabase, type Db } from './db/database.ts';
import { migrate } from './db/migrate.ts';
import { Store } from './db/store.ts';
import {
  DUE_CHANNEL,
  Feed,
  FEED_CHANNEL,
  FeedNotifier,
  Listener,
  parseFeedPayload,
} from './delivery/feed.ts';
import { createSender, type Send } from './delivery/sender.ts';
import { Worker } from './delivery/worker.ts';
import { buildApp } from './http/app.ts';
import { RedisLimits } from './redis/limits.ts';

export interface Service {
  app: FastifyInstance;
  db: Db;
  store: Store;
  limits: Limits;
  worker: Worker | undefined;
  /** Stops taking work, lets requests in flight finish (up to `graceMs`), then closes everything. */
  close(graceMs?: number): Promise<void>;
}

/**
 * Wires the service from config: migrations, the limits store, the API and/or the worker (by ROLE), and the
 * LISTEN connection that wakes workers on new work and carries the live feed. Doesn't listen on a port;
 * index.ts does that. `send` can be replaced in tests.
 */
export async function createService(
  config: Config,
  overrides: { send?: Send; statsMs?: number; sweepMs?: number } = {},
): Promise<Service> {
  const db = createDatabase(config.DATABASE_URL);
  await migrate(db);
  const store = new Store(db);

  const breaker = {
    threshold: config.BREAKER_FAILURE_THRESHOLD,
    openMs: config.BREAKER_OPEN_MS,
    maxOpenMs: config.BREAKER_MAX_OPEN_MS,
    probeLeaseMs: config.REQUEST_TIMEOUT_MS + 30_000,
  };
  const redis =
    config.REDIS_URL === undefined
      ? undefined
      : await RedisLimits.connect(config.REDIS_URL, breaker);
  const limits: Limits = redis ?? new MemoryLimits(breaker);
  const sealer = new Sealer(config.SECRET_KEY);
  const feed = new Feed();
  const listener = new Listener(config.DATABASE_URL);

  const runsApi = config.ROLE !== 'worker';
  const runsWorker = config.ROLE !== 'api';

  const app = buildApp({
    config,
    store,
    limits,
    sealer,
    feed,
    api: runsApi,
    ...(overrides.statsMs === undefined ? {} : { statsMs: overrides.statsMs }),
    checkReady: async () => {
      await sql`select 1`.execute(db);
      await redis?.ping();
    },
  });

  let worker: Worker | undefined;
  let notifier: FeedNotifier | undefined;
  let sender: ReturnType<typeof createSender> | undefined;
  if (runsWorker) {
    notifier = new FeedNotifier(db);
    sender = overrides.send
      ? undefined
      : createSender({
          timeoutMs: config.REQUEST_TIMEOUT_MS,
          allowPrivateNetworks: config.ALLOW_PRIVATE_NETWORKS,
        });
    const publisher = notifier;
    worker = new Worker({
      store,
      limits,
      sealer,
      send: overrides.send ?? (sender as ReturnType<typeof createSender>).send,
      publish: (item) => {
        publisher.publish(item);
      },
      log: app.log,
      options: {
        concurrency: config.WORKER_CONCURRENCY,
        defaultMaxInFlight: config.DEFAULT_MAX_IN_FLIGHT,
        defaultRateLimit: config.DEFAULT_RATE_LIMIT,
        retry: {
          maxAttempts: config.MAX_ATTEMPTS,
          baseMs: config.RETRY_BASE_MS,
          maxMs: config.RETRY_MAX_MS,
        },
        leaseMs: config.REQUEST_TIMEOUT_MS + 30_000,
        maxAgeMs: config.MAX_DELIVERY_AGE_MS,
        pollMs: config.POLL_INTERVAL_MS,
        ...(overrides.sweepMs === undefined ? {} : { sweepMs: overrides.sweepMs }),
      },
    });
    const started = worker;
    listener.on(DUE_CHANNEL, () => {
      started.kick();
    });
  }
  if (runsApi) {
    listener.on(FEED_CHANNEL, (payload) => {
      for (const item of parseFeedPayload(payload)) feed.publish(item);
    });
  }
  await listener.start();
  worker?.start();
  if (redis === undefined && runsWorker) {
    app.log.warn('REDIS_URL is not set: rate limits and circuits are kept in this process only');
  }

  return {
    app,
    db,
    store,
    limits,
    worker,
    async close(graceMs) {
      await worker?.stop(graceMs);
      await app.close();
      await notifier?.close().catch(() => undefined);
      await listener.close();
      sender?.close();
      await limits.close();
      await db.destroy();
    },
  };
}
