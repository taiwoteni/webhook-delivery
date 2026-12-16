# 0003. Retry schedule and the dead-letter queue

- Status: accepted
- Date: 2026-12-15

## Context

Receivers go down for seconds (a deploy), minutes (an incident) or for good (a deleted endpoint). Retrying too fast hammers a receiver that is recovering. Retrying in lockstep makes every delivery that failed together come back together. Retrying forever hides a dead endpoint and grows the queue.

## Options considered

1. **Fixed interval.** Simple, but either too fast for long outages or too slow for short ones.
2. **Exponential backoff with full jitter** (a random wait between 0 and the step). Spreads retries well, but some retries come straight back.
3. **Exponential backoff with "equal jitter"** (half the step fixed, half random). Spreads retries, and never retries sooner than half the step.

## Decision

Option 3, and every non-2xx answer is retried:

- The step starts at 5 s and doubles, capped at 6 hours.
- After 12 attempts (about 1.5 to 3 hours of waiting with the defaults) the delivery moves to the dead-letter queue: status `dead`, kept with its attempt history.
- A `Retry-After` header from the receiver can lengthen a wait, never shorten it, up to the cap.
- Redirects are not followed and count as failures, because following them would let an endpoint point the service elsewhere.
- Attempts are not spent while an endpoint's circuit is open (ADR 0006). Those deliveries wait in the queue instead. A delivery still pending after 72 hours is dead-lettered anyway, so a circuit that never closes can't hold work forever.
- The dead-letter queue is drained by replay: one delivery, or an endpoint's dead deliveries in a time range, sent again as new deliveries.

All of these are settings (`RETRY_BASE_MS`, `RETRY_MAX_MS`, `MAX_ATTEMPTS`, `MAX_DELIVERY_AGE_MS`).

## Consequences

- Some providers retry for days. Three hours means a receiver down overnight ends up in the dead-letter queue and needs a replay. That is a deliberate default: a dead letter is visible on the dashboard, while a delivery still retrying for days isn't.
- Retrying every non-2xx also retries a receiver's 400s, which may never succeed. Some providers stop on 4xx; this one doesn't, because receivers often answer 400 for bugs they later fix.
