import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, redact } from '../../src/config.ts';
import { Sealer } from '../../src/core/sealing.ts';
import { checkUrl, isPrivateAddress } from '../../src/core/targets.ts';
import { isAuthorized } from '../../src/http/auth.ts';

describe('targets', () => {
  it('knows private, loopback and link-local addresses', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    for (const address of [
      '8.8.8.8',
      '1.1.1.1',
      '2606:4700:4700::1111',
      '::ffff:8.8.8.8',
      'example.com',
    ]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  it('checks URLs before they are saved', () => {
    expect(checkUrl('https://example.com/hook', false).host).toBe('example.com');
    expect(() => checkUrl('ftp://example.com', false)).toThrow(/http or https/);
    expect(() => checkUrl('not a url', false)).toThrow(/valid URL/);
    expect(() => checkUrl('https://user:pw@example.com', false)).toThrow(/credentials/);
    expect(() => checkUrl('http://localhost:4000', false)).toThrow(/private/);
    expect(() => checkUrl('http://api.localhost', false)).toThrow(/private/);
    expect(() => checkUrl('http://[::1]:4000', false)).toThrow(/private/);
    expect(() => checkUrl('http://169.254.169.254/latest', false)).toThrow(/private/);
    expect(checkUrl('http://localhost:4000', true).port).toBe('4000');
  });
});

describe('sealing', () => {
  it('opens what it sealed, and nothing else', () => {
    const sealer = new Sealer('one-secret-key-for-tests');
    const sealed = sealer.seal('whsec_abc');
    expect(sealed.toString('utf8')).not.toContain('whsec_abc');
    expect(sealer.open(sealed)).toBe('whsec_abc');
    expect(sealer.seal('whsec_abc').equals(sealed)).toBe(false);

    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] = (tampered.at(-1) ?? 0) ^ 1;
    expect(() => sealer.open(tampered)).toThrow();
    expect(() => new Sealer('another-key-entirely').open(sealed)).toThrow();
  });
});

describe('auth', () => {
  const token = 'a-long-operator-token';
  const basic = (user: string, password: string) =>
    `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

  it('accepts the token as a bearer or as a Basic password', () => {
    expect(isAuthorized(`Bearer ${token}`, token)).toBe(true);
    expect(isAuthorized(`bearer ${token}`, token)).toBe(true);
    expect(isAuthorized(basic('anyone', token), token)).toBe(true);
  });

  it('rejects anything else', () => {
    expect(isAuthorized(undefined, token)).toBe(false);
    expect(isAuthorized('Bearer', token)).toBe(false);
    expect(isAuthorized('Bearer wrong', token)).toBe(false);
    expect(isAuthorized(`Token ${token}`, token)).toBe(false);
    expect(isAuthorized(basic('admin', 'wrong'), token)).toBe(false);
    expect(isAuthorized(`Basic ${Buffer.from('no-colon').toString('base64')}`, token)).toBe(false);
  });
});

describe('config', () => {
  const required = {
    DATABASE_URL: 'postgres://app:secret@localhost:5433/app',
    API_TOKEN: 'a-long-operator-token',
    SECRET_KEY: 'a-long-sealing-key',
  };

  it('has working defaults', () => {
    const config = loadConfig(required);
    expect(config.ROLE).toBe('all');
    expect(config.MAX_ATTEMPTS).toBe(12);
    expect(config.ALLOW_PRIVATE_NETWORKS).toBe(false);
    expect(config.REDIS_URL).toBeUndefined();
    expect(
      loadConfig({ ...required, REDIS_URL: '', ALLOW_PRIVATE_NETWORKS: '1' })
        .ALLOW_PRIVATE_NETWORKS,
    ).toBe(true);
  });

  it('lists every problem at once', () => {
    let error: unknown;
    try {
      loadConfig({ DATABASE_URL: 'mysql://x', API_TOKEN: 'short', ROLE: 'boss' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as Error).message;
    for (const name of ['DATABASE_URL', 'API_TOKEN', 'SECRET_KEY', 'ROLE'])
      expect(message).toContain(name);
  });

  it('hides secrets when printed', () => {
    const shown = redact(loadConfig({ ...required, REDIS_URL: 'redis://:pw@redis:6379' }));
    expect(JSON.stringify(shown)).not.toMatch(
      /secret@|:pw@|a-long-operator-token|a-long-sealing-key/,
    );
    expect(shown['DATABASE_URL']).toBe('postgres://app:***@localhost:5433/app');
  });
});
