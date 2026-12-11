// API 23 adds these methods at runtime. Keep the API 12-compatible application loadable.
import avSession from '@ohos.multimedia.avsession';

export async function supportsDesktopLyrics() {
  return typeof avSession.isDesktopLyricSupported === 'function' && await avSession.isDesktopLyricSupported();
}
export async function enableLyrics(session, enabled) { await session.enableDesktopLyric(enabled); }
export async function showLyrics(session, visible) { await session.setDesktopLyricVisible(visible); }
export async function lockLyrics(session, locked) { await session.setDesktopLyricState({ isLocked: locked }); }
export async function lyricsLocked(session) { return (await session.getDesktopLyricState()).isLocked; }
