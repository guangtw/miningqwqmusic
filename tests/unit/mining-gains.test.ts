import { expect, it } from 'vitest';
import { MiningGains } from '@/src/lib/music/mining-gains';

const sample = (tick: number, level: number) => Buffer.from('G ' + tick + (' ' + level).repeat(60) + '\n');

it('discards seek preroll, leaves gaps and prefers the canonical render', () => {
  const gains = new MiningGains(4800 * 47);
  const seek = gains.writer(211200, 211200 + 4800);
  seek(sample(0, -100));
  seek(sample(1, -200));
  expect(gains.read(44).rows).toHaveLength(0);
  expect(gains.read(45).rows[0][0]).toBe(-20);
  gains.writer()(sample(45, -300));
  seek(sample(1, -250));
  seek(sample(2, -9999));
  const batch = gains.read(45);
  expect(batch.rows[0][0]).toBe(-30);
  expect(batch.rows[1].every(n => n === null)).toBe(true);
  expect(batch.end).toBe(true);
});

it('bounds each response and rejects malformed or out-of-range worker data', () => {
  const gains = new MiningGains(4800 * 150 + 1);
  const write = gains.writer();
  write(Buffer.from('G 0 -20\n'));
  write(sample(151, -200));
  expect(gains.read(0).rows).toHaveLength(0);
  for (let i = 0; i <= 150; i++) write(sample(i, -100));
  expect(gains.read(0).rows).toHaveLength(150);
  expect(gains.read(0).end).toBe(false);
  expect(gains.read(150).end).toBe(true);
});
