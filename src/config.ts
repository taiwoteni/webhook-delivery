import { z } from 'zod';

/** Treats an empty variable (as Compose passes for an unset `${VAR:-}`) as not set. */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

const int = (min: number, fallback: number) => z.coerce.number().int().min(min).default(fallback);
const flag = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .default(fallback ? 'true' : 'false')
    .transform((value) => value === 'true' || value === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  /** The queue, the delivery log and the endpoints all live here. */
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  /** Rate limits and circuit breakers shared by every worker. Unset: kept in memory, one process only. */
  REDIS_URL: optional(z.url({ protocol: /^rediss?$/ })),

  /** Bearer token for the API (or the password for Basic auth, which the dashboard uses). */
  API_TOKEN: z.string().min(16, 'API_TOKEN must be at least 16 characters'),
  /** Seals endpoint signing secrets at rest. Changing it makes stored secrets unreadable. */
  SECRET_KEY: z.string().min(16, 'SECRET_KEY must be at least 16 characters'),

  /** all: API and worker in one process; api or worker to run them apart. */
  ROLE: z.enum(['all', 'api', 'worker']).default('all'),
  /** Requests one worker process keeps open at once, across all endpoints. */
  WORKER_CONCURRENCY: int(1, 64),
  /** Per endpoint, across all workers, unless the endpoint sets its own. */
  DEFAULT_MAX_IN_FLIGHT: int(1, 8),
  /** Requests per second per endpoint, unless the endpoint sets its own. */
  DEFAULT_RATE_LIMIT: int(1, 50),
  REQUEST_TIMEOUT_MS: int(100, 10_000),
  /** Attempts before a delivery moves to the dead-letter queue. */
  MAX_ATTEMPTS: int(1, 12),
  RETRY_BASE_MS: int(1, 5_000),
  RETRY_MAX_MS: int(1, 6 * 60 * 60 * 1000),
  /** A delivery still pending after this long is dead-lettered, even with attempts left. */
  MAX_DELIVERY_AGE_MS: int(1000, 72 * 60 * 60 * 1000),
  /** Consecutive failures that open an endpoint's circuit. 0 turns the breaker off. */
  BREAKER_FAILURE_THRESHOLD: int(0, 5),
  BREAKER_OPEN_MS: int(1, 10_000),
  BREAKER_MAX_OPEN_MS: int(1, 5 * 60 * 1000),
  /** How long the old secret stays valid after a rotation. */
  SECRET_ROTATION_OVERLAP_MS: int(0, 24 * 60 * 60 * 1000),
  /** Fallback when no wake-up arrives: how often workers look for due retries. */
  POLL_INTERVAL_MS: int(10, 500),
  /** Lets endpoints point at private and loopback addresses. Off in production. */
  ALLOW_PRIVATE_NETWORKS: flag(false),
});

export type Config = z.infer<typeof schema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** Parses and validates the environment once, at startup. Fails with every problem listed. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/** The config with secrets and URL passwords hidden, safe to print or log. */
export function redact(config: Config): Record<string, string | number | boolean | undefined> {
  const hidePassword = (value: string | undefined) => {
    if (value === undefined) return undefined;
    const url = new URL(value);
    if (url.password) url.password = '***';
    return url.toString();
  };
  return {
    ...config,
    DATABASE_URL: hidePassword(config.DATABASE_URL),
    REDIS_URL: hidePassword(config.REDIS_URL),
    API_TOKEN: '***',
    SECRET_KEY: '***',
  };
}
