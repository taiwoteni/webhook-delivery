# 0002. The queue lives in Postgres; Redis holds only limits

- Status: accepted
- Date: 2026-12-15

## Context

Every event has to be stored and fanned out to its endpoints without being lost, and each delivery has to be retried for hours. The service also needs a delivery log, and per-endpoint rate limits and circuit breakers that several workers share. The plan names Postgres and Redis.

## Options considered

1. **Postgres is the queue, Redis holds limits.** Deliveries are rows. Workers claim due rows under a lock on the endpoint row, taken with `SKIP LOCKED`. The event and its deliveries are written in one statement. Redis holds only the token buckets and circuit breakers. Cost: Postgres does the queue's work, so throughput is bounded by one database.
2. **Redis Streams carry the work, Postgres keeps the record.** Faster at high volume. But each event is written to two stores, which needs an outbox to avoid losing or duplicating events between them. Retry times need a sorted set as well.
3. **BullMQ on Redis.** An established job library handles delays and retries. Cost: less of the reliability work is visible in this repo, and the queue state lives apart from the delivery log.

## Decision

Option 1. The queue and the log are the same rows, so a delivery's status, attempts and next retry are always consistent, and an accepted event is never lost between two stores. Redis holds only state that can be rebuilt: losing it closes every circuit and refills every bucket, which is safe.

How the claim works (`Store.claim`):

- A worker locks the endpoint row `FOR NO KEY UPDATE SKIP LOCKED`, counts that endpoint's deliveries in flight, and claims up to its cap. The lock is weaker than `FOR UPDATE` on purpose: inserting a delivery or an attempt takes `FOR KEY SHARE` on the endpoint row for its foreign key, and `FOR UPDATE` conflicts with that. The first benchmark runs used `FOR UPDATE`, and ingest queued behind claims.
- Only one worker claims for an endpoint at a time, so the cap holds across workers.
- A worker that finds the endpoint locked skips to the next one rather than waiting.
- Sequence numbers come from a separate counter row, so ingest never blocks a claim.
- Ingest is one statement (insert the event, lock the counters, insert the deliveries, NOTIFY), so it holds the counter locks only while Postgres runs it. As a transaction of four statements it held them across round trips to Node. In the benchmark, with the event loop busy, ingests queued behind each other and fell to under 5 a second.
- Claimed rows get a lease. If a worker dies, the lease expires and the sweep puts its deliveries back in the queue.

Workers are woken by `LISTEN/NOTIFY` when work arrives, and poll every 500 ms for retries that come due.

## Consequences

- One Postgres primary is the ceiling for throughput, and every attempt is a write. The benchmark ran 400 deliveries a second on a laptop, well below that ceiling. Partitioning `deliveries` and `attempts` by time is future work.
- Tables grow without bound until there is a retention job, which is listed in Future work.
- Revisit if sustained volume reaches thousands of deliveries a second per database. Then option 2, with an outbox, earns its cost.
