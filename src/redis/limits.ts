import { createHash } from 'node:crypto';
import { createClient } from 'redis';
import type {
  Admission,
  BreakerOptions,
  BreakerSnapshot,
  BreakerState,
  Limits,
} from '../core/limits.ts';

/**
 * The rules in src/core/limits.ts, run as Lua inside Redis so every worker shares one breaker and one bucket
 * per endpoint and no two workers act on a stale copy. Time comes from Redis, so worker clocks don't matter.
 * test/limits.contract.test.ts runs the same cases against this and MemoryLimits.
 */

const NOW = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

const STATE = `
local function state(open, open_until, now)
  if open ~= 1 then return 'closed' end
  if now < open_until then return 'open' end
  return 'half_open'
end
`;

/** ARGV: threshold, probe lease ms. */
const ADMIT = `${NOW}
if tonumber(ARGV[1]) == 0 then return 'closed' end
local b = redis.call('HMGET', KEYS[1], 'open', 'open_until', 'probe_until')
if b[1] ~= '1' then return 'closed' end
if now < tonumber(b[2] or 0) or now < tonumber(b[3] or 0) then return 'open' end
redis.call('HSET', KEYS[1], 'probe_until', now + tonumber(ARGV[2]))
return 'probe'
`;

/** ARGV: ok (1/0), probe (1/0), threshold, open ms, max open ms. Returns {before, after}. */
const RECORD = `${NOW}${STATE}
local h = redis.call('HMGET', KEYS[1], 'open', 'failures', 'open_until', 'trips')
local open = tonumber(h[1] or 0)
local failures = tonumber(h[2] or 0)
local open_until = tonumber(h[3] or 0)
local trips = tonumber(h[4] or 0)
local before = state(open, open_until, now)
if ARGV[1] == '1' then
  redis.call('DEL', KEYS[1])
  return {before, 'closed'}
end
failures = failures + 1
local threshold = tonumber(ARGV[3])
local reopen = false
if threshold > 0 then
  if open == 1 then
    if ARGV[2] == '1' then
      trips = trips + 1
      reopen = true
    end
  elseif failures >= threshold then
    open = 1
    trips = 1
    reopen = true
  end
end
if reopen then
  open_until = now + math.floor(math.min(tonumber(ARGV[5]), tonumber(ARGV[4]) * 2 ^ (trips - 1)))
  redis.call('HSET', KEYS[1], 'open', open, 'failures', failures, 'open_until', open_until,
    'trips', trips, 'probe_until', 0)
else
  redis.call('HSET', KEYS[1], 'failures', failures)
end
redis.call('PEXPIRE', KEYS[1], 86400000)
return {before, state(open, open_until, now)}
`;

const RELEASE = `
if redis.call('EXISTS', KEYS[1]) == 1 then redis.call('HSET', KEYS[1], 'probe_until', 0) end
return 0
`;

/** ARGV: want, per second. Returns the tokens granted. */
const TAKE = `${NOW}
local rate = tonumber(ARGV[2])
local burst = math.max(1, rate)
local b = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = tonumber(b[1])
local at = tonumber(b[2])
if tokens == nil then
  tokens = burst
  at = now
end
tokens = math.min(burst, tokens + (now - at) * rate / 1000)
local granted = math.max(0, math.min(tonumber(ARGV[1]), math.floor(tokens)))
tokens = tokens - granted
redis.call('HSET', KEYS[1], 'tokens', tokens, 'at', now)
redis.call('PEXPIRE', KEYS[1], 60000)
return granted
`;

/** ARGV: count, per second. */
const REFUND = `
local b = redis.call('HMGET', KEYS[1], 'tokens')
if b[1] == false then return 0 end
redis.call('HSET', KEYS[1], 'tokens', math.min(math.max(1, tonumber(ARGV[2])), tonumber(b[1]) + tonumber(ARGV[1])))
return 0
`;

/** Returns {now, open, failures, open_until} for each key. */
const SNAPSHOT = `${NOW}
local out = {now}
for i, key in ipairs(KEYS) do
  local h = redis.call('HMGET', key, 'open', 'failures', 'open_until')
  table.insert(out, tonumber(h[1] or 0))
  table.insert(out, tonumber(h[2] or 0))
  table.insert(out, tonumber(h[3] or 0))
end
return out
`;

const newClient = (url: string) => createClient({ url });
type Client = ReturnType<typeof newClient>;

const breakerKey = (id: string) => `wd:breaker:${id}`;
const bucketKey = (id: string) => `wd:bucket:${id}`;

export class RedisLimits implements Limits {
  private readonly client: Client;
  private readonly options: BreakerOptions;
  private readonly shas = new Map<string, string>();

  private constructor(client: Client, options: BreakerOptions) {
    this.client = client;
    this.options = options;
  }

  static async connect(url: string, options: BreakerOptions): Promise<RedisLimits> {
    const client = newClient(url);
    // Without a listener, a dropped connection would crash the process; the client reconnects by itself.
    client.on('error', () => undefined);
    await client.connect();
    return new RedisLimits(client, options);
  }

  /** EVALSHA, falling back to EVAL the first time Redis hasn't seen the script. */
  private async run(script: string, keys: string[], args: (string | number)[]): Promise<unknown> {
    let sha = this.shas.get(script);
    if (sha === undefined) {
      sha = createHash('sha1').update(script).digest('hex');
      this.shas.set(script, sha);
    }
    const options = { keys, arguments: args.map(String) };
    try {
      return await this.client.evalSha(sha, options);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('NOSCRIPT')) throw error;
      return this.client.eval(script, options);
    }
  }

  async admit(id: string): Promise<Admission> {
    const { threshold, probeLeaseMs } = this.options;
    return (await this.run(ADMIT, [breakerKey(id)], [threshold, probeLeaseMs])) as Admission;
  }

  async record(id: string, ok: boolean, probe: boolean): Promise<BreakerState | undefined> {
    const { threshold, openMs, maxOpenMs } = this.options;
    const [before, after] = (await this.run(
      RECORD,
      [breakerKey(id)],
      [ok ? 1 : 0, probe ? 1 : 0, threshold, openMs, maxOpenMs],
    )) as [BreakerState, BreakerState];
    return before === after ? undefined : after;
  }

  async releaseProbe(id: string): Promise<void> {
    await this.run(RELEASE, [breakerKey(id)], []);
  }

  async take(id: string, want: number, perSecond: number): Promise<number> {
    return (await this.run(TAKE, [bucketKey(id)], [want, perSecond])) as number;
  }

  async refund(id: string, count: number, perSecond: number): Promise<void> {
    if (count > 0) await this.run(REFUND, [bucketKey(id)], [count, perSecond]);
  }

  async snapshot(ids: readonly string[]): Promise<Map<string, BreakerSnapshot>> {
    const result = new Map<string, BreakerSnapshot>();
    if (ids.length === 0) return result;
    const [now = 0, ...rows] = (await this.run(SNAPSHOT, ids.map(breakerKey), [])) as number[];
    ids.forEach((id, i) => {
      const open = rows[i * 3] === 1;
      const openUntil = rows[i * 3 + 2] ?? 0;
      result.set(id, {
        state: !open ? 'closed' : now < openUntil ? 'open' : 'half_open',
        failures: rows[i * 3 + 1] ?? 0,
        openUntil: open ? openUntil : 0,
      });
    });
    return result;
  }

  async ping(): Promise<void> {
    await this.client.ping();
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
