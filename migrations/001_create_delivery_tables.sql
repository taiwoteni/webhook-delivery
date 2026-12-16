-- Endpoints that receive webhooks, and the events and deliveries that fan out to them.
-- The deliveries table is the queue: workers claim due rows per endpoint (see src/db/store.ts).

create table endpoints (
  id            uuid primary key default uuidv7(),
  url           text not null,
  description   text not null default '',
  -- Event types this endpoint receives: exact names, or a prefix ending in '*' ('order.*').
  -- Empty means every type.
  event_types   text[] not null default '{}',
  -- Null means the service default.
  rate_limit    integer check (rate_limit > 0),
  max_in_flight integer check (max_in_flight > 0),
  disabled_at   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- Signing secrets, sealed with AES-256-GCM. More than one is active while a rotation overlaps.
create table endpoint_secrets (
  id          uuid primary key default uuidv7(),
  endpoint_id uuid not null references endpoints (id),
  sealed      bytea not null,
  hint        text not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz
);
create index endpoint_secrets_endpoint on endpoint_secrets (endpoint_id);

-- The next sequence number per endpoint. Kept apart from endpoints, so ingest locking a counter never
-- blocks a worker claiming work for the same endpoint.
create table endpoint_counters (
  endpoint_id uuid primary key references endpoints (id),
  next_seq    bigint not null default 1
);

create table events (
  id              uuid primary key default uuidv7(),
  type            text not null,
  payload         jsonb not null,
  ordering_key    text,
  idempotency_key text unique,
  request_hash    text,
  created_at      timestamptz not null default now()
);
create index events_created on events (created_at);

create table deliveries (
  id               uuid primary key default uuidv7(),
  event_id         uuid not null references events (id),
  endpoint_id      uuid not null references endpoints (id),
  seq              bigint not null,
  ordering_key     text,
  status           text not null default 'pending'
                   check (status in ('pending', 'in_flight', 'succeeded', 'dead')),
  attempt_count    integer not null default 0,
  next_attempt_at  timestamptz not null default now(),
  claim_token      uuid,
  lease_expires_at timestamptz,
  last_status_code integer,
  last_error       text,
  replay_of        uuid references deliveries (id),
  created_at       timestamptz not null default now(),
  completed_at     timestamptz,
  unique (endpoint_id, seq)
);
-- Due work per endpoint, the in-flight count per endpoint, open ordering keys and expired leases.
create index deliveries_due on deliveries (endpoint_id, next_attempt_at) where status = 'pending';
create index deliveries_in_flight on deliveries (endpoint_id) where status = 'in_flight';
create index deliveries_open_keys on deliveries (endpoint_id, ordering_key, seq)
  where status in ('pending', 'in_flight') and ordering_key is not null;
create index deliveries_lease on deliveries (lease_expires_at) where status = 'in_flight';
create index deliveries_event on deliveries (event_id);
create index deliveries_log on deliveries (endpoint_id, created_at desc);
create index deliveries_status_log on deliveries (status, created_at desc);
create index deliveries_dead on deliveries (endpoint_id) where status = 'dead';

-- One row per HTTP attempt, kept after the delivery finishes.
create table attempts (
  id               bigint generated always as identity primary key,
  delivery_id      uuid not null references deliveries (id),
  endpoint_id      uuid not null references endpoints (id),
  attempt          integer not null,
  started_at       timestamptz not null,
  duration_ms      integer not null,
  status_code      integer,
  error            text,
  response_excerpt text,
  outcome          text not null check (outcome in ('succeeded', 'retrying', 'dead'))
);
create index attempts_delivery on attempts (delivery_id, attempt);
create index attempts_recent on attempts (endpoint_id, started_at);
