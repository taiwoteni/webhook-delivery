import { parseArgs } from 'node:util';
import { ConfigError, loadConfig, redact } from '../config.ts';
import { createDatabase } from '../db/database.ts';
import { migrate } from '../db/migrate.ts';
import { Store } from '../db/store.ts';

const HELP = `Usage: pnpm cli <command>

Commands:
  migrate   Apply pending SQL migrations
  config    Print the parsed configuration, secrets hidden
  stats     Each endpoint's queue and the last minute of attempts
  help      Show this message`;

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const consoleIo: Io = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

/** Runs one command and returns the process exit code. Kept free of process.exit so it can be tested. */
export async function run(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io: Io = consoleIo,
): Promise<number> {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true });
  const [command = 'help'] = positionals;

  try {
    switch (command) {
      case 'help':
        io.out(HELP);
        return 0;
      case 'config':
        io.out(JSON.stringify(redact(loadConfig(env)), null, 2));
        return 0;
      case 'migrate':
      case 'stats': {
        const db = createDatabase(loadConfig(env).DATABASE_URL, 2);
        try {
          if (command === 'migrate') {
            const applied = await migrate(db);
            io.out(applied.length ? `Applied: ${applied.join(', ')}` : 'Already up to date.');
          } else {
            const rows = await new Store(db).endpointStats();
            if (rows.length === 0) io.out('No endpoints.');
            for (const r of rows) {
              io.out(
                `${r.url}\n  pending ${r.pending}, in flight ${r.in_flight}, dead ${r.dead}; last minute: ` +
                  `${r.succeeded_1m} ok, ${r.failed_1m} failed, p50 ${r.p50_ms ?? '-'} ms`,
              );
            }
          }
        } finally {
          await db.destroy();
        }
        return 0;
      }
      default:
        io.err(`Unknown command: ${command}\n\n${HELP}`);
        return 1;
    }
  } catch (error) {
    if (error instanceof ConfigError) {
      io.err(error.message);
      return 1;
    }
    throw error;
  }
}

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2));
}
