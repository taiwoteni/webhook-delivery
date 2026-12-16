import { describe, expect, it } from 'vitest';
import { generateSecret, secretKey, sign, signedHeaders, verify } from '../../src/core/signing.ts';

describe('Standard Webhooks signing', () => {
  it('matches the example in the Standard Webhooks spec', () => {
    // From the specification's worked example, so a receiver using any spec library accepts our signatures.
    const signature = sign(
      'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
      'msg_p5jXN8AQM9LWM0D4loKWxJek',
      1614265330,
      '{"test": 2432232314}',
    );
    expect(signature).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('makes secrets in the spec format', () => {
    const secret = generateSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]+=*$/);
    expect(secretKey(secret)).toHaveLength(32);
    expect(() => secretKey('nope')).toThrow(/whsec_/);
    expect(() => secretKey('whsec_c2hvcnQ=')).toThrow(/24 bytes/);
  });

  it('verifies what it signs, with every active secret', () => {
    const oldSecret = generateSecret();
    const newSecret = generateSecret();
    const now = new Date('2026-12-15T12:00:00Z');
    const body = '{"type":"order.paid"}';
    const headers = signedHeaders([newSecret, oldSecret], 'evt_1', body, now);

    expect(headers['webhook-timestamp']).toBe(String(now.getTime() / 1000));
    expect(headers['webhook-signature'].split(' ')).toHaveLength(2);
    // A receiver that still has the old secret and one that has the new both accept it.
    expect(() => {
      verify(oldSecret, { ...headers }, body, { now });
    }).not.toThrow();
    expect(() => {
      verify(newSecret, { ...headers }, body, { now });
    }).not.toThrow();
  });

  it('rejects a changed body, a wrong secret, a stale timestamp and missing headers', () => {
    const secret = generateSecret();
    const now = new Date('2026-12-15T12:00:00Z');
    const headers = { ...signedHeaders([secret], 'evt_1', '{"a":1}', now) };

    expect(() => {
      verify(secret, headers, '{"a":2}', { now });
    }).toThrow(/No matching signature/);
    expect(() => {
      verify(generateSecret(), headers, '{"a":1}', { now });
    }).toThrow(/No matching signature/);
    const later = new Date(now.getTime() + 301_000);
    expect(() => {
      verify(secret, headers, '{"a":1}', { now: later });
    }).toThrow(/tolerance/);
    expect(() => {
      verify(secret, { ...headers, 'webhook-id': undefined }, '{"a":1}', { now });
    }).toThrow(/Missing webhook-id/);
    expect(() => {
      verify(secret, { ...headers, 'webhook-timestamp': 'soon' }, '{"a":1}', { now });
    }).toThrow(/Bad webhook-timestamp/);
    expect(() => {
      verify(secret, { ...headers, 'webhook-signature': 'v2,abc v1' }, '{"a":1}', { now });
    }).toThrow(/No matching signature/);
  });

  it('needs a secret to sign with', () => {
    expect(() => signedHeaders([], 'evt_1', '{}')).toThrow(/at least one/);
  });
});
