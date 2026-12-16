# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-15

### Added

- Endpoint registration with a URL, event type filters (`order.*` prefixes), and per-endpoint rate limit and in-flight cap. Each endpoint gets a `whsec_` signing secret, shown once and stored sealed with AES-256-GCM. Rotation keeps the old secret valid for 24 hours, and both are sent while they overlap.
- Event ingest with an optional `Idempotency-Key`: the event and one delivery per subscribed endpoint are written in one transaction, each delivery with a gap-free sequence number per endpoint.
- Deliveries signed with the Standard Webhooks scheme (`webhook-id`, `webhook-timestamp`, `webhook-signature`), checked against the spec's test vector, and a verification guide with a Node snippet.
- A queue in Postgres, claimed with `SKIP LOCKED` and leases, so a crashed worker's deliveries are sent again. Deliveries with the same ordering key reach an endpoint one at a time, in order.
- Retries with exponential backoff and equal jitter (5 s base, 6 h cap, 12 attempts), honouring `Retry-After`, then a dead-letter queue. Deliveries still pending after 72 hours are dead-lettered too.
- Replay of one delivery, or of an endpoint's deliveries in a time range, as new deliveries linked to the originals.
- Per-endpoint isolation: a token bucket, an in-flight cap and a circuit breaker, with their state in Redis (Lua scripts) or in memory.
- A delivery log with every attempt's status, error, duration and the first 1 KiB of the answer, filterable over the API.
- A dashboard on one HTML page, fed over server-sent events: rates, circuits per endpoint, the dead-letter queue with replay buttons, and live attempts.
- A guard against server-side request forgery: private, loopback and link-local addresses are refused at registration and when connecting.
- A Compose demo with four receivers (healthy, flaky, slow and down) and a producer, a smoke test, and an isolation benchmark with a chart.
