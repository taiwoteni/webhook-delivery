# 0005. Standard Webhooks signatures, with secrets sealed at rest

- Status: accepted
- Date: 2026-12-15

## Context

A receiver must be able to tell that a request came from this service, was not changed, and is not an old request sent again. Secrets have to rotate without a window where valid requests fail. And whoever reads the database should not be able to sign webhooks.

## Options considered

1. **The Standard Webhooks spec.** Three headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`). The signature is HMAC-SHA256 over `id.timestamp.body`, sent as `v1,<base64>`, and the header can carry several signatures, separated by spaces. Receivers can use existing libraries in most languages.
2. **A home-made header** in the style of `X-Signature: t=…,v1=…`. Familiar, but receivers need this service's own snippet, and rotation has to be designed from scratch.

## Decision

The Standard Webhooks spec. `test/core/signing.test.ts` checks the implementation against the worked example in the spec, so any spec library verifies these signatures. Details:

- Secrets are `whsec_` plus 32 random bytes, shown once when an endpoint is created or rotated.
- **Rotation** adds a new secret and keeps the old one valid for 24 hours (`SECRET_ROTATION_OVERLAP_MS`). During the overlap every request carries a signature from each, so receivers can switch whenever they like.
- **At rest**, secrets are sealed with AES-256-GCM, under a key derived from `SECRET_KEY` with HKDF. The database holds only ciphertext and a four-character hint.
- `webhook-timestamp` is the time of the attempt, so receivers can reject anything older than five minutes. The event's own time is in the body.
- The per-endpoint sequence number and the ordering key are in the body, so they are signed too (ADR 0004).

docs/verifying.md has a standalone verification snippet for receivers.

## Consequences

- HMAC needs the secret itself, so the service must be able to read it: sealing protects a stolen database, not a stolen database plus `SECRET_KEY`. Asymmetric signatures (the spec's `v1a`, Ed25519) would remove that, but most receivers expect HMAC. Listed in Future work.
- Changing `SECRET_KEY` makes stored secrets unreadable, and deliveries then fail with "no usable signing secret". Re-sealing under a new key is future work.
