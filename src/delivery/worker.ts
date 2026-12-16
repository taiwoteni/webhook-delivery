import type { Limits } from '../core/limits.ts';
import { decide, type RetryPolicy } from '../core/retry.ts';
import type { Sealer } from '../core/sealing.ts';
import { signedHeaders } from '../core/signing.ts';
import type { Claim, ClaimedDelivery, DueEndpoint, Store } from '../db/store.ts';
import type { FeedItem } from './feed.ts';
import type { Send, SendResult } from './sender.ts';

export interface WorkerOptions {
  /** Requests this process keeps open at once, across all endpoints. */
  concurrency: number;
  defaultMaxInFlight: number;
  defaultRateLimit: number;
  retry: RetryPolicy;
  /** How long a claim lasts before another worker may take the delivery back. Longer than the timeout. */
  leaseMs: number;
  maxAgeMs: number;
  pollMs: number;
  sweepMs?: number;
}

export interface Log {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/**
 * The delivery loop. Each pass takes the endpoints with work due, starting one further along each time
 * (round robin), and for each asks three questions before claiming anything:
 *
 * 1. Is its circuit closed? An open circuit gets nothing; a half-open one gets a single probe.
 * 2. Does its rate limit have tokens? It gets no more requests than tokens.
 * 3. How many does it have in flight, across all workers? It gets no more than its cap.
 *
 * So one endpoint never holds more than its cap of this process's slots, and a failing one soon holds none.
 * Requests run in the background; each finished request records its result and wakes the loop.
 */
export class Worker {
  private active = 0;
  private cursor = 0;
  private stopping = false;
  /** Set when stop() gave up waiting: results that arrive later are dropped, and the leases bring them back. */
  private abandoned = false;
  private kicked = false;
  private wake: (() => void) | undefined;
  private loop: Promise<void> | undefined;
  private sweeper: NodeJS.Timeout | undefined;
  private readonly running = new Set<Promise<void>>();
  private readonly secrets = new Map<string, string>();
  private readonly store: Store;
  private readonly limits: Limits;
  private readonly sealer: Sealer;
  private readonly send: Send;
  private readonly options: WorkerOptions;
  private readonly publish: (item: FeedItem) => void;
  private readonly log: Log;

  constructor(deps: {
    store: Store;
    limits: Limits;
    sealer: Sealer;
    send: Send;
    options: WorkerOptions;
    publish?: (item: FeedItem) => void;
    log: Log;
  }) {
    this.store = deps.store;
    this.limits = deps.limits;
    this.sealer = deps.sealer;
    this.send = deps.send;
    this.options = deps.options;
    this.publish = deps.publish ?? (() => undefined);
    this.log = deps.log;
  }

  start(): void {
    this.loop = this.run();
    this.sweeper = setInterval(() => void this.sweep(), this.options.sweepMs ?? 5000);
    this.sweeper.unref();
  }

  /** Wakes the loop now: new work was ingested, or a slot came free. */
  kick(): void {
    this.kicked = true;
    this.wake?.();
  }

  /** Requests in flight in this process. */
  get inFlight(): number {
    return this.active;
  }

  /**
   * Stops claiming, then waits up to `graceMs` for requests in flight. Requests still open after that are left:
   * their results are not recorded, so their leases expire and another worker sends them again.
   */
  async stop(graceMs = 15_000): Promise<void> {
    this.stopping = true;
    clearInterval(this.sweeper);
    this.wake?.();
    await this.loop;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.running]),
      new Promise((resolve) => (timer = setTimeout(resolve, graceMs))),
    ]);
    clearTimeout(timer);
    if (this.running.size > 0) {
      this.abandoned = true;
      this.log.warn(
        { inFlight: this.running.size },
        'stopped with requests in flight; their leases will expire and they will be sent again',
      );
    }
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      let claimed = 0;
      try {
        claimed = await this.tick();
      } catch (error) {
        this.log.error({ err: error }, 'delivery pass failed');
      }
      if (claimed === 0 || this.active >= this.options.concurrency)
        await this.sleep(this.options.pollMs);
    }
  }

  private sleep(ms: number): Promise<void> {
    if (this.kicked) {
      this.kicked = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.wake = undefined;
        this.kicked = false;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.wake = finish;
    });
  }

  /** One pass over the endpoints with work due. Returns the number of deliveries claimed. */
  async tick(): Promise<number> {
    const due = await this.store.dueEndpoints();
    if (due.length === 0) return 0;
    const start = this.cursor++ % due.length;
    let claimed = 0;
    for (let i = 0; i < due.length && !this.stopping; i++) {
      const free = this.options.concurrency - this.active;
      if (free <= 0) break;
      claimed += await this.claimFor(due[(start + i) % due.length] as DueEndpoint, free);
    }
    return claimed;
  }

  private async claimFor(endpoint: DueEndpoint, free: number): Promise<number> {
    const admission = await this.limits.admit(endpoint.id);
    if (admission === 'open') return 0;
    const probe = admission === 'probe';
    const maxInFlight = endpoint.max_in_flight ?? this.options.defaultMaxInFlight;
    const rate = endpoint.rate_limit ?? this.options.defaultRateLimit;

    const tokens = await this.limits.take(
      endpoint.id,
      probe ? 1 : Math.min(free, maxInFlight),
      rate,
    );
    let claim: Claim | undefined;
    try {
      if (tokens > 0) {
        claim = await this.store.claim(endpoint.id, {
          want: tokens,
          maxInFlight,
          leaseMs: this.options.leaseMs,
          probe,
        });
      }
    } finally {
      const got = claim?.deliveries.length ?? 0;
      if (tokens > got) await this.limits.refund(endpoint.id, tokens - got, rate);
      if (probe && got === 0) await this.limits.releaseProbe(endpoint.id);
    }
    if (claim === undefined || claim.deliveries.length === 0) return 0;

    let secrets: string[] = [];
    try {
      secrets = claim.secrets.map((sealed) => this.openSecret(sealed));
    } catch (error) {
      this.log.error(
        { err: error, endpoint: endpoint.id },
        'cannot open signing secret (was SECRET_KEY changed?)',
      );
    }
    for (const delivery of claim.deliveries) this.dispatch(claim, delivery, secrets, probe);
    return claim.deliveries.length;
  }

  private openSecret(sealed: Buffer): string {
    const key = sealed.toString('base64');
    let plain = this.secrets.get(key);
    if (plain === undefined) {
      plain = this.sealer.open(sealed);
      if (this.secrets.size > 10_000) this.secrets.clear();
      this.secrets.set(key, plain);
    }
    return plain;
  }

  private dispatch(
    claim: Claim,
    delivery: ClaimedDelivery,
    secrets: string[],
    probe: boolean,
  ): void {
    this.active += 1;
    const startedAt = new Date();
    const task = this.attempt(claim, delivery, secrets)
      .then((result) => this.finish(claim, delivery, result, startedAt, probe))
      .catch((error: unknown) => {
        this.log.error({ err: error, delivery: delivery.id }, 'recording an attempt failed');
      })
      .finally(() => {
        this.active -= 1;
        this.running.delete(task);
        this.kick();
      });
    this.running.add(task);
  }

  private attempt(claim: Claim, delivery: ClaimedDelivery, secrets: string[]): Promise<SendResult> {
    const body = webhookBody(delivery);
    if (secrets.length === 0) {
      return Promise.resolve({ ok: false, error: 'no usable signing secret', durationMs: 0 });
    }
    const headers = signedHeaders(secrets, delivery.event_id, body);
    return this.send({ url: claim.endpoint.url, headers: { ...headers }, body });
  }

  private async finish(
    claim: Claim,
    delivery: ClaimedDelivery,
    result: SendResult,
    startedAt: Date,
    probe: boolean,
  ): Promise<void> {
    if (this.abandoned) return;
    const decision = decide(result, delivery.attempt_count, this.options.retry);
    const recorded = await this.store.complete(
      claim.endpoint.id,
      { id: delivery.id, attempt: delivery.attempt_count, token: claim.token },
      {
        started_at: startedAt,
        duration_ms: result.durationMs,
        status_code: result.statusCode ?? null,
        error: result.error ?? null,
        response_excerpt: result.excerpt ?? null,
      },
      decision.outcome,
      decision.delayMs,
    );
    if (!recorded)
      this.log.warn({ delivery: delivery.id }, 'lease expired before the result was recorded');

    const at = new Date().toISOString();
    this.publish({
      kind: 'attempt',
      delivery_id: delivery.id,
      event_id: delivery.event_id,
      endpoint_id: claim.endpoint.id,
      attempt: delivery.attempt_count,
      outcome: decision.outcome,
      status_code: result.statusCode ?? null,
      error: result.error ?? null,
      duration_ms: result.durationMs,
      at,
    });
    const changed = await this.limits.record(claim.endpoint.id, result.ok, probe);
    if (changed !== undefined) {
      this.log.info({ endpoint: claim.endpoint.id, state: changed }, 'circuit changed');
      this.publish({ kind: 'breaker', endpoint_id: claim.endpoint.id, state: changed, at });
    }
  }

  private async sweep(): Promise<void> {
    try {
      const recovered = await this.store.recoverLeases(this.options.retry.maxAttempts);
      const expired = await this.store.expireOld(this.options.maxAgeMs);
      if (recovered > 0 || expired > 0) {
        this.log.info({ recovered, expired }, 'swept deliveries');
        this.kick();
      }
    } catch (error) {
      this.log.error({ err: error }, 'sweep failed');
    }
  }
}

/**
 * The request body. It is built from stored values only, so every attempt of a delivery sends the same bytes.
 * The layout follows Standard Webhooks (type, timestamp, data), plus the endpoint's sequence number and the
 * ordering key, inside the signed body so they can't be altered.
 */
export function webhookBody(delivery: ClaimedDelivery): string {
  return JSON.stringify({
    type: delivery.type,
    timestamp: delivery.event_created_at.toISOString(),
    data: delivery.payload,
    sequence: delivery.seq,
    ...(delivery.ordering_key === null ? {} : { ordering_key: delivery.ordering_key }),
  });
}
