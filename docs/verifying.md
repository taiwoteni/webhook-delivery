# Verifying webhooks (for receivers)

Every request is signed to the [Standard Webhooks](https://www.standardwebhooks.com) spec, so any of its libraries works. This page shows what they do, with a copy-paste version for Node that needs no package.

## What you receive

```http
POST /your/hook HTTP/1.1
content-type: application/json
webhook-id: 01a27aa2-2407-7d36-b981-965ca6e0764f
webhook-timestamp: 1797353792
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=

{"type":"order.paid","timestamp":"2026-12-15T16:56:32.255Z","data":{"order":"o_1"},"sequence":42,"ordering_key":"o_1"}
```

- `webhook-id` is the event's id. It stays the same across retries and replays. **Store it and ignore repeats**: delivery is at least once.
- `webhook-timestamp` is when this attempt was signed, in Unix seconds. Reject anything more than five minutes from your clock.
- `webhook-signature` holds one or more `v1,<signature>` values, separated by spaces. While a secret is being rotated, it holds one for each secret; accept the request if any of them matches.
- In the body, `sequence` counts up by one per delivery to your endpoint, and `ordering_key` is there if the event had one. Both are signed. A gap in `sequence` means a delivery is still being retried or is in the dead-letter queue.

## Checking it in Node

Use the **raw** body, exactly as received. Re-serialising parsed JSON changes the bytes and breaks the signature.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Throws unless the request is signed with `secret` (the whsec_… value) and is recent. */
export function verifyWebhook(secret, headers, rawBody, toleranceSeconds = 300) {
  const id = headers['webhook-id'];
  const timestamp = Number(headers['webhook-timestamp']);
  const signatures = headers['webhook-signature'];
  if (!id || !Number.isInteger(timestamp) || !signatures) throw new Error('missing webhook headers');
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) throw new Error('timestamp too old');

  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest();

  for (const candidate of signatures.split(' ')) {
    const [version, value] = candidate.split(',', 2);
    if (version !== 'v1' || !value) continue;
    const given = Buffer.from(value, 'base64');
    if (given.length === expected.length && timingSafeEqual(given, expected)) return;
  }
  throw new Error('no matching signature');
}
```

With Express, get the raw body with `express.raw({ type: 'application/json' })` and pass `req.body.toString('utf8')`. With Fastify, register a content-type parser that keeps the string. The service's own copy of this logic is `verify` in [src/core/signing.ts](../src/core/signing.ts), tested against the spec's worked example.

## Answering

- Answer **2xx** as soon as you have stored the event, and do the work afterwards. Anything else, including a redirect or no answer within 10 seconds, counts as a failure and is retried.
- If you are overloaded, answer **429** or **503** with a `Retry-After` header. The next retry waits at least that long.
- After 12 failed attempts (about 1.5 to 3 hours) a delivery goes to the dead-letter queue. The operator can replay it from the dashboard or the API.
