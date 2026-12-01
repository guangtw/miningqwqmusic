import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { QualityPicker } from '@/src/frontend/components/QualityPicker';

afterEach(cleanup);

it('offers Hi-Res and Mining as separate entries and drops the surround/master tiers', () => {
  render(<QualityPicker value="hires" onPick={() => {}} />);
  expect(screen.getByRole('radio', { name: /^Hi-Res/ })).toHaveAttribute('aria-checked', 'true');
  expect(screen.getByRole('radio', { name: /Mining 声场/ })).toHaveAttribute('aria-checked', 'false');
  for (const gone of [/杜比全景声/, /沉浸环绕声/, /高清环绕声/, /超清母带/]) expect(screen.queryByRole('radio', { name: gone })).toBeNull();
});

it('keeps an ordinary fallback on the ordinary card and the render status on Mining', () => {
  render(<QualityPicker value="mining" onPick={() => {}} available={['exhigh', 'lossless']}
    fallback={{ hires: 'lossless' }} actualLevel="lossless" miningNote="本曲云端声场暂不可用" />);
  const selected = screen.getByRole('radio', { name: /Mining 声场/ });
  expect(selected).toHaveAttribute('aria-checked', 'true');
  expect(selected).toHaveTextContent('本曲云端声场暂不可用');
  expect(selected).not.toHaveTextContent('本曲按');
  expect(screen.getByRole('radio', { name: /^Hi-Res/ })).toHaveTextContent('本曲按「无损」');
});

it('lets the listener select Mining when the current track has no prepared asset', () => {
  const onPick = vi.fn();
  render(<QualityPicker value="hires" onPick={onPick} miningNote="本曲云端声场暂不可用" />);
  const card = screen.getByRole('radio', { name: /Mining 声场/ });
  expect(card).toHaveTextContent('本曲云端声场暂不可用');
  fireEvent.click(card);
  expect(onPick).toHaveBeenCalledWith('mining');
});
