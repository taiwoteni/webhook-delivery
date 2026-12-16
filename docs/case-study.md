# Case study

**Problem.** A service that sends webhooks usually sends them from one shared queue, so one customer's receiver that hangs can hold up delivery to everyone else. Retries make it worse, because they compete with first attempts for the same workers.

**Approach.** Postgres holds the queue and the delivery log in the same rows, and an event and its deliveries are written in one statement. The worker goes round the endpoints with work due and claims for each only what its own limits allow: at most 8 requests in flight, a token bucket, and a circuit breaker in Redis. A hanging receiver fills its own 8 slots and trips its own circuit. Requests are signed with the Standard Webhooks scheme.

**Hardest trade-off.** At-least-once delivery instead of trying for exactly once. A worker that dies mid-request can't know whether the receiver got it, so the lease runs out and it's sent again, and receivers drop repeats by `webhook-id`. Ordering is kept only per key ([ADR 0004](decisions/0004-at-least-once-and-ordering.md)).

**Result.** With one receiver that never answers and nine healthy ones, at 400 deliveries a second, p99 to the healthy nine stayed at 70 ms, and all arrived. Without isolation, it reached 44.9 s and 72% didn't arrive in time ([docs/bench.md](bench.md)). The benchmark also caught two lock bugs that cut ingest to under 5 events a second.

**What I'd change.** Benchmark several workers, not one.
