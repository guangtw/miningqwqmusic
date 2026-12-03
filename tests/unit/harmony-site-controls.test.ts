import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const source = readFileSync('desktop/harmonyos/entry/src/main/ets/player/SiteControls.ets', 'utf8');
const install: string = runInNewContext(source.replace('export const INSTALL_CONTROLS = ', ''));

it('ignores late events from old detached audio after the replacement starts', () => {
  class Audio extends EventTarget {
    static HAVE_FUTURE_DATA = 3;
    readyState = 4;
    paused = true;
    ended = false;
    currentTime = 0;
    duration = 180;
    src: string | null = 'test.wav';
    getAttribute() { return this.src; }
  }
  const webPlayback = vi.fn();
  const window = Object.assign(new EventTarget(), { Audio, recordStoreMedia: { webPlayback } });
  runInNewContext(install, { window, HTMLMediaElement: Audio, self: window, top: window, navigator: {}, document: new EventTarget() });
  const direct = new window.Audio();
  const wet = new window.Audio();
  direct.paused = false;
  direct.currentTime = 40;
  direct.dispatchEvent(new Event('play'));
  direct.dispatchEvent(new Event('playing'));
  expect(webPlayback).toHaveBeenLastCalledWith(true, 40000, 180000, false);
  direct.paused = true;
  direct.src = null;
  wet.paused = false;
  wet.currentTime = 41;
  wet.dispatchEvent(new Event('play'));
  webPlayback.mockClear();
  direct.dispatchEvent(new Event('pause'));
  expect(webPlayback).not.toHaveBeenCalled();
  wet.dispatchEvent(new Event('playing'));
  expect(webPlayback).toHaveBeenLastCalledWith(true, 41000, 180000, false);
  webPlayback.mockClear();
  for (const event of ['pause', 'playing', 'seeked', 'ended', 'durationchange', 'timeupdate']) {
    direct.dispatchEvent(new Event(event));
  }
  expect(webPlayback).not.toHaveBeenCalled();
  wet.currentTime = 41.15;
  wet.dispatchEvent(new Event('timeupdate'));
  expect(webPlayback).not.toHaveBeenCalled();
  wet.currentTime = 42.15;
  wet.dispatchEvent(new Event('timeupdate'));
  expect(webPlayback).toHaveBeenLastCalledWith(true, 42150, 180000, false);
  wet.readyState = 2;
  wet.dispatchEvent(new Event('waiting'));
  expect(webPlayback).toHaveBeenLastCalledWith(true, 42150, 180000, true);
  wet.readyState = 4;
  wet.currentTime = 0;
  wet.dispatchEvent(new Event('seeked'));
  expect(webPlayback).toHaveBeenLastCalledWith(true, 0, 180000, false);
  wet.paused = true;
  wet.dispatchEvent(new Event('pause'));
  expect(webPlayback).toHaveBeenLastCalledWith(false, 0, 180000, false);

  wet.src = null;
  direct.src = 'next.wav';
  direct.currentTime = 12;
  direct.dispatchEvent(new Event('seeked'));
  expect(webPlayback).toHaveBeenLastCalledWith(false, 12000, 180000, false);
  wet.dispatchEvent(new Event('durationchange'));
  expect(webPlayback).toHaveBeenLastCalledWith(false, 12000, 180000, false);
});
