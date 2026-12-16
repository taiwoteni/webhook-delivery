import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Config } from '../../config.ts';
import type { Limits } from '../../core/limits.ts';
import type { Sealer } from '../../core/sealing.ts';
import { generateSecret } from '../../core/signing.ts';
import { checkUrl, TargetError } from '../../core/targets.ts';
import type { Store } from '../../db/store.ts';
import { problem } from '../problem.ts';
import { knownId, parse } from '../validation.ts';

export interface RouteDeps {
  config: Config;
  store: Store;
  limits: Limits;
  sealer: Sealer;
}

/** An exact event type, a prefix ending in `.*`, or `*`. */
const eventType = z
  .string()
  .regex(
    /^(\*|[A-Za-z0-9_:-]+(\.[A-Za-z0-9_:-]+)*(\.\*)?)$/,
    'An event type, a prefix like order.*, or *',
  );

const fields = {
  url: z.string().max(2000),
  description: z.string().max(500),
  event_types: z.array(eventType).max(100),
  rate_limit: z.int().min(1).max(10_000).nullable(),
  max_in_flight: z.int().min(1).max(1000).nullable(),
};

const createSchema = z.strictObject({
  url: fields.url,
  description: fields.description.default(''),
  event_types: fields.event_types.default([]),
  rate_limit: fields.rate_limit.default(null),
  max_in_flight: fields.max_in_flight.default(null),
});

const patchSchema = z.strictObject({ ...fields, disabled: z.boolean() }).partial();

const replaySchema = z.strictObject({
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }).optional(),
  statuses: z
    .array(z.enum(['dead', 'succeeded']))
    .min(1)
    .default(['dead']),
  limit: z.int().min(1).max(10_000).default(1000),
});

const hint = (secret: string) => `…${secret.slice(-4)}`;

export const endpointRoutes: FastifyPluginAsync<RouteDeps> = (
  app,
  { config, store, limits, sealer },
) => {
  const withBreaker = async <T extends { id: string }>(endpoints: T[]) => {
    const states = await limits.snapshot(endpoints.map((e) => e.id));
    return endpoints.map((e) => ({ ...e, breaker: states.get(e.id) }));
  };

  const checkTarget = (url: string) => {
    try {
      checkUrl(url, config.ALLOW_PRIVATE_NETWORKS);
      return undefined;
    } catch (error) {
      if (error instanceof TargetError) return error.message;
      throw error;
    }
  };

  app.post('/', async (request, reply) => {
    const input = parse(createSchema, request.body, reply);
    if (input === undefined) return reply;
    const bad = checkTarget(input.url);
    if (bad !== undefined) return problem(reply, 400, 'Invalid URL', bad);

    const secret = generateSecret();
    const endpoint = await store.createEndpoint(input, {
      sealed: sealer.seal(secret),
      hint: hint(secret),
    });
    // The only time the secret is shown. Rotate to get a new one.
    return reply
      .status(201)
      .header('location', `/api/endpoints/${endpoint.id}`)
      .send({ ...endpoint, secret });
  });

  app.get('/', async () => withBreaker(await store.listEndpoints()));

  app.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
    const { id } = request.params;
    if (!knownId(id, 'Endpoint', reply)) return reply;
    const endpoint = await store.getEndpoint(id);
    if (endpoint === undefined)
      return problem(reply, 404, 'Not found', `Endpoint ${id} does not exist.`);
    const [view] = await withBreaker([endpoint]);
    return { ...view, secrets: await store.secretInfo(id) };
  });

  app.patch<{ Params: { id: string } }>('/:id', async (request, reply) => {
    const { id } = request.params;
    if (!knownId(id, 'Endpoint', reply)) return reply;
    const patch = parse(patchSchema, request.body, reply);
    if (patch === undefined) return reply;
    if (patch.url !== undefined) {
      const bad = checkTarget(patch.url);
      if (bad !== undefined) return problem(reply, 400, 'Invalid URL', bad);
    }
    const endpoint = await store.updateEndpoint(id, patch);
    return endpoint ?? problem(reply, 404, 'Not found', `Endpoint ${id} does not exist.`);
  });

  app.post<{ Params: { id: string } }>('/:id/secret/rotate', async (request, reply) => {
    const { id } = request.params;
    if (!knownId(id, 'Endpoint', reply)) return reply;
    if ((await store.getEndpoint(id)) === undefined) {
      return problem(reply, 404, 'Not found', `Endpoint ${id} does not exist.`);
    }
    const secret = generateSecret();
    await store.rotateSecret(
      id,
      { sealed: sealer.seal(secret), hint: hint(secret) },
      config.SECRET_ROTATION_OVERLAP_MS,
    );
    return { secret, secrets: await store.secretInfo(id) };
  });

  app.post<{ Params: { id: string } }>('/:id/replay', async (request, reply) => {
    const { id } = request.params;
    if (!knownId(id, 'Endpoint', reply)) return reply;
    const input = parse(replaySchema, request.body ?? {}, reply);
    if (input === undefined) return reply;
    if ((await store.getEndpoint(id)) === undefined) {
      return problem(reply, 404, 'Not found', `Endpoint ${id} does not exist.`);
    }
    const replayed = await store.replayRange(id, {
      from: new Date(input.from),
      to: input.to === undefined ? new Date() : new Date(input.to),
      statuses: input.statuses,
      limit: input.limit,
    });
    return reply.status(202).send({ replayed });
  });

  return Promise.resolve();
};
