import { sql } from 'kysely';
import pg from 'pg';
import type { BreakerState } from '../core/limits.ts';
import type { Outcome } from '../core/retry.ts';
import type { Db } from '../db/database.ts';

/**
 * The dashboard's live feed. Workers publish what happened; the API process streams it to browsers. They may
 * be different processes, so items travel through Postgres NOTIFY, batched (a payload holds under 8000 bytes).
 * The feed is for watching, not for accounting: under heavy load items are dropped, and the dashboard says how
 * many. The delivery log in Postgres is the record.
 */

export type FeedItem =
  | {
      kind: 'attempt';
      delivery_id: string;
      event_id: string;
      endpoint_id: string;
      attempt: number;
      outcome: Outcome;
      status_code: number | null;
      error: string | null;
      duration_ms: number;
      at: string;
    }
  | { kind: 'breaker'; endpoint_id: string; state: BreakerState; at: string }
  | { kind: 'dropped'; count: number; at: string };

export const DUE_CHANNEL = 'webhook_due';
export const FEED_CHANNEL = 'webhook_feed';

const MAX_PAYLOAD = 7500;
const MAX_NOTIFIES_PER_FLUSH = 4;

/** In-process fan-out to the browsers connected to this API process. */
export class Feed {
  private readonly listeners = new Set<(item: FeedItem) => void>();

  subscribe(listener: (item: FeedItem) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get size(): number {
    return this.listeners.size;
  }

  publish(item: FeedItem): void {
    for (const listener of this.listeners) listener(item);
  }
}

/** The worker side: buffers items and sends them as a few NOTIFYs every `intervalMs`. */
export class FeedNotifier {
  private buffer: FeedItem[] = [];
  private dropped = 0;
  private readonly timer: NodeJS.Timeout;
  private readonly db: Db;

  constructor(db: Db, intervalMs = 250) {
    this.db = db;
    this.timer = setInterval(() => void this.flush().catch(() => undefined), intervalMs);
    this.timer.unref();
  }

  publish(item: FeedItem): void {
    // Bounded, so a flood can't grow memory between flushes.
    if (this.buffer.length >= 200) this.dropped += 1;
    else this.buffer.push(item);
  }

  async flush(): Promise<void> {
    const items = this.buffer;
    this.buffer = [];
    if (this.dropped > 0) {
      items.push({ kind: 'dropped', count: this.dropped, at: new Date().toISOString() });
      this.dropped = 0;
    }
    let batch: string[] = [];
    let size = 2;
    let sent = 0;
    const send = async () => {
      if (batch.length === 0) return;
      await sql`select pg_notify(${FEED_CHANNEL}, ${`[${batch.join(',')}]`})`.execute(this.db);
      sent += 1;
      batch = [];
      size = 2;
    };
    for (const [i, item] of items.entries()) {
      const json = JSON.stringify(item);
      if (size + json.length + 1 > MAX_PAYLOAD) {
        if (sent + 1 >= MAX_NOTIFIES_PER_FLUSH) {
          this.dropped += items.length - i;
          break;
        }
        await send();
      }
      batch.push(json);
      size += json.length + 1;
    }
    await send();
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
  }
}

/**
 * One dedicated connection per process for LISTEN (a pooled connection can't hold it). Reconnects after a
 * dropped connection; workers keep polling meanwhile, so nothing is missed, only delayed.
 */
export class Listener {
  private client: pg.Client | undefined;
  private closed = false;
  private readonly handlers = new Map<string, (payload: string) => void>();
  private readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  on(channel: string, handler: (payload: string) => void): this {
    this.handlers.set(channel, handler);
    return this;
  }

  async start(): Promise<void> {
    const client = new pg.Client({ connectionString: this.url });
    client.on('notification', (message) =>
      this.handlers.get(message.channel)?.(message.payload ?? ''),
    );
    client.on('error', () => {
      void client.end().catch(() => undefined);
      this.reconnect();
    });
    await client.connect();
    for (const channel of this.handlers.keys()) {
      await client.query(`listen ${pg.escapeIdentifier(channel)}`);
    }
    this.client = client;
  }

  private reconnect(): void {
    if (this.closed) return;
    setTimeout(() => {
      this.start().catch(() => {
        this.reconnect();
      });
    }, 1000).unref();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.client?.end().catch(() => undefined);
  }
}

/** Parses one NOTIFY payload from FeedNotifier. */
export function parseFeedPayload(payload: string): FeedItem[] {
  try {
    const parsed: unknown = JSON.parse(payload);
    return Array.isArray(parsed) ? (parsed as FeedItem[]) : [];
  } catch {
    return [];
  }
}
