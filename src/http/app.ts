import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import type { Limits } from '../core/limits.ts';
import type { Sealer } from '../core/sealing.ts';
import type { Store } from '../db/store.ts';
import type { Feed } from '../delivery/feed.ts';
import { isAuthorized } from './auth.ts';
import { problem } from './problem.ts';
import { deliveryRoutes } from './routes/deliveries.ts';
import { endpointRoutes } from './routes/endpoints.ts';
import { eventRoutes } from './routes/events.ts';
import { streamRoutes } from './routes/stream.ts';

export interface AppDependencies {
  config: Config;
  store: Store;
  limits: Limits;
  sealer: Sealer;
  feed: Feed;
  /** Throws when a dependency (Postgres, Redis) can't serve traffic. */
  checkReady?: () => Promise<void>;
  /** false for a worker-only process: health checks only. */
  api?: boolean;
  statsMs?: number;
}

const DASHBOARD = new URL('../../public/dashboard.html', import.meta.url);

/** Builds the HTTP app without listening, so tests can call it with `app.inject()`. */
export function buildApp(deps: AppDependencies): FastifyInstance {
  const { config, checkReady } = deps;
  const app = Fastify({
    logger: config.NODE_ENV === 'test' ? false : { level: config.LOG_LEVEL },
    bodyLimit: 256 * 1024,
    // The dashboard's event streams never end by themselves; close them on shutdown.
    forceCloseConnections: true,
  });

  app.setErrorHandler((error: { statusCode?: number; message: string }, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) request.log.error(error);
    return problem(
      reply,
      status,
      status >= 500 ? 'Internal error' : 'Bad request',
      status >= 500 ? undefined : error.message,
    );
  });
  app.setNotFoundHandler((request, reply) =>
    problem(reply, 404, 'Not found', `No route for ${request.method} ${request.url}.`),
  );

  app.get('/health/live', () => ({ status: 'ok' }));
  app.get('/health/ready', async (request, reply) => {
    try {
      await checkReady?.();
      return { status: 'ok' };
    } catch (error) {
      request.log.warn({ err: error }, 'not ready');
      return problem(reply, 503, 'Not ready');
    }
  });
  if (deps.api === false) return app;

  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/health/')) return;
    if (isAuthorized(request.headers.authorization, config.API_TOKEN)) return;
    await problem(
      reply.header('www-authenticate', 'Basic realm="webhook-delivery"'),
      401,
      'Unauthorized',
    );
  });

  const html = readFileSync(DASHBOARD, 'utf8');
  app.get('/', (_request, reply) => reply.redirect('/dashboard'));
  app.get('/dashboard', (_request, reply) => reply.type('text/html; charset=utf-8').send(html));

  void app.register(endpointRoutes, { prefix: '/api/endpoints', ...deps });
  void app.register(eventRoutes, { prefix: '/api/events', store: deps.store });
  void app.register(deliveryRoutes, { prefix: '/api/deliveries', store: deps.store });
  void app.register(streamRoutes, {
    prefix: '/api/stream',
    store: deps.store,
    limits: deps.limits,
    feed: deps.feed,
    ...(deps.statsMs === undefined ? {} : { statsMs: deps.statsMs }),
  });
  return app;
}
