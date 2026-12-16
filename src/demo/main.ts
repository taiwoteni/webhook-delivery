import http from 'node:http';
import { verify } from '../core/signing.ts';

/**
 * The Compose demo: four receivers that behave differently, and a producer that sends a few events a second, so
 * the dashboard has something to show from a clean clone. The receivers check every signature with the secrets
 * the API returned, and count duplicates by webhook-id.
 *
 *   healthy  answers 200 within 80 ms
 *   flaky    answers 500 to about a third of requests
 *   slow     takes 3 to 14 seconds, so some requests hit the 10-second timeout
 *   down     always answers 503, so its circuit opens and its deliveries end in the dead-letter queue
 */

const API = process.env['API_URL'] ?? 'http://app:3000';
const TOKEN = process.env['API_TOKEN'] ?? '';
const HOST = process.env['DEMO_HOST'] ?? 'demo';
const PORT = Number(process.env['DEMO_PORT'] ?? 4000);
const RATE = Number(process.env['DEMO_EVENTS_PER_SECOND'] ?? 3);

type Name = 'healthy' | 'flaky' | 'slow' | 'down';
const NAMES: Name[] = ['healthy', 'flaky', 'slow', 'down'];

const behaviour: Record<Name, () => { status: number; delayMs: number }> = {
  healthy: () => ({ status: 200, delayMs: 10 + Math.random() * 70 }),
  flaky: () => ({ status: Math.random() < 0.35 ? 500 : 200, delayMs: 20 + Math.random() * 60 }),
  slow: () => ({ status: 200, delayMs: 3000 + Math.random() * 11_000 }),
  down: () => ({ status: 503, delayMs: 5 }),
};

const secrets = new Map<Name, string>();
const seen = new Map<Name, Set<string>>(NAMES.map((name) => [name, new Set()]));
const counts = new Map<Name, { received: number; badSignature: number; duplicate: number }>(
  NAMES.map((name) => [name, { received: 0, badSignature: 0, duplicate: 0 }]),
);

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(API + path, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
  });
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path}: ${response.status}`);
  return (await response.json()) as T;
}

/** Registers the demo endpoints, or takes a fresh secret for ones registered by an earlier run. */
async function register(): Promise<void> {
  const existing = await api<{ id: string; description: string }[]>('/api/endpoints');
  for (const name of NAMES) {
    const description = `demo: ${name}`;
    const found = existing.find((e) => e.description === description);
    if (found) {
      const { secret } = await api<{ secret: string }>(`/api/endpoints/${found.id}/secret/rotate`, {
        method: 'POST',
      });
      secrets.set(name, secret);
    } else {
      const created = await api<{ secret: string }>('/api/endpoints', {
        method: 'POST',
        body: JSON.stringify({ url: `http://${HOST}:${PORT}/${name}`, description }),
      });
      secrets.set(name, created.secret);
    }
  }
}

function receive(): http.Server {
  return http.createServer((req, res) => {
    const name = (req.url ?? '').slice(1) as Name;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const secret = secrets.get(name);
      const count = counts.get(name);
      if (secret === undefined || count === undefined) {
        res.writeHead(404).end();
        return;
      }
      count.received += 1;
      try {
        verify(secret, req.headers, Buffer.concat(chunks).toString('utf8'));
      } catch {
        count.badSignature += 1;
      }
      const id = String(req.headers['webhook-id']);
      const ids = seen.get(name);
      if (ids?.has(id)) count.duplicate += 1;
      ids?.add(id);

      const { status, delayMs } = behaviour[name]();
      const timer = setTimeout(() => {
        if (!res.destroyed) res.writeHead(status).end(status < 300 ? 'ok' : 'unavailable');
      }, delayMs);
      res.on('close', () => {
        clearTimeout(timer);
      });
    });
  });
}

function produce(): void {
  let n = 0;
  const types = ['order.created', 'order.paid', 'user.signed_up'];
  setInterval(() => {
    n += 1;
    const order = `order_${n % 25}`;
    void api('/api/events', {
      method: 'POST',
      body: JSON.stringify({
        type: types[n % types.length],
        data: { order, amount: 500 + (n % 40) * 25, n },
        ordering_key: order,
      }),
    }).catch((error: unknown) => {
      console.error('send failed:', error instanceof Error ? error.message : error);
    });
  }, 1000 / RATE);
}

async function waitForApi(): Promise<void> {
  for (;;) {
    try {
      const response = await fetch(`${API}/health/ready`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

await new Promise<void>((resolve) => receive().listen(PORT, '0.0.0.0', resolve));
await waitForApi();
await register();
produce();
console.log(`demo: ${NAMES.length} receivers on :${PORT}, sending ${RATE} events a second`);

setInterval(() => {
  const line = NAMES.map((name) => {
    const c = counts.get(name);
    return `${name} ${c?.received ?? 0} (bad signatures ${c?.badSignature ?? 0}, repeats ${c?.duplicate ?? 0})`;
  }).join(' · ');
  console.log(`received: ${line}`);
}, 15_000);
