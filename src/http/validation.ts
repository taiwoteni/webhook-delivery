import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { problem } from './problem.ts';

export const uuid = z.uuid();

/** Parses `value` with `schema`, or sends a 400 problem and returns undefined. */
export function parse<T extends z.ZodType>(
  schema: T,
  value: unknown,
  reply: FastifyReply,
): z.infer<T> | undefined {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  void problem(reply, 400, 'Invalid request', z.prettifyError(parsed.error), {
    issues: parsed.error.issues.map(({ path, message }) => ({ path, message })),
  });
  return undefined;
}

/** True when `id` is a UUID; otherwise sends a 404, since no such resource can exist. */
export function knownId(id: string, what: string, reply: FastifyReply): boolean {
  if (uuid.safeParse(id).success) return true;
  void problem(reply, 404, 'Not found', `${what} ${id} does not exist.`);
  return false;
}
