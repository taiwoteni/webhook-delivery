import { describe, expect, it } from 'vitest';
import { run } from '../src/cli/main.ts';
import { freshDatabaseUrl, TOKEN } from './helpers.ts';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) },
    out,
    err,
  };
}

describe('cli', () => {
  it('prints help, and fails on an unknown command', async () => {
    const ok = capture();
    expect(await run(['help'], {}, ok.io)).toBe(0);
    expect(ok.out.join('\n')).toContain('migrate');
    const bad = capture();
    expect(await run(['launch'], {}, bad.io)).toBe(1);
    expect(bad.err.join('\n')).toContain('Unknown command: launch');
  });

  it('reports configuration problems without a stack trace', async () => {
    const result = capture();
    expect(await run(['config'], {}, result.io)).toBe(1);
    expect(result.err.join('\n')).toContain('DATABASE_URL');
  });

  it('migrates, prints the config with secrets hidden, and shows stats', async () => {
    const env = {
      DATABASE_URL: await freshDatabaseUrl(),
      API_TOKEN: TOKEN,
      SECRET_KEY: 'a-long-sealing-key',
    };
    const first = capture();
    expect(await run(['migrate'], env, first.io)).toBe(0);
    expect(first.out).toEqual(['Applied: 001_create_delivery_tables.sql']);
    const second = capture();
    await run(['migrate'], env, second.io);
    expect(second.out).toEqual(['Already up to date.']);

    const config = capture();
    await run(['config'], env, config.io);
    expect(config.out.join('\n')).not.toContain(TOKEN);

    const stats = capture();
    expect(await run(['stats'], env, stats.io)).toBe(0);
    expect(stats.out).toEqual(['No endpoints.']);
  });
});
