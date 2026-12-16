import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { type Kysely, sql } from 'kysely';

/** migrations/ at the project root, from both src/db and dist/db. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

/** Any fixed number; it only has to be the same for every instance of this service. */
const LOCK_ID = 727_001;

/**
 * Applies pending `NNN_name.sql` files in name order, each in its own transaction, and records them in
 * `schema_migrations`. An advisory lock makes it safe to run from several instances at once: the others wait,
 * then find nothing left to do. Returns the files applied by this call.
 */
export async function migrate<DB>(db: Kysely<DB>, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  const files = (await readdir(dir)).filter((file) => /^\d+_[\w-]+\.sql$/.test(file)).sort();

  return db.connection().execute(async (conn) => {
    await sql`select pg_advisory_lock(${LOCK_ID})`.execute(conn);
    try {
      await sql`
        create table if not exists schema_migrations (
          name       text primary key,
          applied_at timestamptz not null default now()
        )`.execute(conn);
      const done = await sql<{ name: string }>`select name from schema_migrations`.execute(conn);
      const applied = new Set(done.rows.map((row) => row.name));

      const ran: string[] = [];
      for (const file of files) {
        if (applied.has(file)) continue;
        const text = await readFile(`${dir}/${file}`, 'utf8');
        await conn.transaction().execute(async (trx) => {
          await sql.raw(text).execute(trx);
          await sql`insert into schema_migrations (name) values (${file})`.execute(trx);
        });
        ran.push(file);
      }
      return ran;
    } finally {
      await sql`select pg_advisory_unlock(${LOCK_ID})`.execute(conn);
    }
  });
}
