import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import type { TestProject } from 'vitest/node';

/**
 * One Postgres and one Redis for the whole run, the same versions as Compose. Needs Docker. Each test file
 * makes its own database (test/helpers.ts), so files can run in parallel.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const [postgres, redis] = await Promise.all([
    new PostgreSqlContainer('postgres:18.7-alpine').start(),
    new RedisContainer('redis:8.12.2-alpine').start(),
  ]);
  project.provide('postgresUrl', postgres.getConnectionUri());
  project.provide('redisUrl', redis.getConnectionUrl());
  return async () => {
    await Promise.all([postgres.stop(), redis.stop()]);
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
    redisUrl: string;
  }
}
