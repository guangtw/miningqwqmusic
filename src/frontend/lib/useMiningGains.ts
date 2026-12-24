import { useEffect, useState } from 'react';
import { audioTime } from '../player/player';

export type GainRow = (number | null)[];
type Scale = { center: number; spread: number };
type Frame = { tick: number; row?: GainRow; failed?: boolean; scale?: Scale };
type Batch = { start: number; rows: GainRow[]; end: boolean };

function validBatch(value: Batch, start: number) {
  return value?.start === start && typeof value.end === 'boolean' && Array.isArray(value.rows) && value.rows.length <= 150 &&
    value.rows.every(row => Array.isArray(row) && row.length === 60 && row.every(v => v === null || Number.isFinite(v)));
}

// One shared zoom for the pair. Follow the middle half of the measured levels
// slowly so a single drum hit or a quiet treble band can't move the whole plot.
function scaleFor(row: GainRow, previous?: Scale): Scale | undefined {
  const levels = row.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (!levels.length) return previous;
  const quantile = (q: number) => levels[Math.floor(levels.length * q)];
  const center = quantile(.5);
  const spread = Math.max(4, (quantile(.75) - quantile(.25)) * .36);
  return previous ? {
    center: previous.center * .85 + center * .15,
    spread: previous.spread * .85 + spread * .15,
  } : { center, spread };
}

// Derive the index from the decoder, never from elapsed wall time. Keep only
// the samples requested while the dialog is open (at most 20 minutes).
export function useMiningGains(url: string, active: boolean) {
  const [frame, setFrame] = useState<Frame>({ tick: -1 });
  useEffect(() => {
    if (!active) return;
    const rows = new Map<number, GainRow>();
    let end = Infinity;
    let pending: AbortController | undefined;
    let requested = -1;
    let last: Frame = { tick: -1 };
    let retryAt = 0;
    let failures = 0;
    const read = async (start: number) => {
      const request = new AbortController();
      pending = request;
      requested = start;
      const timeout = window.setTimeout(() => request.abort(), 6000);
      try {
        const response = await fetch(url + '?start=' + start, {
          signal: request.signal, credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
        });
        if (!response.ok) throw Error();
        const batch: Batch = await response.json();
        if (!validBatch(batch, start) || !batch.rows.length) throw Error();
        batch.rows.forEach((row, i) => rows.set(start + i, row));
        if (batch.end) end = start + batch.rows.length;
        failures = 0;
        retryAt = Date.now() + 1000;
      } catch {
        if (pending !== request) return;
        failures++;
        retryAt = Date.now() + Math.min(15000, 1000 * 2 ** failures);
      } finally {
        clearTimeout(timeout);
        if (pending === request) pending = undefined;
      }
    };
    const sample = () => {
      if (document.hidden) return;
      const tick = Math.max(0, Math.floor(audioTime() / 100));
      const row = rows.get(tick);
      // A seek can jump outside a pending request. Do not display the old row.
      if (!row && pending && (tick < requested || tick >= requested + 150)) {
        pending.abort();
        pending = undefined;
      }
      const failed = !row && failures >= 2;
      if (tick !== last.tick || row !== last.row || failed !== last.failed) {
        const scale = row && scaleFor(row, Math.abs(tick - last.tick) <= 2 ? last.scale : undefined);
        last = { tick, row, failed, scale };
        setFrame(last);
      }
      if (pending || tick >= end || Date.now() < retryAt) return;
      let start = tick;
      while (start < tick + 20 && rows.has(start)) start++;
      if (start < tick + 20 && start < end) void read(start);
    };
    const timer = window.setInterval(sample, 50);
    return () => {
      clearInterval(timer);
      pending?.abort();
      pending = undefined;
    };
  }, [url, active]);
  return frame;
}
