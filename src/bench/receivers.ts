import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { verify } from '../core/signing.ts';

/**
 * Benchmark receivers, run in their own process (forked by bench/main.ts) so their work doesn't slow the
 * service being measured. Each checks the signature and records when the event arrived, measured from the
 * moment the producer sent it (`data.sent_at`, the same machine clock).
 */

export type Behaviour = 'healthy' | 'failing' | 'hanging';

export interface Arrival {
  receiver: number;
  id: string;
  sentAt: number;
  latencyMs: number;
  signed: boolean;
}

export type ToReceivers =
  | { kind: 'start'; behaviours: Behaviour[] }
  | { kind: 'secrets'; secrets: string[] }
  | { kind: 'report' };

export type FromReceivers =
  | { kind: 'ports'; ports: number[] }
  | { kind: 'ready' }
  | { kind: 'report'; arrivals: Arrival[]; requests: number[] };

const arrivals: Arrival[] = [];
let secrets: string[] = [];
let requests: number[] = [];

function serve(index: number, behaviour: Behaviour): Promise<number> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests[index] = (requests[index] ?? 0) + 1;
      if (behaviour === 'hanging') return; // never answers; the sender's timeout ends it
      if (behaviour === 'failing') {
        res.writeHead(500).end('failing on purpose');
        return;
      }
      const body = Buffer.concat(chunks).toString('utf8');
      let signed = true;
      try {
        verify(secrets[index] ?? '', req.headers, body);
      } catch {
        signed = false;
      }
      const parsed = JSON.parse(body) as { data: { sent_at: number } };
      arrivals.push({
        receiver: index,
        id: String(req.headers['webhook-id']),
        sentAt: parsed.data.sent_at,
        latencyMs: Date.now() - parsed.data.sent_at,
        signed,
      });
      // A quick, realistic handler: 5 to 25 ms.
      setTimeout(() => res.writeHead(200).end('ok'), 5 + Math.random() * 20);
    });
  });
  server.keepAliveTimeout = 60_000;
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

const send = (message: FromReceivers) => process.send?.(message);

process.on('message', (message: ToReceivers) => {
  if (message.kind === 'start') {
    requests = message.behaviours.map(() => 0);
    void Promise.all(message.behaviours.map((b, i) => serve(i, b))).then((ports) => {
      send({ kind: 'ports', ports });
    });
  } else if (message.kind === 'secrets') {
    secrets = message.secrets;
    send({ kind: 'ready' });
  } else {
    send({ kind: 'report', arrivals, requests });
  }
});
