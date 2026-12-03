import { expect, it } from 'vitest';
import { MiningPlaybackDemand, MiningScheduler, renderPriority } from '@/src/lib/music/mining-scheduler';

it('keeps rendering with spare capacity and reserves the next free slot for the listener with least audio', async () => {
  const scheduler = new MiningScheduler(3);
  const signal = new AbortController().signal;
  const run = (seconds: number) => scheduler.acquire(() => renderPriority(seconds * 48000, 0), signal);
  const slots = await Promise.all([run(90), run(90), run(90)]);
  const order: number[] = [];
  const queued = [90, 4, 0, 30].map(seconds => run(seconds).then(release => { order.push(seconds); release(); }));
  slots[0]();
  await Promise.all(queued);
  expect(order).toEqual([0, 4, 90, 30]);
  slots[1](); slots[2]();
});

it('retains the playback clock across native read-ahead and prioritizes an actual forward seek', () => {
  const now = 1000000;
  const demand = new MiningPlaybackDemand();
  demand.startedAt = now;
  demand.openRange(0, now);
  demand.waveEnd = 44 + 40 * 288000;
  demand.openRange(demand.waveEnd, now + 1000);
  expect(demand.startedAt).toBe(now);
  demand.openRange(44 + 90 * 288000, now + 2000);
  expect(demand.startedAt).toBe(now + 2000 - 90000);
});
