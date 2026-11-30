import { createRoot } from 'react-dom/client';
import { RecordStoreShell } from 'record-store/RecordStoreShell';
import { Library } from 'record-store/views/Library';
import { SettingsView } from 'record-store/views/SettingsView';
import { deviceTracks } from 'record-store/lib/deviceLibrary';
import { useRoute } from 'record-store/lib/router';
import { toast } from 'record-store/lib/toast';
import { isPlaybackIntended, next, prev, seek, toggle } from 'record-store/player/player';
import { audio } from './native-audio';

declare global {
  interface Window {
    libraryEvent(event: string, value: string | boolean | number, selection?: number): void;
    echoMusicCommand(action: string, seconds: number): void;
  }
}

window.libraryEvent = (event, value, selection) => {
  if (event === 'tracks') {
    const files: string[] = JSON.parse(String(value));
    deviceTracks.set({ tracks: files.map(id => ({
      id, name: id.replace(/\.[^.]+$/, ''), artists: [{ id: '0', name: '本地音乐' }], durationMs: 0,
    })) });
  } else if (event === 'message') toast(String(value));
  else audio.receive(event, value, selection);
};

window.echoMusicCommand = (action, seconds) => {
  switch (action) {
    case 'play': if (!isPlaybackIntended()) toggle(); break;
    case 'pause': if (isPlaybackIntended()) toggle(); break;
    case 'nexttrack': next(); break;
    case 'previoustrack': prev(); break;
    case 'seekto': seek(seconds * 1000); break;
  }
};

function DeviceApp() {
  const route = useRoute();
  return <RecordStoreShell>{route.parts[0] === 'settings' ? <SettingsView /> : <Library />}</RecordStoreShell>;
}

// ArkWeb supplies this bridge only to the packaged rawfile.
if (window.library) createRoot(document.getElementById('root')!).render(<DeviceApp />);
