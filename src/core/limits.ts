/**
 * Per-endpoint limits shared by every worker: a token-bucket rate limit and a circuit breaker. The rules
 * live here as plain functions; MemoryLimits applies them in one process, and RedisLimits
 * (src/redis/limits.ts) applies the same rules in Lua so several workers share one state.
 */

export interface BreakerOptions {
  /** Consecutive failures that open the circuit. 0 turns the breaker off. */
  threshold: number;
  /** How long the circuit stays open after it first opens. Doubles each time a probe fails. */
  openMs: number;
  maxOpenMs: number;
  /** How long one worker holds the right to send the single probe, if it never reports back. */
  probeLeaseMs: number;
}

export type BreakerState = 'closed' | 'open' | 'half_open';

/** What a worker may do for an endpoint right now. */
export type Admission = 'closed' | 'probe' | 'open';

export interface BreakerSnapshot {
  state: BreakerState;
  failures: number;
  /** Epoch ms when an open circuit lets a probe through; 0 when closed. */
  openUntil: number;
}

export interface Limits {
  /** May a worker send to this endpoint? `probe` means: send exactly one request, then report it. */
  admit(endpointId: string): Promise<Admission>;
  /** Reports an attempt's result. Returns the new state when it changed. */
  record(endpointId: string, ok: boolean, probe: boolean): Promise<BreakerState | undefined>;
  /** Gives back a probe that was granted but not used. */
  releaseProbe(endpointId: string): Promise<void>;
  /** Takes up to `want` tokens from the endpoint's bucket and returns how many it got. */
  take(endpointId: string, want: number, perSecond: number): Promise<number>;
  /** Returns tokens that were taken but not used. */
  refund(endpointId: string, count: number, perSecond: number): Promise<void>;
  snapshot(endpointIds: readonly string[]): Promise<Map<string, BreakerSnapshot>>;
  close(): Promise<void>;
}

// --- The rules, as plain functions over plain state ---

export interface Breaker {
  open: boolean;
  failures: number;
  openUntil: number;
  trips: number;
  probeUntil: number;
}

export const closedBreaker = (): Breaker => ({
  open: false,
  failures: 0,
  openUntil: 0,
  trips: 0,
  probeUntil: 0,
});

export function admit(breaker: Breaker, now: number, options: BreakerOptions): Admission {
  if (options.threshold === 0 || !breaker.open) return 'closed';
  if (now < breaker.openUntil || now < breaker.probeUntil) return 'open';
  breaker.probeUntil = now + options.probeLeaseMs;
  return 'probe';
}

/**
 * Applies one result. A success closes the circuit. A failure counts towards the threshold; a failed probe
 * opens the circuit again for twice as long. Results of requests that were already in flight when the
 * circuit opened count as failures but don't extend the wait.
 */
export function record(
  breaker: Breaker,
  ok: boolean,
  probe: boolean,
  now: number,
  options: BreakerOptions,
): void {
  if (ok) {
    Object.assign(breaker, closedBreaker());
    return;
  }
  breaker.failures += 1;
  if (options.threshold === 0) return;
  if (breaker.open) {
    if (!probe) return;
    breaker.trips += 1;
  } else if (breaker.failures >= options.threshold) {
    breaker.open = true;
    breaker.trips = 1;
  } else {
    return;
  }
  breaker.openUntil = now + Math.min(options.maxOpenMs, options.openMs * 2 ** (breaker.trips - 1));
  breaker.probeUntil = 0;
}

export function stateOf(breaker: Breaker, now: number): BreakerState {
  if (!breaker.open) return 'closed';
  return now < breaker.openUntil ? 'open' : 'half_open';
}

export interface Bucket {
  tokens: number;
  at: number;
}

/** Refills at `perSecond`, holding at most one second's worth, then takes up to `want` whole tokens. */
export function take(bucket: Bucket, want: number, perSecond: number, now: number): number {
  const burst = Math.max(1, perSecond);
  bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) * perSecond) / 1000);
  bucket.at = now;
  const granted = Math.max(0, Math.min(want, Math.floor(bucket.tokens)));
  bucket.tokens -= granted;
  return granted;
}

// --- One process ---

export class MemoryLimits implements Limits {
  private readonly breakers = new Map<string, Breaker>();
  private readonly buckets = new Map<string, Bucket>();
  private readonly options: BreakerOptions;
  private readonly clock: () => number;

  constructor(options: BreakerOptions, clock: () => number = Date.now) {
    this.options = options;
    this.clock = clock;
  }

  private breaker(id: string): Breaker {
    let breaker = this.breakers.get(id);
    if (!breaker) {
      breaker = closedBreaker();
      this.breakers.set(id, breaker);
    }
    return breaker;
  }

  private bucket(id: string, perSecond: number): Bucket {
    let bucket = this.buckets.get(id);
    if (!bucket) {
      bucket = { tokens: Math.max(1, perSecond), at: this.clock() };
      this.buckets.set(id, bucket);
    }
    return bucket;
  }

  admit(id: string): Promise<Admission> {
    return Promise.resolve(admit(this.breaker(id), this.clock(), this.options));
  }

  record(id: string, ok: boolean, probe: boolean): Promise<BreakerState | undefined> {
    const breaker = this.breaker(id);
    const now = this.clock();
    const before = stateOf(breaker, now);
    record(breaker, ok, probe, now, this.options);
    const after = stateOf(breaker, now);
    return Promise.resolve(after === before ? undefined : after);
  }

  releaseProbe(id: string): Promise<void> {
    this.breaker(id).probeUntil = 0;
    return Promise.resolve();
  }

  take(id: string, want: number, perSecond: number): Promise<number> {
    return Promise.resolve(take(this.bucket(id, perSecond), want, perSecond, this.clock()));
  }

  refund(id: string, count: number, perSecond: number): Promise<void> {
    const bucket = this.bucket(id, perSecond);
    bucket.tokens = Math.min(Math.max(1, perSecond), bucket.tokens + count);
    return Promise.resolve();
  }

  snapshot(ids: readonly string[]): Promise<Map<string, BreakerSnapshot>> {
    const now = this.clock();
    return Promise.resolve(
      new Map(
        ids.map((id) => {
          const breaker = this.breaker(id);
          const snapshot: BreakerSnapshot = {
            state: stateOf(breaker, now),
            failures: breaker.failures,
            openUntil: breaker.open ? breaker.openUntil : 0,
          };
          return [id, snapshot];
        }),
      ),
    );
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
