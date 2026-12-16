# webhook-delivery

[![CI](https://github.com/taiwoteni/webhook-delivery/actions/workflows/ci.yml/badge.svg)](https://github.com/taiwoteni/webhook-delivery/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A webhook delivery service: events fan out to subscribed endpoints as signed requests, with retries, a dead-letter queue, replay, and per-endpoint limits so one bad receiver can't slow the rest.

## The problem

When a service sends webhooks from one shared queue, a single receiver that hangs or fails holds up delivery to every other customer. The retries meant to help that receiver make it worse, because they compete with first attempts.

This project keeps the receivers apart:
- **Each endpoint gets its own slots.** At most 8 requests in flight per endpoint, a token bucket for its rate, and a circuit breaker that stops sending after 5 straight failures and probes with one request.
- **Postgres is the queue and the log.** An event and its deliveries are written in one statement, and every attempt is kept. Workers claim with `SKIP LOCKED` and a lease, so a crashed worker's deliveries go out again.
- **Every request is signed** with the [Standard Webhooks](https://www.standardwebhooks.com/) scheme, so receivers can use its libraries, or the [snippet in docs/verifying.md](docs/verifying.md).
- **Nothing is lost quietly.** Failed deliveries retry with backoff, then go to a dead-letter queue, from which one delivery or a time range can be replayed.

## Architecture

```mermaid
flowchart LR
    producer([Your service]) -->|POST /api/events| api[API]
    api -->|"event + one delivery per endpoint,<br/>one statement"| pg[(Postgres<br/>queue · log)]
    pg -. NOTIFY .-> worker[Worker<br/>round robin over endpoints]
    worker <-->|"circuit open?<br/>tokens left?"| redis[(Redis<br/>limits)]
    worker -->|"claim ≤ cap − in flight<br/>SKIP LOCKED, lease"| pg
    worker -->|signed POST| ok([Healthy receivers])
    worker -->|"≤ 8 in flight,<br/>then circuit opens"| bad([Failing receiver])
    worker -->|"result: done, retry at t, or dead"| pg
    pg -. live feed .-> dash[Dashboard<br/>SSE]
```

The worker never waits on one endpoint. Each pass takes the endpoints with work due, in turn, and claims for each only what its circuit, bucket and cap allow. A receiver that hangs fills its own 8 slots and trips its own circuit, and the other 56 slots keep serving everyone else ([ADR 0006](docs/decisions/0006-isolating-endpoints.md)).

Delivery is at least once. Receivers drop repeats by `webhook-id`, and deliveries with the same ordering key reach an endpoint one at a time, in order ([ADR 0004](docs/decisions/0004-at-least-once-and-ordering.md)). Sequence diagrams, the data model and a code map are in [docs/architecture.md](docs/architecture.md).

## Quick start

Needs Docker. Running the tests on your machine also needs Node 26 and pnpm 12.

```sh
git clone https://github.com/taiwoteni/webhook-delivery.git
cd webhook-delivery
cp .env.example .env
make up      # app, Postgres, Redis, and a demo with four receivers; waits until healthy
```

Open http://localhost:3000/dashboard and sign in with any user name and the `API_TOKEN` from `.env` as the password. The demo registers four receivers (healthy, flaky, slow and down) and sends 3 events a second. Within seconds the "down" endpoint's circuit opens while the other three keep flowing. After about two minutes its deliveries start reaching the dead-letter queue, where each has a Replay button. The Compose file shortens retries for the demo (4 attempts, 2 minutes before a pending delivery expires); the service's defaults are 12 attempts over about 3 hours, and 72 hours.

```sh
make seed    # a burst of 50 events
pnpm install
make test    # type check, then tests against a real Postgres and Redis (Testcontainers)
make smoke   # the whole stack in Compose, checked end to end
```

The API takes `Authorization: Bearer $API_TOKEN`:

```sh
curl -s localhost:3000/api/endpoints -H "authorization: Bearer $API_TOKEN" -H 'content-type: application/json' \
  -d '{"url":"https://example.com/hooks","event_types":["order.*"]}'   # returns the secret, once
curl -s localhost:3000/api/events -H "authorization: Bearer $API_TOKEN" -H 'content-type: application/json' \
  -H 'idempotency-key: paid-1042' -d '{"type":"order.paid","data":{"id":1042}}'
```

| Route | What it does |
| --- | --- |
| `POST /api/endpoints` | Register an endpoint: URL, event types, optional rate limit and in-flight cap. Returns its secret once |
| `GET /api/endpoints`, `GET /api/endpoints/:id` | List endpoints with their circuit state; one endpoint with its active secrets (last four characters, expiry) |
| `PATCH /api/endpoints/:id` | Change the URL, types or limits, or disable it |
| `POST /api/endpoints/:id/secret/rotate` | New secret; the old one is still sent for 24 hours |
| `POST /api/endpoints/:id/replay` | Replay its deliveries in a time range: dead ones by default, or succeeded ones too |
| `POST /api/events` | Send an event. `Idempotency-Key` makes a retry return the first event |
| `GET /api/events/:id` | An event and where it went |
| `GET /api/deliveries` | The delivery log, filtered by endpoint, event, status or time |
| `GET /api/deliveries/:id`, `POST /api/deliveries/:id/replay` | One delivery with every attempt; send it again |
| `GET /api/stream` | Server-sent events behind the dashboard |
| `GET /health/live`, `GET /health/ready` | Liveness, and readiness (Postgres and Redis reachable) |

`pnpm cli help` lists the operator commands (`migrate`, `config`, `stats`).

## The number

**With one receiver that never answers and nine healthy ones, p99 latency to the healthy nine stayed at 70 ms, and all 10,800 of their deliveries arrived.** The stated bound is 100 ms at p99, from producer to receiver, at 40 events a second (400 deliveries a second). With isolation turned off, the same run reached 44.9 s at p99, and 72% of healthy deliveries hadn't arrived 30 seconds after the last event was sent.

![p99 latency to the nine healthy receivers, per second: about 50 ms with isolation, climbing to 45 s without](docs/bench-isolation.svg)

| Bad receiver | Isolation | Healthy deliveries | p50 | p99 | Requests to the bad receiver |
| --- | --- | --- | --- | --- | --- |
| None (all ten healthy) | on | 12,000 of 12,000 | 23 ms | 83 ms | |
| Answers 500 to everything | on | 10,800 of 10,800 | 20 ms | 49 ms | 6 |
| Answers 500 to everything | off | 10,800 of 10,800 | 26 ms | 116 ms | 1,513 |
| Never answers (10 s timeout) | on | 10,800 of 10,800 | 22 ms | 70 ms | 13 |
| Never answers (10 s timeout) | off | 3,046 of 10,800 | 17.6 s | 44.9 s | 384 |

Measured with `make bench` (about 3 minutes) on an Apple M3 Pro laptop: 30 seconds of sending per row, one process running the API and the worker, Postgres 18 and Redis 8 in Docker. Every healthy delivery carried a valid signature. A receiver that fails fast barely hurts the others even without isolation, because its slots free up at once; without isolation it got 250 times as many requests. A receiver that hangs is what does the damage. Method and limits are in [docs/bench.md](docs/bench.md).

The benchmark also found two bugs before release. The claim's `FOR UPDATE` lock blocked the foreign key checks of every insert, and ingest held row locks across round trips to Node. Each, under load, cut ingest to under 5 events a second ([ADR 0002](docs/decisions/0002-queue-in-postgres.md)).

## Failure modes and limits

- **A receiver that hangs** costs its endpoint 8 slots for up to 10 seconds each, until its circuit opens. Isolation holds while fewer than about eight such endpoints trip at once; past that they fill a worker's 64 slots. Run more workers, or lower the cap.
- **A worker that dies mid-request** leaves the receiver unsure whether it got the delivery. The lease runs out and it's sent again, which is why delivery is at least once.
- **Redis going down pauses delivery but not ingest.** Deliveries wait in Postgres. Losing Redis's data is safe: circuits close and buckets refill.
- **Tables grow forever.** There is no retention job yet.

All of them, with how each shows up, are in [docs/failure-modes.md](docs/failure-modes.md).

## Decisions

- [0002](docs/decisions/0002-queue-in-postgres.md): the queue lives in Postgres; Redis holds only limits.
- [0003](docs/decisions/0003-retry-schedule.md): exponential backoff with equal jitter, 12 attempts over about 3 hours, then dead.
- [0004](docs/decisions/0004-at-least-once-and-ordering.md): at least once, ordered per key, with sequence numbers.
- [0005](docs/decisions/0005-signature-scheme.md): Standard Webhooks signatures, secrets sealed at rest, rotation with overlap.
- [0006](docs/decisions/0006-isolating-endpoints.md): per-endpoint caps, buckets and circuits, and a round-robin worker.

## Future work

- Retention: drop or archive delivered events after a set time, probably by partitioning `deliveries` and `attempts` by day.
- Asymmetric signatures (`v1a`, Ed25519), so receivers hold only a public key.
- Re-sealing stored secrets under a new `SECRET_KEY`, instead of rotating every endpoint.
- A benchmark with several workers, and ingest measured on its own.
- An alert when an endpoint's dead-letter queue grows.
- Out of scope here: several regions, a portal for receivers, and changing payloads per endpoint.

## Licence

[MIT](LICENSE)
