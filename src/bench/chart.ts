import type { Result } from './main.ts';

/**
 * A small line chart as SVG, written by hand so the README needs no chart library: p99 latency to the healthy
 * receivers per second of sending, isolation on vs off. Log scale, because the two differ by orders of
 * magnitude. Each line is named at its end; the table in docs/bench.md holds the same numbers.
 */

const W = 760;
const H = 380;
const M = { top: 64, right: 128, bottom: 48, left: 64 };
const INK = '#191919';
const MUTED = '#666666';
const GRID = '#e6e6e6';
const ON = '#257de0';
const OFF = '#f47230';

const escape = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const label = (ms: number) => (ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`);

export function chart(on: Result, off: Result): string {
  const series = [
    { name: 'Isolation on', colour: ON, points: on.timeline },
    { name: 'Isolation off', colour: OFF, points: off.timeline },
  ];
  const all = series.flatMap((s) => s.points.filter((p) => Number.isFinite(p.p99) && p.p99 > 0));
  const seconds = Math.max(1, ...all.map((p) => p.second));
  // Powers of ten from just below the fastest value to just above the slowest.
  const values = all.map((p) => p.p99);
  const lo = Math.floor(Math.log10(Math.min(10, ...values)));
  const hi = Math.ceil(Math.log10(Math.max(100, ...values)));
  const ticks = Array.from({ length: hi - lo + 1 }, (_, i) => 10 ** (lo + i));

  const x = (second: number) => M.left + (second / seconds) * (W - M.left - M.right);
  const y = (ms: number) =>
    M.top + (1 - (Math.log10(Math.max(ms, 1)) - lo) / (hi - lo)) * (H - M.top - M.bottom);

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="t d" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif">`,
    `<title id="t">p99 latency to the nine healthy receivers, with one receiver that never answers</title>`,
    `<desc id="d">Per second of sending. With isolation on, p99 stays near ${label(Math.round(on.latency.p99))}; with it off, it climbs to ${label(Math.round(off.latency.p99))}.</desc>`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    `<text x="${M.left}" y="26" font-size="15" font-weight="600" fill="${INK}">p99 latency to the nine healthy receivers</text>`,
    `<text x="${M.left}" y="46" font-size="12" fill="${MUTED}">One receiver never answers (10 s timeout). Per second of sending; log scale.</text>`,
  );

  for (const tick of ticks) {
    parts.push(
      `<line x1="${M.left}" x2="${W - M.right}" y1="${y(tick).toFixed(1)}" y2="${y(tick).toFixed(1)}" stroke="${GRID}" stroke-width="1"/>`,
      `<text x="${M.left - 8}" y="${(y(tick) + 4).toFixed(1)}" font-size="11" fill="${MUTED}" text-anchor="end">${label(tick)}</text>`,
    );
  }
  for (let s = 0; s <= seconds; s += 5) {
    parts.push(
      `<text x="${x(s).toFixed(1)}" y="${H - M.bottom + 18}" font-size="11" fill="${MUTED}" text-anchor="middle">${s}</text>`,
    );
  }
  parts.push(
    `<line x1="${M.left}" x2="${W - M.right}" y1="${H - M.bottom}" y2="${H - M.bottom}" stroke="#bdbdbd" stroke-width="1"/>`,
    `<text x="${(M.left + W - M.right) / 2}" y="${H - 10}" font-size="11" fill="${MUTED}" text-anchor="middle">Second of the run the event was sent in</text>`,
  );

  for (const s of series) {
    const points = s.points.filter((p) => Number.isFinite(p.p99) && p.p99 > 0);
    if (points.length === 0) continue;
    const path = points.map(
      (p, i) => `${i === 0 ? 'M' : 'L'}${x(p.second).toFixed(1)},${y(p.p99).toFixed(1)}`,
    );
    parts.push(
      `<path d="${path.join(' ')}" fill="none" stroke="${s.colour}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`,
    );
    const last = points.at(-1);
    if (last) {
      parts.push(
        `<circle cx="${x(last.second).toFixed(1)}" cy="${y(last.p99).toFixed(1)}" r="4" fill="${s.colour}" stroke="#ffffff" stroke-width="2"/>`,
        `<text x="${(x(last.second) + 10).toFixed(1)}" y="${(y(last.p99) + 4).toFixed(1)}" font-size="12" font-weight="600" fill="${INK}">${escape(s.name)}</text>`,
      );
    }
  }
  const missing = off.expected - off.delivered;
  if (missing > 0) {
    const lastOff = off.timeline.at(-1);
    const share = Math.round((missing / off.expected) * 100);
    if (lastOff) {
      parts.push(
        `<text x="${(x(lastOff.second) + 10).toFixed(1)}" y="${(y(lastOff.p99) + 20).toFixed(1)}" font-size="11" fill="${MUTED}">` +
          `Events sent after second ${lastOff.second}: still undelivered</text>`,
        `<text x="${(x(lastOff.second) + 10).toFixed(1)}" y="${(y(lastOff.p99) + 34).toFixed(1)}" font-size="11" fill="${MUTED}">` +
          `when the run ended (${share}% of all healthy deliveries)</text>`,
      );
    }
  }
  parts.push('</svg>');
  return `${parts.join('\n')}\n`;
}
