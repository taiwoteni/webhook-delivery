import { BlockList, isIP } from 'node:net';

/**
 * Endpoint URLs come from API callers, so without a check they could make the service call its own network
 * (server-side request forgery). The check runs when an endpoint is saved and again on every connection,
 * against the address DNS actually returned, so a name that later resolves to a private address is caught.
 */

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, including cloud metadata services
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and broadcast
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  // IPv4-mapped addresses (::ffff:a.b.c.d) are checked as IPv4 in isPrivateAddress. Listing ::ffff:0:0/96
  // here would block every IPv4 address: BlockList checks IPv4 against mapped IPv6 rules too.
  ['64:ff9b::', 96], // NAT64
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/** True for loopback, private, link-local and other addresses that aren't on the public internet. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family !== 6) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1] !== undefined) return blocked.check(mapped[1], 'ipv4');
  return blocked.check(address, 'ipv6');
}

export class TargetError extends Error {
  override name = 'TargetError';
}

/**
 * Checks an endpoint URL before it is saved: http or https, no credentials, and, unless private networks are
 * allowed, not a literal private address or `localhost`. Names are checked again at connect time.
 */
export function checkUrl(raw: string, allowPrivate: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TargetError('Not a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TargetError('The URL must use http or https.');
  }
  if (url.username || url.password) throw new TargetError('The URL must not hold credentials.');
  if (!allowPrivate) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || isPrivateAddress(host)) {
      throw new TargetError('The URL points at a private or loopback address.');
    }
  }
  return url;
}
