// Adapter for the site's SeekBar. The saved file is played by the attached audio element.
import { createStore } from 'record-store/lib/store';

declare global {
  interface Window {
    recordStoreMedia?: {
      metadataChanged(metadata: string): void;
      webPlayback(playing: boolean, positionMs: number, durationMs: number): void;
    };
  }
}

export const playerStore = createStore({ position: 0, duration: 0, playing: false, loading: false });
let media: HTMLAudioElement | null = null;

export const audioTime = () => (media?.currentTime || 0) * 1000;
export const audioDuration = () => Number.isFinite(media?.duration) ? media!.duration * 1000 : 0;
export function seek(ms: number) {
  if (media && Number.isFinite(ms) && audioDuration() > 0) {
    media.currentTime = Math.min(Math.max(0, ms), audioDuration()) / 1000;
  }
}

export function bindPlayback(element: HTMLAudioElement) {
  media = element;
  const sync = () => playerStore.set({
    duration: audioDuration(), position: audioTime(),
    playing: !element.paused && !element.ended,
    loading: !element.paused && element.readyState < HTMLMediaElement.HAVE_FUTURE_DATA,
  });
  const syncSession = () => {
    window.recordStoreMedia?.webPlayback(!element.paused && !element.ended, Math.round(audioTime()), Math.round(audioDuration()));
  };
  const sessionEvents = ['playing', 'pause', 'ended', 'seeked', 'durationchange', 'emptied', 'error'];
  sessionEvents.forEach(event => element.addEventListener(event, syncSession));
  const events = ['playing', 'waiting', 'pause', 'ended', 'seeked', 'durationchange', 'timeupdate', 'emptied', 'error'];
  events.forEach(event => element.addEventListener(event, sync));
  sync();
  return () => {
    events.forEach(event => element.removeEventListener(event, sync));
    sessionEvents.forEach(event => element.removeEventListener(event, syncSession));
    media = null;
  };
}
