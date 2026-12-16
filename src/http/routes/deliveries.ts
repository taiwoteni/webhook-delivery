import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Store } from '../../db/store.ts';
import { problem } from '../problem.ts';
import { knownId, parse } from '../validation.ts';

const listSchema = z.strictObject({
  endpoint_id: z.uuid().optional(),
  event_id: z.uuid().optional(),
  /** `dead` lists the dead-letter queue. */
  status: z.enum(['pending', 'in_flight', 'succeeded', 'dead']).optional(),
  /** For the next page: the `created_at` of the last delivery on this one. */
  before: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const deliveryRoutes: FastifyPluginAsync<{ store: Store }> = (app, { store }) => {
  app.get('/', async (request, reply) => {
    const query = parse(listSchema, request.query, reply);
    if (query === undefined) return reply;
    return store.listDeliveries({
      ...query,
      before: query.before === undefined ? undefined : new Date(query.before),
    });
  });

  app.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
    const { id } = request.params;
    if (!knownId(id, 'Delivery', reply)) return reply;
    const delivery = await store.getDelivery(id);
    return delivery ?? problem(reply, 404, 'Not found', `Delivery ${id} does not exist.`);
  });

  /** Sends a finished delivery (succeeded or dead) again, as a new delivery of the same event. */
  app.post<{ Params: { id: string } }>('/:id/replay', async (request, reply) => {
    const { id } = request.params;
    if (!knownId(id, 'Delivery', reply)) return reply;
    const replayed = await store.replayDelivery(id);
    if (replayed === 'not_found')
      return problem(reply, 404, 'Not found', `Delivery ${id} does not exist.`);
    if (replayed === 'unfinished') {
      return problem(
        reply,
        409,
        'Still in progress',
        `Delivery ${id} hasn't finished; it can't be replayed yet.`,
      );
    }
    return reply.status(201).header('location', `/api/deliveries/${replayed.id}`).send(replayed);
  });

  return Promise.resolve();
};
