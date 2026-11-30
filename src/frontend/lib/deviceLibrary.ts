import type { Track } from '../api/types';
import { createStore } from './store';

export const deviceTracks = createStore<{ tracks: Track[] }>({ tracks: [] });

export interface DeviceLibrary {
  refresh(): void;
  importFiles(): void;
  configure(address: string): void;
  select(filename: string, selection?: number): void;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  setVolume(volume: number): void;
}
declare global {
  interface Window { library?: DeviceLibrary }
}

export const deviceLibrary = () => {
  if (!window.library) throw new Error('设备曲库不可用');
  return window.library;
};
