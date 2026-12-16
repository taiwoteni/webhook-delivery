import { lookup as dnsLookup, type LookupAllOptions } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { isIP } from 'node:net';
import { parseRetryAfter } from '../core/retry.ts';
import { isPrivateAddress } from '../core/targets.ts';

export interface SendRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface SendResult {
  ok: boolean;
  statusCode?: number;
  /** Network errors, timeouts and blocked addresses. Unset when the receiver answered. */
  error?: string;
  durationMs: number;
  retryAfterMs?: number;
  /** The start of the response body, for the delivery log. */
  excerpt?: string;
}

export type Send = (request: SendRequest) => Promise<SendResult>;

const EXCERPT_BYTES = 1024;

/**
 * Makes the HTTP POST for one attempt. Redirects are not followed (a 3xx is a failure), the whole exchange
 * has one deadline, and only the first kilobyte of the response is read. Connections are kept alive per
 * origin. Unless private networks are allowed, the address DNS returns is checked before connecting.
 */
export function createSender({
  timeoutMs,
  allowPrivateNetworks,
  userAgent = 'webhook-delivery/0.1',
}: {
  timeoutMs: number;
  allowPrivateNetworks: boolean;
  userAgent?: string;
}): { send: Send; close: () => void } {
  const lookup: LookupFunction = (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true } as LookupAllOptions, (error, addresses) => {
      if (error) {
        callback(error, '', 0);
        return;
      }
      const list = addresses;
      const allowed = allowPrivateNetworks
        ? list
        : list.filter((a) => !isPrivateAddress(a.address));
      const first = allowed[0];
      if (first === undefined) {
        callback(blockedError(hostname), '', 0);
        return;
      }
      if (options.all) callback(null, allowed);
      else callback(null, first.address, first.family);
    });
  };

  const agentOptions = { keepAlive: true, lookup };
  const agents = { http: new http.Agent(agentOptions), https: new https.Agent(agentOptions) };

  const send: Send = ({ url, headers, body }) => {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const target = new URL(url);
    const host = target.hostname.replace(/^\[|\]$/g, '');

    // A literal address skips DNS, so check it here.
    if (!allowPrivateNetworks && isIP(host) !== 0 && isPrivateAddress(host)) {
      return Promise.resolve({ ok: false, error: blockedError(host).message, durationMs: 0 });
    }

    return new Promise<SendResult>((resolve) => {
      let settled = false;
      const finish = (result: Omit<SendResult, 'durationMs'>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ...result, durationMs: elapsed() });
      };

      const isHttps = target.protocol === 'https:';
      const request = (isHttps ? https : http).request(target, {
        method: 'POST',
        agent: isHttps ? agents.https : agents.http,
        headers: {
          ...headers,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'user-agent': userAgent,
        },
      });

      const timer = setTimeout(() => {
        request.destroy();
        finish({ ok: false, error: `timed out after ${timeoutMs} ms` });
      }, timeoutMs);

      request.on('error', (error) => {
        finish({ ok: false, error: error.message });
      });
      request.on('response', (response) => {
        const statusCode = response.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let size = 0;
        const done = () => {
          const excerpt = Buffer.concat(chunks).subarray(0, EXCERPT_BYTES).toString('utf8');
          const retryAfterMs = parseRetryAfter(header(response.headers['retry-after']));
          finish({
            ok: statusCode >= 200 && statusCode < 300,
            statusCode,
            ...(excerpt === '' ? {} : { excerpt }),
            ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          });
        };
        response.on('data', (chunk: Buffer) => {
          if (size >= EXCERPT_BYTES) return;
          chunks.push(chunk);
          size += chunk.length;
          // Enough for the log: stop reading, and don't reuse a socket with unread data.
          if (size >= EXCERPT_BYTES) {
            done();
            response.destroy();
          }
        });
        response.on('end', done);
        response.on('error', done);
      });
      request.end(body);
    });
  };

  return {
    send,
    close: () => {
      agents.http.destroy();
      agents.https.destroy();
    },
  };
}

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function blockedError(host: string): Error {
  return new Error(`blocked: ${host} resolves to a private or loopback address`);
}
