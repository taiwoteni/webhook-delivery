# 0004. At-least-once delivery, ordered per key

- Status: accepted
- Date: 2026-12-15

## Context

A webhook crosses a network the service doesn't control. A receiver can process a request and then fail to answer, or a worker can die after sending and before recording the result. Some events must reach a receiver in order (an order's `created` before its `paid`), but ordering everything would let one stuck delivery block a whole endpoint.

## Options considered

For the guarantee:

1. **At most once.** Never retry. No duplicates, but lost events.
2. **At least once.** Retry until a 2xx or the dead-letter queue. Receivers may see a delivery twice, and drop the repeat by `webhook-id`.
3. **Exactly once.** Not possible across a network to a receiver the service doesn't control. Every claim of it is option 2 plus deduplication somewhere.

For ordering:

1. **No ordering, with sequence numbers.** Most throughput; the receiver reorders.
2. **Strict FIFO per endpoint.** Simple, but one failing delivery blocks everything behind it.
3. **Ordered per key.** An event may carry an `ordering_key`. Deliveries with the same key go to an endpoint strictly in order; the rest run in parallel.

## Decision

At least once, ordered per key.

- `webhook-id` is the event id and stays the same across retries and replays, so receivers can drop repeats.
- A delivery whose worker died counts the lost attempt, because the request may have arrived.
- Each delivery carries a per-endpoint sequence number inside the signed body. Numbers are assigned at ingest under a lock on the endpoint's counter, so they follow commit order, have no gaps, and can't be altered in transit.
- A delivery with a key is claimed only when no earlier delivery with the same key and endpoint is pending or in flight. A key waits behind its own retries, but nothing else does.

## Consequences

- Receivers must be idempotent on `webhook-id`. The README and docs/verifying.md say so.
- When a keyed delivery is dead-lettered, the key is released and later events with that key go out. The alternative was to block the key until someone acts, which could hold a key forever. A receiver that cares sees the gap in the sequence numbers, and the dead letter is on the dashboard.
- A replay is a new delivery at the back of the key's line. Replaying an old event can therefore arrive after newer ones; its body still carries the original event timestamp.
- Order across different keys, or across endpoints, is not promised.
