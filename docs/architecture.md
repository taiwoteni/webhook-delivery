# Architecture

## Context

```mermaid
flowchart LR
    producer([Your service]) -->|POST /api/events| api
    ops([Operator]) -->|dashboard, replay| api
    subgraph webhook-delivery
      api[API<br/>Fastify] --> pg[(Postgres<br/>queue + delivery log)]
      worker[Worker] --> pg
      worker --> redis[(Redis<br/>rate limits + circuits)]
      pg -. LISTEN/NOTIFY .-> worker
      pg -. live feed .-> api
    end
    worker -->|signed POST| r1([Receiver A])
    worker -->|signed POST| r2([Receiver B])
```

API and worker are one process by default (`ROLE=all`). Set `ROLE=api` or `ROLE=worker` to run them apart and scale workers on their own. Workers share their state through Postgres and Redis only.

## Ingest and fan-out

```mermaid
sequenceDiagram
    participant P as Producer
    participant A as API
    participant D as Postgres
    participant W as Worker
    P->>A: POST /api/events (Idempotency-Key)
    A->>D: one statement: insert event; lock counters of subscribed endpoints in id order; insert one delivery each with the next sequence number; NOTIFY
    D-->>A: event id, deliveries
    A-->>P: 202
    D-->>W: NOTIFY webhook_due (at commit)
```

## One delivery attempt

```mermaid
sequenceDiagram
    participant W as Worker
    participant R as Redis
    participant D as Postgres
    participant E as Receiver
    W->>D: endpoints with work due
    loop each endpoint, round robin
      W->>R: circuit closed? (or claim the single probe)
      W->>R: take up to N tokens
      W->>D: lock endpoint row SKIP LOCKED; count in flight; claim up to the cap (oldest first, one per ordering key); lease them
      W->>R: give back unused tokens
    end
    W->>E: POST, signed (timeout 10 s, no redirects)
    E-->>W: status
    W->>D: one statement: log the attempt; move to succeeded, pending (retry at t), or dead
    W->>R: record success or failure (circuit)
    W->>D: NOTIFY webhook_feed (batched, for the dashboard)
```

## Data model

| Table | What it holds | Invariant |
| --- | --- | --- |
| `endpoints` | URL, subscribed types (`order.*` prefixes), limits, disabled flag | A disabled endpoint gets no new deliveries and nothing is claimed for it |
| `endpoint_secrets` | Signing secrets, sealed with AES-256-GCM | At least one active; old ones expire after the rotation overlap |
| `endpoint_counters` | Next sequence number per endpoint | Numbers per endpoint are gap-free and follow commit order |
| `events` | Type, payload, ordering key, idempotency key | An idempotency key maps to one event |
| `deliveries` | One per event and endpoint, plus replays: status, attempts, next attempt, lease | `in_flight` rows have a claim token and a lease; at most `max_in_flight` per endpoint; one in flight or pending ahead per ordering key |
| `attempts` | Every HTTP attempt: status, error, duration, first 1 KiB of the answer | Append-only |

A delivery moves `pending → in_flight → succeeded | pending (retry) | dead`. Replay never changes a finished delivery: it adds a new one with `replay_of` pointing back.

## Where state lives

- **Postgres:** everything that matters. The queue, the log, endpoints and sealed secrets. Back it up.
- **Redis:** token buckets and circuit breakers, all with TTLs. Safe to lose: circuits close and buckets refill.
- **Process memory:** opened secrets (a cache), the dashboard feed buffer. Lost on restart, rebuilt on demand.

## Code map

| Path | What |
| --- | --- |
| `src/core/` | Rules with no I/O: signing, retry schedule, circuit and bucket, URL checks, sealing |
| `src/db/store.ts` | Every SQL statement: ingest, claim, complete, sweep, replay, stats |
| `src/redis/limits.ts` | The circuit and bucket rules as Lua |
| `src/delivery/` | The worker loop, the HTTP sender, the live feed |
| `src/http/` | Routes, auth, the SSE stream; `public/dashboard.html` is the dashboard |
| `src/bench/`, `src/demo/` | The benchmark and the Compose demo |
