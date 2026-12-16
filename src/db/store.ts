import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Outcome } from '../core/retry.ts';
import type { Db } from './database.ts';

/**
 * Every query the service makes. The deliveries table is the queue: see `claim` for how workers take work
 * without stepping on each other, and ADR 0002 for why the queue lives in Postgres.
 */

export type DeliveryStatus = 'pending' | 'in_flight' | 'succeeded' | 'dead';

export interface Endpoint {
  id: string;
  url: string;
  description: string;
  event_types: string[];
  rate_limit: number | null;
  max_in_flight: number | null;
  disabled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface SecretInfo {
  id: string;
  hint: string;
  created_at: Date;
  expires_at: Date | null;
}

export interface Event {
  id: string;
  type: string;
  payload: unknown;
  ordering_key: string | null;
  idempotency_key: string | null;
  created_at: Date;
}

export interface Delivery {
  id: string;
  event_id: string;
  endpoint_id: string;
  event_type: string;
  seq: number;
  ordering_key: string | null;
  status: DeliveryStatus;
  attempt_count: number;
  next_attempt_at: Date;
  last_status_code: number | null;
  last_error: string | null;
  replay_of: string | null;
  created_at: Date;
  completed_at: Date | null;
}

export interface Attempt {
  attempt: number;
  started_at: Date;
  duration_ms: number;
  status_code: number | null;
  error: string | null;
  response_excerpt: string | null;
  outcome: Outcome;
}

/** A delivery a worker has claimed, with what it needs to send it. */
export interface ClaimedDelivery {
  id: string;
  event_id: string;
  seq: number;
  ordering_key: string | null;
  attempt_count: number;
  type: string;
  payload: unknown;
  event_created_at: Date;
}

export interface Claim {
  endpoint: { id: string; url: string };
  token: string;
  deliveries: ClaimedDelivery[];
  /** Sealed signing secrets that are active now, newest first. */
  secrets: Buffer[];
}

export interface DueEndpoint {
  id: string;
  rate_limit: number | null;
  max_in_flight: number | null;
}

export interface EndpointStats {
  id: string;
  url: string;
  description: string;
  disabled: boolean;
  pending: number;
  in_flight: number;
  dead: number;
  /** Attempts in the last minute. */
  succeeded_1m: number;
  failed_1m: number;
  p50_ms: number | null;
  p95_ms: number | null;
}

const DELIVERY_COLUMNS = sql`
  d.id, d.event_id, d.endpoint_id, e.type as event_type, d.seq, d.ordering_key, d.status, d.attempt_count,
  d.next_attempt_at, d.last_status_code, d.last_error, d.replay_of, d.created_at, d.completed_at`;

export class Store {
  readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  // --- Endpoints ---

  async createEndpoint(
    input: {
      url: string;
      description: string;
      event_types: string[];
      rate_limit: number | null;
      max_in_flight: number | null;
    },
    secret: { sealed: Buffer; hint: string },
  ): Promise<Endpoint> {
    return this.db.transaction().execute(async (trx) => {
      const { rows } = await sql<Endpoint>`
        insert into endpoints (url, description, event_types, rate_limit, max_in_flight)
        values (${input.url}, ${input.description}, ${input.event_types}::text[], ${input.rate_limit},
                ${input.max_in_flight})
        returning *`.execute(trx);
      const endpoint = rows[0] as Endpoint;
      await sql`insert into endpoint_counters (endpoint_id) values (${endpoint.id})`.execute(trx);
      await sql`
        insert into endpoint_secrets (endpoint_id, sealed, hint)
        values (${endpoint.id}, ${secret.sealed}, ${secret.hint})`.execute(trx);
      return endpoint;
    });
  }

  async listEndpoints(): Promise<Endpoint[]> {
    const { rows } = await sql<Endpoint>`select * from endpoints order by created_at`.execute(
      this.db,
    );
    return rows;
  }

  async getEndpoint(id: string): Promise<Endpoint | undefined> {
    const { rows } = await sql<Endpoint>`select * from endpoints where id = ${id}`.execute(this.db);
    return rows[0];
  }

  async updateEndpoint(
    id: string,
    patch: Partial<
      Pick<Endpoint, 'url' | 'description' | 'event_types' | 'rate_limit' | 'max_in_flight'>
    > & {
      disabled?: boolean;
    },
  ): Promise<Endpoint | undefined> {
    const has = (key: string) => Object.hasOwn(patch, key);
    const { rows } = await sql<Endpoint>`
      update endpoints set
        url           = case when ${has('url')} then ${patch.url ?? null} else url end,
        description   = case when ${has('description')} then ${patch.description ?? null} else description end,
        event_types   = case when ${has('event_types')} then ${patch.event_types ?? null}::text[] else event_types end,
        rate_limit    = case when ${has('rate_limit')} then ${patch.rate_limit ?? null}::integer else rate_limit end,
        max_in_flight = case when ${has('max_in_flight')} then ${patch.max_in_flight ?? null}::integer
                        else max_in_flight end,
        disabled_at   = case when ${has('disabled')}
                          then (case when ${patch.disabled ?? false} then coalesce(disabled_at, now()) end)
                          else disabled_at end,
        updated_at    = now()
      where id = ${id}
      returning *`.execute(this.db);
    return rows[0];
  }

  async secretInfo(endpointId: string): Promise<SecretInfo[]> {
    const { rows } = await sql<SecretInfo>`
      select id, hint, created_at, expires_at from endpoint_secrets
      where endpoint_id = ${endpointId} and (expires_at is null or expires_at > now())
      order by created_at desc`.execute(this.db);
    return rows;
  }

  /**
   * Adds a new secret. Secrets that were active stay valid for `overlapMs`, so receivers can switch over
   * while deliveries carry a signature from each.
   */
  async rotateSecret(
    endpointId: string,
    secret: { sealed: Buffer; hint: string },
    overlapMs: number,
  ) {
    await this.db.transaction().execute(async (trx) => {
      await sql`
        update endpoint_secrets
        set expires_at = least(coalesce(expires_at, 'infinity'), now() + ${overlapMs} * interval '1 millisecond')
        where endpoint_id = ${endpointId} and (expires_at is null or expires_at > now())`.execute(
        trx,
      );
      await sql`
        insert into endpoint_secrets (endpoint_id, sealed, hint)
        values (${endpointId}, ${secret.sealed}, ${secret.hint})`.execute(trx);
    });
  }

  // --- Ingest ---

  /**
   * Stores the event and fans it out in one statement: one delivery per enabled endpoint subscribed to the type,
   * each numbered with the endpoint's next sequence number, and a NOTIFY to wake the workers. Counters are locked
   * in endpoint order, so two ingests can't deadlock, and per endpoint the numbers follow commit order. With an
   * idempotency key, a repeat returns the first event; the same key with a different body is a conflict.
   *
   * One statement, not a transaction of several, so the counter locks are held only while Postgres runs it. As a
   * transaction it held them across round trips to Node, and when the event loop was busy (the benchmark runs
   * the producer, API and worker in one process) every other ingest queued behind those locks.
   */
  async ingest(input: {
    type: string;
    payload: unknown;
    ordering_key: string | null;
    idempotency_key: string | null;
    request_hash: string;
  }): Promise<{ event: Event; deliveries: number; duplicate: boolean } | { conflict: true }> {
    const { rows } = await sql<Event & { deliveries: number }>`
      with ev as (
        insert into events (type, payload, ordering_key, idempotency_key, request_hash)
        values (${input.type}, ${JSON.stringify(input.payload)}::jsonb, ${input.ordering_key},
                ${input.idempotency_key}, ${input.request_hash})
        on conflict (idempotency_key) do nothing
        returning id, type, payload, ordering_key, idempotency_key, created_at
      ), targets as (
        select c.endpoint_id
        from endpoint_counters c join endpoints e on e.id = c.endpoint_id
        where exists (select 1 from ev) and e.disabled_at is null
          and (cardinality(e.event_types) = 0 or exists (
            select 1 from unnest(e.event_types) as t
            where t = ${input.type} or (right(t, 1) = '*' and starts_with(${input.type}, left(t, -1)))))
        order by c.endpoint_id
        for update of c
      ), numbered as (
        update endpoint_counters c set next_seq = c.next_seq + 1
        from targets where c.endpoint_id = targets.endpoint_id
        returning c.endpoint_id, c.next_seq - 1 as seq
      ), inserted as (
        insert into deliveries (event_id, endpoint_id, seq, ordering_key)
        select ev.id, numbered.endpoint_id, numbered.seq, ev.ordering_key from ev cross join numbered
        returning 1
      ), counted as (
        select count(*)::int as n from inserted
      )
      select ev.id, ev.type, ev.payload, ev.ordering_key, ev.idempotency_key, ev.created_at,
             counted.n as deliveries,
             case when counted.n > 0 then pg_notify('webhook_due', '') end as notified
      from ev cross join counted`.execute(this.db);

    const created = rows[0];
    if (created !== undefined) {
      const { id, type, payload, ordering_key, idempotency_key, created_at, deliveries } = created;
      return {
        event: { id, type, payload, ordering_key, idempotency_key, created_at },
        deliveries,
        duplicate: false,
      };
    }

    const existing = await sql<Event & { request_hash: string; deliveries: number }>`
      select v.id, v.type, v.payload, v.ordering_key, v.idempotency_key, v.created_at, v.request_hash,
             (select count(*) from deliveries where event_id = v.id and replay_of is null) as deliveries
      from events v where v.idempotency_key = ${input.idempotency_key}`.execute(this.db);
    const found = existing.rows[0];
    if (found === undefined) throw new Error('Idempotency key conflict without a stored event.');
    if (found.request_hash !== input.request_hash) return { conflict: true as const };
    const { id, type, payload, ordering_key, idempotency_key, created_at, deliveries } = found;
    return {
      event: { id, type, payload, ordering_key, idempotency_key, created_at },
      deliveries,
      duplicate: true,
    };
  }

  async getEvent(id: string): Promise<Event | undefined> {
    const { rows } = await sql<Event>`
      select id, type, payload, ordering_key, idempotency_key, created_at from events where id = ${id}`.execute(
      this.db,
    );
    return rows[0];
  }

  // --- The queue ---

  /** Enabled endpoints with at least one delivery due now. */
  async dueEndpoints(): Promise<DueEndpoint[]> {
    const { rows } = await sql<DueEndpoint>`
      select e.id, e.rate_limit, e.max_in_flight from endpoints e
      where e.disabled_at is null and exists (
        select 1 from deliveries d
        where d.endpoint_id = e.id and d.status = 'pending' and d.next_attempt_at <= now())
      order by e.id`.execute(this.db);
    return rows;
  }

  /**
   * Claims up to `want` due deliveries for one endpoint, never taking it past `maxInFlight` deliveries in flight
   * across all workers. With `probe`, claims one, and only when nothing else is in flight.
   *
   * The endpoint row is locked with SKIP LOCKED for the length of the claim, so only one worker claims for an
   * endpoint at a time and the in-flight count it reads stays true; any other worker skips the endpoint and
   * moves to the next. A delivery with an ordering key waits until every earlier delivery with the same key and
   * endpoint has finished. Claimed rows get a lease: if the worker dies, `recoverLeases` puts them back.
   *
   * The lock is FOR NO KEY UPDATE, not FOR UPDATE. Inserting a delivery or an attempt takes FOR KEY SHARE on the
   * endpoint row for the foreign key check, and FOR UPDATE conflicts with it: ingest then queued behind claims,
   * and claims skipped any endpoint an ingest was writing to. The benchmark found it (ingest fell to 5 a second).
   *
   * Returns undefined when another worker holds the endpoint or it was disabled.
   */
  async claim(
    endpointId: string,
    {
      want,
      maxInFlight,
      leaseMs,
      probe,
    }: { want: number; maxInFlight: number; leaseMs: number; probe: boolean },
  ): Promise<Claim | undefined> {
    return this.db.transaction().execute(async (trx) => {
      const locked = await sql<{ id: string; url: string; in_flight: number }>`
        select e.id, e.url,
               (select count(*) from deliveries d where d.endpoint_id = e.id and d.status = 'in_flight') as in_flight
        from endpoints e
        where e.id = ${endpointId} and e.disabled_at is null
        for no key update skip locked`.execute(trx);
      const endpoint = locked.rows[0];
      if (endpoint === undefined) return undefined;

      const room = probe
        ? endpoint.in_flight === 0
          ? 1
          : 0
        : Math.min(want, maxInFlight - endpoint.in_flight);
      const token = randomUUID();
      const result: Claim = {
        endpoint: { id: endpoint.id, url: endpoint.url },
        token,
        deliveries: [],
        secrets: [],
      };
      if (room <= 0) return result;

      const claimed = await sql<ClaimedDelivery>`
        update deliveries d
        set status = 'in_flight', attempt_count = d.attempt_count + 1, claim_token = ${token},
            lease_expires_at = now() + ${leaseMs} * interval '1 millisecond'
        from events e
        where e.id = d.event_id and d.id in (
          select c.id from deliveries c
          where c.endpoint_id = ${endpointId} and c.status = 'pending' and c.next_attempt_at <= now()
            and (c.ordering_key is null or not exists (
              select 1 from deliveries p
              where p.endpoint_id = c.endpoint_id and p.ordering_key = c.ordering_key and p.seq < c.seq
                and p.status in ('pending', 'in_flight')))
          order by c.next_attempt_at, c.seq
          limit ${room})
        returning d.id, d.event_id, d.seq, d.ordering_key, d.attempt_count, e.type, e.payload,
                  e.created_at as event_created_at`.execute(trx);
      result.deliveries = claimed.rows.sort((a, b) => a.seq - b.seq);
      if (result.deliveries.length === 0) return result;

      const secrets = await sql<{ sealed: Buffer }>`
        select sealed from endpoint_secrets
        where endpoint_id = ${endpointId} and (expires_at is null or expires_at > now())
        order by created_at desc`.execute(trx);
      result.secrets = secrets.rows.map((row) => row.sealed);
      return result;
    });
  }

  /**
   * Records one attempt and moves the delivery on, in one statement. Only the holder of the claim can move it:
   * returns false when the lease had already expired and the delivery was put back (the attempt is still logged).
   */
  async complete(
    endpointId: string,
    delivery: { id: string; attempt: number; token: string },
    attempt: {
      started_at: Date;
      duration_ms: number;
      status_code: number | null;
      error: string | null;
      response_excerpt: string | null;
    },
    outcome: Outcome,
    delayMs = 0,
  ): Promise<boolean> {
    const status: DeliveryStatus = outcome === 'retrying' ? 'pending' : outcome;
    const { rows } = await sql<{ updated: number }>`
      with updated as (
        update deliveries set
          status = ${status},
          next_attempt_at = case when ${status} = 'pending'
                              then now() + ${delayMs} * interval '1 millisecond' else next_attempt_at end,
          claim_token = null,
          lease_expires_at = null,
          last_status_code = ${attempt.status_code}::integer,
          last_error = ${attempt.error},
          completed_at = case when ${status} = 'pending' then null else now() end
        where id = ${delivery.id} and claim_token = ${delivery.token}
        returning id
      ), logged as (
        insert into attempts (delivery_id, endpoint_id, attempt, started_at, duration_ms, status_code, error,
                              response_excerpt, outcome)
        values (${delivery.id}, ${endpointId}, ${delivery.attempt}, ${attempt.started_at}, ${attempt.duration_ms},
                ${attempt.status_code}::integer, ${attempt.error}, ${attempt.response_excerpt}, ${outcome})
      )
      select count(*) as updated from updated`.execute(this.db);
    return (rows[0]?.updated ?? 0) > 0;
  }

  /**
   * Puts back deliveries whose worker stopped before recording a result. The attempt counts, since the request
   * may have reached the receiver (delivery is at least once); with no attempts left the delivery is dead.
   */
  async recoverLeases(maxAttempts: number): Promise<number> {
    const { rows } = await sql<{ id: string }>`
      update deliveries set
        status = case when attempt_count >= ${maxAttempts} then 'dead' else 'pending' end,
        next_attempt_at = now(),
        claim_token = null,
        lease_expires_at = null,
        last_error = 'lease expired: the worker stopped before recording a result',
        completed_at = case when attempt_count >= ${maxAttempts} then now() end
      where status = 'in_flight' and lease_expires_at < now()
      returning id`.execute(this.db);
    return rows.length;
  }

  /** Dead-letters deliveries still pending after `maxAgeMs`, such as those held back by an open circuit. */
  async expireOld(maxAgeMs: number): Promise<number> {
    const { rows } = await sql<{ id: string }>`
      update deliveries set status = 'dead', completed_at = now(),
        last_error = coalesce(last_error || '; ', '') || 'expired: still pending after the maximum age'
      where status = 'pending' and created_at < now() - ${maxAgeMs} * interval '1 millisecond'
      returning id`.execute(this.db);
    return rows.length;
  }

  // --- The delivery log ---

  async listDeliveries(filter: {
    endpoint_id?: string | undefined;
    event_id?: string | undefined;
    status?: DeliveryStatus | undefined;
    before?: Date | undefined;
    limit: number;
  }): Promise<Delivery[]> {
    const { rows } = await sql<Delivery>`
      select ${DELIVERY_COLUMNS}
      from deliveries d join events e on e.id = d.event_id
      where (${filter.endpoint_id ?? null}::uuid is null or d.endpoint_id = ${filter.endpoint_id ?? null}::uuid)
        and (${filter.event_id ?? null}::uuid is null or d.event_id = ${filter.event_id ?? null}::uuid)
        and (${filter.status ?? null}::text is null or d.status = ${filter.status ?? null}::text)
        and (${filter.before ?? null}::timestamptz is null or d.created_at < ${filter.before ?? null}::timestamptz)
      order by d.created_at desc, d.id desc
      limit ${filter.limit}`.execute(this.db);
    return rows;
  }

  async getDelivery(id: string): Promise<(Delivery & { attempts: Attempt[] }) | undefined> {
    const { rows } = await sql<Delivery>`
      select ${DELIVERY_COLUMNS} from deliveries d join events e on e.id = d.event_id
      where d.id = ${id}`.execute(this.db);
    const delivery = rows[0];
    if (delivery === undefined) return undefined;
    const attempts = await sql<Attempt>`
      select attempt, started_at, duration_ms, status_code, error, response_excerpt, outcome
      from attempts where delivery_id = ${id} order by id`.execute(this.db);
    return { ...delivery, attempts: attempts.rows };
  }

  // --- Replay ---

  /**
   * Sends a finished delivery again, as a new delivery with the same event (so the same webhook-id, which lets
   * receivers drop it if they already have it) and the endpoint's next sequence number.
   */
  async replayDelivery(id: string): Promise<Delivery | 'not_found' | 'unfinished'> {
    return this.db.transaction().execute(async (trx) => {
      const original = await sql<{ endpoint_id: string; status: DeliveryStatus }>`
        select endpoint_id, status from deliveries where id = ${id}`.execute(trx);
      const found = original.rows[0];
      if (found === undefined) return 'not_found';
      if (found.status === 'pending' || found.status === 'in_flight') return 'unfinished';

      const { rows } = await sql<{ id: string }>`
        with numbered as (
          update endpoint_counters set next_seq = next_seq + 1 where endpoint_id = ${found.endpoint_id}
          returning next_seq - 1 as seq
        )
        insert into deliveries (event_id, endpoint_id, seq, ordering_key, replay_of)
        select o.event_id, o.endpoint_id, numbered.seq, o.ordering_key, o.id
        from deliveries o, numbered where o.id = ${id}
        returning id`.execute(trx);
      await sql`select pg_notify('webhook_due', '')`.execute(trx);
      const created = await sql<Delivery>`
        select ${DELIVERY_COLUMNS} from deliveries d join events e on e.id = d.event_id
        where d.id = ${rows[0]?.id ?? null}::uuid`.execute(trx);
      return created.rows[0] as Delivery;
    });
  }

  /**
   * Replays an endpoint's events created in [from, to) whose latest delivery to it has one of `statuses`
   * (by default, only those in the dead-letter queue), in their original order, up to `limit` of them.
   */
  async replayRange(
    endpointId: string,
    {
      from,
      to,
      statuses,
      limit,
    }: { from: Date; to: Date; statuses: DeliveryStatus[]; limit: number },
  ): Promise<number> {
    return this.db.transaction().execute(async (trx) => {
      const counter = await sql<{ next_seq: number }>`
        select next_seq from endpoint_counters where endpoint_id = ${endpointId} for update`.execute(
        trx,
      );
      const next = counter.rows[0]?.next_seq;
      if (next === undefined) return 0;

      const { rows } = await sql<{ id: string }>`
        with latest as (
          select distinct on (d.event_id) d.id, d.event_id, d.ordering_key, d.status, d.seq
          from deliveries d join events e on e.id = d.event_id
          where d.endpoint_id = ${endpointId} and e.created_at >= ${from} and e.created_at < ${to}
          order by d.event_id, d.seq desc
        ), chosen as (
          select * from latest where status = any(${statuses}::text[]) order by seq limit ${limit}
        )
        insert into deliveries (event_id, endpoint_id, seq, ordering_key, replay_of)
        select event_id, ${endpointId}, ${next} + row_number() over (order by seq) - 1, ordering_key, id
        from chosen
        returning id`.execute(trx);

      if (rows.length > 0) {
        await sql`
          update endpoint_counters set next_seq = ${next + rows.length}
          where endpoint_id = ${endpointId}`.execute(trx);
        await sql`select pg_notify('webhook_due', '')`.execute(trx);
      }
      return rows.length;
    });
  }

  // --- The dashboard ---

  async endpointStats(): Promise<EndpointStats[]> {
    const { rows } = await sql<EndpointStats>`
      select e.id, e.url, e.description, e.disabled_at is not null as disabled,
        (select count(*) from deliveries d where d.endpoint_id = e.id and d.status = 'pending') as pending,
        (select count(*) from deliveries d where d.endpoint_id = e.id and d.status = 'in_flight') as in_flight,
        (select count(*) from deliveries d where d.endpoint_id = e.id and d.status = 'dead') as dead,
        coalesce(a.succeeded, 0) as succeeded_1m, coalesce(a.failed, 0) as failed_1m,
        round(a.p50)::integer as p50_ms, round(a.p95)::integer as p95_ms
      from endpoints e
      left join lateral (
        select count(*) filter (where outcome = 'succeeded') as succeeded,
               count(*) filter (where outcome <> 'succeeded') as failed,
               percentile_cont(0.5) within group (order by duration_ms) as p50,
               percentile_cont(0.95) within group (order by duration_ms) as p95
        from attempts where endpoint_id = e.id and started_at > now() - interval '1 minute'
      ) a on true
      order by e.created_at`.execute(this.db);
    return rows;
  }
}
