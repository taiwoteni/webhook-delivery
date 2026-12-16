# Progress

One entry per week, newest first. On Monday, write three outcomes. On Friday, mark each one done or not done, with a line on why.

## Week of 2026-12-14

- [x] Endpoints with sealed secrets, ingest with fan-out and idempotency, Standard Webhooks signing, retries with jitter, a dead-letter queue and replay. Done, with the spec's test vector passing and a verification guide.
- [x] Per-endpoint isolation (in-flight cap, token bucket, circuit breaker in Redis) and a live dashboard over SSE. Done; the same limit tests run against the memory and Redis versions.
- [x] The number: with one receiver hanging and nine healthy, p99 to the healthy nine within 100 ms. Done: 70 ms with isolation, against 44.9 s without, at 400 deliveries a second.

Notes: Built ahead of the plan's 17 Feb to 2 Mar slot. The first full benchmark runs looked like the laptop had slept, and they hadn't: the producer fell behind because ingest was stuck behind locks. A guard now refuses to write results when the producer can't keep to its rate, and that guard is what surfaced two bugs. The claim's `FOR UPDATE` lock conflicted with foreign key checks, and ingest held its counter locks across round trips to Node. Both are fixed, and the published numbers come from after the fixes.
