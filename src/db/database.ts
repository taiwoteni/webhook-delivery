import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

/**
 * Queries are written as SQL (src/db/store.ts), so Kysely is used for connections and transactions and its
 * table types stay empty. bigint columns and counts come back as numbers: sequence numbers and counts stay far
 * below 2^53.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type Database = {};
export type Db = Kysely<Database>;

// A per-pool override, so other pg users in the process keep the default parsers.
const types = new pg.TypeOverrides();
types.setTypeParser(pg.types.builtins.INT8, (value: string) => Number(value));

export function createPool(url: string, max = 20): pg.Pool {
  return new pg.Pool({ connectionString: url, max, types });
}

export function createDatabase(url: string, max?: number): Db {
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool: createPool(url, max) }) });
}
