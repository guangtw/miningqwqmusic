// The site's player registers its queue and playback actions with the browser Media Session API.
// Keep these handlers in the document so lock-screen controls follow the same application logic.
export const INSTALL_CONTROLS = `(() => {
  window.miningUsesWebAudioElement = true;
  if (self !== top || window.echoMusicCommand) return;
  const handlers = new Map();
  let track = null;
  let lyric = '';
  let revision = 0;
  function publish() {
    if (!track) return;
    let cover = '';
    try {
      if (track.artwork?.[0]?.src) {
        const image = new URL(track.artwork[0].src, location.href);
        if (image.protocol === 'http:') image.protocol = 'https:';
        if (image.protocol === 'https:') cover = image.href;
      }
    } catch {}
    window.recordStoreMedia?.metadataChanged(JSON.stringify({
      title: track.title || '', artist: track.artist || '', album: track.album || '', cover, lyric
    }));
  }
  const session = {
    get metadata() { return track; },
    set metadata(value) { track = value; lyric = ''; revision++; publish(); },
    playbackState: 'none',
    setPositionState() {},
    setActionHandler(name, handler) {
      if (handler) handlers.set(name, handler);
      else handlers.delete(name);
    }
  };
  if (!window.MediaMetadata) window.MediaMetadata = class { constructor(data) { Object.assign(this, data); } };
  Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: session });
  window.echoMusicCommand = (action, seekTime) => handlers.get(action)?.({ action, seekTime });
  // Detached Audio elements may play in ArkWeb without a native player callback.
  let activeAudio = null;
  window.Audio = new Proxy(window.Audio, {
    construct(target, args) {
      const audio = Reflect.construct(target, args);
      const milliseconds = value => Number.isFinite(value) ? Math.max(0, Math.round(value * 1000)) : 0;
      const playing = () => !audio.paused && !audio.ended;
      let reportedMs = -1;
      const ownsTransport = () => audio.miningTransportOwner === true || !activeAudio?.miningTransportOwner;
      audio.addEventListener('play', () => { if (playing() && ownsTransport()) activeAudio = audio; });
      const sync = event => {
        if (!ownsTransport()) return;
        if (event.type === 'playing' && playing()) activeAudio = audio;
        if (audio !== activeAudio) {
          // A handover while paused can load or seek the replacement before its first play.
          if ((event.type !== 'durationchange' && event.type !== 'seeked') ||
              activeAudio?.getAttribute('src') || !audio.getAttribute('src')) return;
          activeAudio = audio;
        }
        const position = milliseconds(audio.currentTime);
        if (event.type === 'timeupdate') {
          if (!playing() || Math.abs(position - reportedMs) < 1000) return;
        } else publish();
        reportedMs = position;
        window.recordStoreMedia?.webPlayback(playing(), position, milliseconds(audio.duration), playing() && audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA);
      };
      for (const event of ['playing', 'waiting', 'pause', 'seeked', 'ended', 'durationchange', 'timeupdate']) audio.addEventListener(event, sync);
      return audio;
    }
  });
  // Reuse the player's lyric response, without making another request or forwarding its headers.
  const originalFetch = window.fetch;
  let preparation = 0;
  let foregroundAt = -Infinity;
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) foregroundAt = performance.now();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) foregroundAt = performance.now();
  });
  window.fetch = function(input, init) {
    const result = originalFetch.call(this, input, init);
    const target = new URL(input instanceof Request ? input.url : input, location.href);
    // ArkWeb has applied Set-Cookie when fetch resolves. Flush rotating credentials
    // before the page acknowledges the change, including logout and email sign-in.
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (method.toUpperCase() === 'GET' && target.origin === location.origin &&
        new RegExp('^/api/music/track/[0-9]+/(mining|play-url)$').test(target.pathname)) {
      const request = ++preparation;
      const bridge = window.recordStoreMedia;
      bridge?.beginPreparation?.(request);
      return result.then(response => {
        if (!response.ok) bridge?.finishPreparation?.(request);
        return response;
      }, error => {
        bridge?.finishPreparation?.(request);
        throw error;
      });
    }
    if (method.toUpperCase() === 'POST' && target.origin === location.origin &&
        target.pathname.startsWith('/api/account/auth/')) {
      const started = performance.now();
      return result.then(async response => {
        // A request started before unlocking may have used a stale cookie. Allow
        // one fresh request with ArkWeb's current cookies on the resume path only.
        if (response.status === 401 && target.pathname === '/api/account/auth/refresh' &&
            !document.hidden && started - foregroundAt < 3000 &&
            !init?.body && !(input instanceof Request && input.body) &&
            !(init?.signal ?? input?.signal)?.aborted) {
          response = await originalFetch.call(this, input, init);
        }
        if (response.ok) {
          try { await window.recordStoreBars?.persistSession(); }
          catch { console.warn('会话将在应用进入后台时再次保存'); }
        }
        return response;
      });
    }
    if (target.origin === location.origin && target.pathname.endsWith('/lyric')) {
      const owner = revision;
      result.then(res => res.ok ? res.clone().json() : null).then(payload => {
        const lines = payload?.data?.lines;
        if (owner !== revision || !Array.isArray(lines)) return;
        let lrc = '';
        for (const line of lines) {
          if (!Number.isFinite(line.timeMs) || line.timeMs < 0 || typeof line.text !== 'string') continue;
          const time = Math.floor(line.timeMs / 10);
          const stamp = [Math.floor(time / 6000), Math.floor(time / 100) % 60, time % 100]
            .map(v => String(v).padStart(2, '0'));
          const row = '[' + stamp[0] + ':' + stamp[1] + '.' + stamp[2] + ']' + line.text.trim() + '\\n';
          if (lrc.length + row.length > 10000) break;
          lrc += row;
        }
        lyric = lrc;
        publish();
      }).catch(() => {});
    }
    return result;
  };
})()`;
