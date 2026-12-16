import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Signing to the Standard Webhooks spec (https://www.standardwebhooks.com): the signed content is
 * `${webhook-id}.${webhook-timestamp}.${body}`, signed with HMAC-SHA256, sent base64-encoded as
 * `v1,<signature>`. Several signatures, separated by spaces, can share the header while a secret rotates.
 */

const PREFIX = 'whsec_';

/** A new secret in the spec's format: `whsec_` and 32 random bytes, base64-encoded. */
export function generateSecret(): string {
  return PREFIX + randomBytes(32).toString('base64');
}

/** The key bytes in a `whsec_` secret. */
export function secretKey(secret: string): Buffer {
  if (!secret.startsWith(PREFIX)) throw new Error('A signing secret starts with whsec_.');
  const key = Buffer.from(secret.slice(PREFIX.length), 'base64');
  if (key.length < 24) throw new Error('A signing secret holds at least 24 bytes.');
  return key;
}

export function sign(secret: string, id: string, timestamp: number, body: string): string {
  const mac = createHmac('sha256', secretKey(secret)).update(`${id}.${timestamp}.${body}`);
  return `v1,${mac.digest('base64')}`;
}

export interface SignedHeaders {
  'webhook-id': string;
  'webhook-timestamp': string;
  'webhook-signature': string;
}

/** The three headers for one attempt, signed with every active secret. */
export function signedHeaders(
  secrets: readonly string[],
  id: string,
  body: string,
  now: Date = new Date(),
): SignedHeaders {
  if (secrets.length === 0) throw new Error('An endpoint needs at least one active secret.');
  const timestamp = Math.floor(now.getTime() / 1000);
  return {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': secrets.map((secret) => sign(secret, id, timestamp, body)).join(' '),
  };
}

export class VerificationError extends Error {
  override name = 'VerificationError';
}

/**
 * What a receiver runs: checks the timestamp is within `toleranceSeconds` of now (against replays) and that
 * one of the signatures matches, comparing in constant time. `body` must be the raw request body, not
 * re-serialised JSON. docs/verifying.md has a standalone copy for receivers.
 */
export function verify(
  secret: string,
  headers: Partial<Record<string, string | string[] | undefined>>,
  body: string,
  { now = new Date(), toleranceSeconds = 300 } = {},
): void {
  const header = (name: string) => {
    const value = headers[name];
    if (typeof value !== 'string' || value === '') throw new VerificationError(`Missing ${name}.`);
    return value;
  };
  const id = header('webhook-id');
  const timestamp = Number(header('webhook-timestamp'));
  const signatures = header('webhook-signature');

  if (!Number.isInteger(timestamp)) throw new VerificationError('Bad webhook-timestamp.');
  if (Math.abs(now.getTime() / 1000 - timestamp) > toleranceSeconds) {
    throw new VerificationError('Timestamp outside the tolerance.');
  }

  const expected = Buffer.from(sign(secret, id, timestamp, body).slice(3), 'base64');
  for (const candidate of signatures.split(' ')) {
    const [version, value] = candidate.split(',', 2);
    if (version !== 'v1' || value === undefined) continue;
    const given = Buffer.from(value, 'base64');
    if (given.length === expected.length && timingSafeEqual(given, expected)) return;
  }
  throw new VerificationError('No matching signature.');
}
