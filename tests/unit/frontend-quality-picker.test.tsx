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

it.each(['lossless', 'exhigh'] as const)('shows the reported %s source on the selected Mining card', actualLevel => {
  render(<QualityPicker value="mining" onPick={() => {}} available={['exhigh', 'lossless']} fallback={{ hires: 'lossless' }} actualLevel={actualLevel} />);
  const selected = screen.getByRole('radio', { name: /Mining 声场/ });
  expect(selected).toHaveAttribute('aria-checked', 'true');
  expect(selected).toHaveTextContent(actualLevel === 'lossless' ? '本曲按「无损」' : '本曲按「极高」');
});

it('does not advertise a catalog fallback when Mining plays the Hi-Res source it asked for', () => {
  render(<QualityPicker value="mining" onPick={() => {}} available={['exhigh']} fallback={{ hires: 'exhigh' }} actualLevel="hires" />);
  expect(screen.getByRole('radio', { name: /Mining 声场/ })).not.toHaveTextContent('本曲按');
});

it('explains when Mining cannot run on this device and still lets the user pick it', () => {
  const onPick = vi.fn();
  render(<QualityPicker value="hires" onPick={onPick} miningNote="这台设备暂不可用" />);
  const card = screen.getByRole('radio', { name: /Mining 声场/ });
  expect(card).toHaveTextContent('这台设备暂不可用');
  fireEvent.click(card);
  expect(onPick).toHaveBeenCalledWith('mining');
});
