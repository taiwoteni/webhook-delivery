import { createHash } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Store } from '../../db/store.ts';
import { problem } from '../problem.ts';
import { knownId, parse } from '../validation.ts';

const eventSchema = z.strictObject({
  type: z
    .string()
    .regex(/^[A-Za-z0-9_:-]+(\.[A-Za-z0-9_:-]+)*$/, 'Letters, digits, _ : - and dots'),
  data: z.json(),
  /** Deliveries with the same key go to each endpoint in order. */
  ordering_key: z.string().min(1).max(200).optional(),
});

export const eventRoutes: FastifyPluginAsync<{ store: Store }> = (app, { store }) => {
  /**
   * Accepts an event and fans it out. With an `Idempotency-Key` header, sending the same request again returns
   * the first result (200) instead of creating a second event; the same key with a different body is a 422.
   */
  app.post('/', async (request, reply) => {
    const input = parse(eventSchema, request.body, reply);
    if (input === undefined) return reply;
    const key = request.headers['idempotency-key'];
    if (Array.isArray(key) || (key !== undefined && (key.length === 0 || key.length > 200))) {
      return problem(
        reply,
        400,
        'Invalid request',
        'Idempotency-Key must be one value of 1 to 200 characters.',
      );
    }

    const result = await store.ingest({
      type: input.type,
      payload: input.data,
      ordering_key: input.ordering_key ?? null,
      idempotency_key: key ?? null,
      request_hash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    });
    if ('conflict' in result) {
      return problem(
        reply,
        422,
        'Idempotency key reused',
        'This key was sent before with a different body.',
      );
    }
    const { event, deliveries, duplicate } = result;
    return reply
      .status(duplicate ? 200 : 202)
      .header('location', `/api/events/${event.id}`)
      .send({
        id: event.id,
        type: event.type,
        created_at: event.created_at,
        deliveries,
        duplicate,
      });
  });

  app.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
    const { id } = request.params;
    if (!knownId(id, 'Event', reply)) return reply;
    const event = await store.getEvent(id);
    if (event === undefined) return problem(reply, 404, 'Not found', `Event ${id} does not exist.`);
    return { ...event, deliveries: await store.listDeliveries({ event_id: id, limit: 1000 }) };
  });

  return Promise.resolve();
};
