import type { FastifyPluginAsync } from 'fastify';
import type { Limits } from '../../core/limits.ts';
import type { Feed } from '../../delivery/feed.ts';
import type { Store } from '../../db/store.ts';

/**
 * Server-sent events for the dashboard: every attempt and circuit change as it happens (from the feed), and
 * every two seconds a snapshot of each endpoint's queue, recent results and circuit. One snapshot query serves
 * every connected browser, and none runs while nobody is watching.
 */
export const streamRoutes: FastifyPluginAsync<{
  store: Store;
  limits: Limits;
  feed: Feed;
  statsMs?: number;
}> = (app, { store, limits, feed, statsMs = 2000 }) => {
  const clients = new Set<(event: string, data: unknown) => void>();
  let timer: NodeJS.Timeout | undefined;

  const broadcastStats = async () => {
    try {
      const endpoints = await store.endpointStats();
      const breakers = await limits.snapshot(endpoints.map((e) => e.id));
      const snapshot = {
        at: new Date().toISOString(),
        endpoints: endpoints.map((e) => ({ ...e, breaker: breakers.get(e.id) })),
      };
      for (const send of clients) send('stats', snapshot);
    } catch (error) {
      app.log.warn({ err: error }, 'stats snapshot failed');
    }
  };

  app.get('/', (request, reply) => {
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    response.write('retry: 2000\n\n');

    const send = (event: string, data: unknown) => {
      response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    clients.add(send);
    const unsubscribe = feed.subscribe((item) => {
      send(item.kind, item);
    });
    const heartbeat = setInterval(() => response.write(': ping\n\n'), 15_000);

    if (timer === undefined) timer = setInterval(() => void broadcastStats(), statsMs);
    void broadcastStats();

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      clients.delete(send);
      if (clients.size === 0) {
        clearInterval(timer);
        timer = undefined;
      }
    });
  });

  app.addHook('onClose', () => {
    clearInterval(timer);
    return Promise.resolve();
  });

  return Promise.resolve();
};
