import { expect, it, vi } from 'vitest';
import { MiningBuffer } from '@/src/lib/music/mining-scheduler';
import { resumableRecording } from '@/src/lib/music/mining-transfer';

it('keeps a progressing 295s lossless job past 415s and covers its measured deficit', () => {
  const buffer = new MiningBuffer();
  const total = 295 * 48000;
  for (let seconds = 0; seconds <= 520; seconds++) {
    const now = seconds * 1000;
    buffer.progress(Math.floor((seconds + 0.1) * 0.55 * 48000), now);
    expect(buffer.stalled(now)).toBe(false);
    if (seconds < 285) expect(buffer.ready(total, now)).toBe(false);
    if (seconds > 291) expect(buffer.ready(total, now)).toBe(true);
  }
  expect(buffer.stalled(581000)).toBe(true);
});

it('does not make a fast recording wait for completion', () => {
  const buffer = new MiningBuffer();
  buffer.progress(4800, 0);
  buffer.progress(144000, 500);
  expect(buffer.ready(295 * 48000, 500)).toBe(true);
});

const headers = { 'content-length': '6', 'accept-ranges': 'bytes', etag: '"file"' };
function suffix(extra = {}) {
  return new Response('def', { status: 206, headers: {
    ...headers, 'content-length': '3', 'content-range': 'bytes 3-5/6', ...extra,
  } });
}

it('resumes the exact unconsumed suffix without feeding duplicate bytes', async () => {
  const reopen = vi.fn(async () => suffix());
  const response = resumableRecording(new Response('abc', { headers }), new AbortController().signal, reopen);
  expect(await response.text()).toBe('abcdef');
  expect(reopen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ Range: 'bytes=3-', 'If-Range': '"file"' }), expect.any(AbortSignal));
});

it.each([{ etag: '"other"' }, { 'content-range': 'bytes 2-4/6' }, { 'content-encoding': 'gzip' }])(
  'rejects a changed suffix %j', async extra => {
    const r = resumableRecording(new Response('abc', { headers }), new AbortController().signal, async () => suffix(extra));
    await expect(r.text()).rejects.toThrow('did not match');
  });

it('never requests another range when cancelled', async () => {
  const stop = new AbortController();
  const reopen = vi.fn();
  const r = resumableRecording(new Response('abc', { headers }), stop.signal, reopen).body!.getReader();
  await r.read();
  stop.abort();
  await expect(r.read()).rejects.toThrow();
  expect(reopen).not.toHaveBeenCalled();
});

it('recovers a stalled body once and stops retrying a repeatedly truncated file', async () => {
  vi.useFakeTimers();
  try {
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('abc')); } });
    const reopen = vi.fn(async () => suffix());
    const pending = resumableRecording(new Response(body, { headers }), new AbortController().signal, reopen).text();
    await vi.advanceTimersByTimeAsync(12001);
    expect(await pending).toBe('abcdef');
    expect(reopen).toHaveBeenCalledTimes(1);
    const truncated = vi.fn(async () => new Response('', { status: 206, headers: suffix().headers }));
    const r = resumableRecording(new Response('abc', { headers }), new AbortController().signal, truncated);
    await expect(r.text()).rejects.toThrow('interrupted');
    expect(truncated).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});
