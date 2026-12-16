# Failure modes and limits

What breaks, under which conditions, and how you would know.

| Failure | Trigger | Effect | How it shows up | Mitigation |
| --- | --- | --- | --- | --- |
| Receiver down or answering errors | 5xx, 4xx, 3xx, refused connection | Retried with backoff; after 12 attempts (about 1.5 to 3 h) the delivery is dead | Failed/min and the dead-letter queue on the dashboard; `last_error` on the delivery | Retry-After honoured; replay one delivery or a time range when it's back |
| Receiver hangs | No answer within `REQUEST_TIMEOUT_MS` (10 s) | Each request holds a slot for 10 s; the endpoint is held to 8 in flight, then its circuit opens | Circuit "Open" on the dashboard; p95 near 10 s | In-flight cap and breaker (ADR 0006); measured in docs/bench.md |
| Circuit never closes | Receiver stays down | Its deliveries wait without spending attempts; after 72 h they are dead-lettered | Pending grows for that endpoint; circuit stays open, probing up to every 5 min | `MAX_DELIVERY_AGE_MS`; disable the endpoint with PATCH |
| Worker dies mid-request | Crash, OOM, `kill -9` | The request may or may not have reached the receiver | Lease expires (timeout + 30 s); the sweep logs "swept deliveries" | Sent again (at least once, ADR 0004); the lost attempt counts |
| Worker stopped with requests open | SIGTERM while a receiver hangs | After 15 s it stops waiting; those results aren't recorded | Log: "stopped with requests in flight" | Same lease recovery as a crash |
| Postgres down | Container stopped, failover | Ingest returns 500; workers can't claim or record | `/health/ready` 503; errors in the log | Nothing is half-written: ingest and fan-out are one statement; claims and results are single statements |
| Redis down | Container stopped | Claims fail (the limits can't be read), so delivery pauses; ingest still works | `/health/ready` 503 | Deliveries wait in Postgres and resume when Redis is back. Losing Redis data only closes circuits and refills buckets |
| NOTIFY connection drops | Network blip | Workers stop being woken instantly | New work starts within `POLL_INTERVAL_MS` (500 ms) instead of at once | The listener reconnects every second; polling covers the gap |
| Duplicate ingest | Producer retries a timed-out POST | Two events, two deliveries each | Two event ids | Send an `Idempotency-Key`: a repeat returns the first event; a different body with the same key is a 422 |
| `SECRET_KEY` changed | Config mistake | Stored secrets can't be opened; deliveries fail with "no usable signing secret" | Error log "cannot open signing secret" | Restore the old key; rotate secrets after the change |
| Endpoint URL points inward | `http://169.254.169.254`, `localhost`, a name resolving to 10.x | Refused at registration and at connect time | 400 "points at a private or loopback address"; attempt error "blocked: …" | `ALLOW_PRIVATE_NETWORKS` stays off in production |
| Dashboard feed overloaded | Hundreds of attempts a second | Some attempts aren't shown live | "Busy: N attempts not shown here" | The feed is for watching; the delivery log has every attempt |

## Known limits

- Measured on one laptop at 40 events a second fanned out to 10 endpoints (400 deliveries a second) with one worker process; see docs/bench.md. Not measured beyond that.
- Ingest locks the sequence counters of every endpoint an event goes to, so ingests to the same endpoints run one at a time. That keeps sequence numbers gap-free and in commit order. Ingest is one statement, so each holds the locks only while Postgres runs it, but it still caps ingest per endpoint at one statement at a time. That ceiling wasn't measured past 40 events a second.
- Isolation holds while (endpoints hanging but not yet tripped × the in-flight cap) is below a worker's slots: with 64 slots and a cap of 8, eight such endpoints at once would fill a worker.
- `events`, `deliveries` and `attempts` grow forever: there is no retention job yet.
- Bodies are capped at 256 KiB per event; only the first 1 KiB of a receiver's answer is kept.

## Not handled

- **Exactly-once delivery.** Not possible to a receiver the service doesn't control; receivers drop repeats by `webhook-id` (ADR 0004).
- **Order across keys or endpoints.** Only deliveries with the same ordering key to the same endpoint are ordered. A dead-lettered keyed delivery releases its key.
- **Multi-region, a customer-facing portal, payload transformation.** Out of scope for this project (the plan's "Won't build" list).
- **Per-user access control.** One operator token covers the API and the dashboard.
