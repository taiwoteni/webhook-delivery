# 0006. Isolating endpoints: in-flight caps, rate limits and circuit breakers

- Status: accepted
- Date: 2026-12-15

## Context

A worker has a fixed number of request slots. A receiver that hangs until the timeout holds a slot for 10 seconds per request. If it can take as many slots as it has deliveries, it takes all of them, and every healthy receiver waits behind it. A receiver that fails fast does less harm per request, but it still burns attempts and load on something that is down.

## Options considered

1. **A fair scheduler per endpoint.** Workers serve endpoints with work due in turn (round robin). Each endpoint has a cap on requests in flight across all workers, a token-bucket rate limit, and a circuit breaker.
2. **A shared pool and a circuit breaker.** Simpler. But a slow receiver that doesn't fail, or fails only by timing out, can fill the pool before the breaker trips.
3. **A worker per endpoint.** Perfect isolation and easy ordering. But it doesn't scale to thousands of endpoints.

## Decision

Option 1. Before claiming for an endpoint, a worker asks three questions, cheapest first:

1. **Is the circuit closed?** After 5 consecutive failures it opens for 10 s, and doubles after each failed probe, up to 5 minutes. When the wait is over, exactly one worker may send one probe (a lease in Redis). A success closes the circuit. Results of requests already in flight don't extend the wait. While the circuit is open, nothing is sent and no attempts are spent.
2. **Are there tokens?** 50 a second by default, with a burst of one second's worth. Unused tokens are given back.
3. **How many are in flight?** At most 8 by default, counted in Postgres under the endpoint lock (ADR 0002), so the cap holds across workers.

The breaker and the bucket are Lua scripts in Redis, using Redis time, so every worker sees one state and worker clocks don't matter. Without Redis, the same rules run in memory for a single process. `test/limits.contract.test.ts` runs the same cases against both.

## Consequences

- The bad endpoint holds at most its cap of slots, and once its circuit opens, one probe. The benchmark (docs/bench.md) measures this. With one receiver that never answers, latency to the nine healthy ones stayed where it was with all ten healthy. With isolation off, the hanging receiver held every slot.
- Isolation holds while (slow endpoints × cap) stays below the worker's slots. With 64 slots and a cap of 8, eight hanging endpoints that haven't tripped yet would fill a worker. The breaker usually trips first; more workers or a smaller cap raise the margin.
- An endpoint that is slow but succeeds (say, 8 s per request) never trips the breaker. It is held to its cap, so it falls behind on its own; that backlog is visible on the dashboard.
