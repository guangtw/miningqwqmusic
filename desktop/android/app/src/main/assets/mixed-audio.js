// Installed in the trusted shell after the normal WebView transport hooks.
(() => {
  if (!window.MiningAndroid) return;
  const prototype = HTMLMediaElement.prototype;
  const source = Object.getOwnPropertyDescriptor(prototype, 'src');
  const webPlay = prototype.play;
  let enabled = false, owner, generation = 0;
  let state;
  const playbackOwner = element => element instanceof HTMLAudioElement &&
    (element.miningTransportOwner === true || location.pathname === '/__android/offline');
  const supported = value => /^(https:|data:audio\/wav;base64,)/i.test(value);
  function sendCommand(action, data = {}) { send({ type: 'mixed-audio', action, generation, ...data }); }
  function emit(name) { owner?.dispatchEvent(new Event(name)); }
  function clock() {
    if (!state) return 0;
    const seconds = state.position + (state.running ? (performance.now() - state.at) / 1000 : 0);
    return state.duration > 0 ? Math.min(seconds, state.duration) : seconds;
  }
  function settle(error) {
    if (!state) return;
    for (const pending of state.waiters.splice(0)) error ? pending.reject(error) : pending.resolve();
  }
  function newSource(url) {
    settle(new DOMException('Source changed', 'AbortError'));
    sendCommand('release');
    generation++;
    state = { url, position: 0, at: performance.now(), duration: NaN, ready: 0, buffered: 0, paused: true,
      seeking: false, running: false, ended: false, error: null, waiters: [] };
    if (url) {
      sendCommand('load', { url, volume: owner.muted ? 0 : owner.volume });
      emit('loadstart');
    } else emit('emptied');
  }
  function nativePlay() {
    if (state.running && !state.paused) return Promise.resolve();
    if (!state.url || state.error) return Promise.reject(new Error('No playable media'));
    if (state.ended) owner.currentTime = 0;
    state.ended = false;
    state.paused = false;
    emit('play');
    sendCommand('play');
    return new Promise((resolve, reject) => state.waiters.push({ resolve, reject }));
  }
  function nativePause() {
    if (state.paused) return;
    state.position = clock(); state.running = false; state.paused = true;
    settle(new DOMException('Playback paused', 'AbortError'));
    sendCommand('pause'); emit('pause');
  }
  const names = ['play', 'pause', 'load', 'src', 'currentSrc', 'paused', 'duration', 'currentTime', 'buffered',
    'readyState', 'ended', 'seeking', 'error', 'getAttribute', 'removeAttribute'];
  const events = ['loadstart','canplay','loadedmetadata','durationchange','playing','play','pause','timeupdate','seeked','error','ended','waiting','emptied','progress'];
  const ignoreOldDecoder = event => { if (event.isTrusted && event.target === owner) event.stopImmediatePropagation(); };
  const volumeChanged = () => { if (owner) sendCommand('volume', { value: owner.muted ? 0 : owner.volume }); };
  function release() {
    if (!owner) return;
    settle(new DOMException('Decoder changed', 'AbortError'));
    sendCommand('release');
    generation++;
    for (const name of events) owner.removeEventListener(name, ignoreOldDecoder, true);
    owner.removeEventListener('volumechange', volumeChanged);
    for (const name of names) delete owner[name];
    owner = undefined; state = undefined;
  }
  function adopt(element, url) {
    if (owner !== element) {
      release();
      const oldGet = element.getAttribute.bind(element);
      const oldRemove = element.removeAttribute.bind(element);
      element.pause();
      oldRemove('src'); element.load();
      owner = element;
      for (const name of events) element.addEventListener(name, ignoreOldDecoder, true);
      element.addEventListener('volumechange', volumeChanged);
      const props = {
        play: { value: nativePlay }, pause: { value: nativePause }, load: { value: () => {} },
        src: { get: () => state.url, set: input => {
          if (!input) return newSource('');
          const next = resolve(secureResourceUrl(String(input)))?.href;
          if (next && supported(next)) return newSource(next);
          release();
          source.set.call(element, input);
        } },
        getAttribute: { value: key => key === 'src' ? state.url || null : oldGet(key) },
        removeAttribute: { value: key => key === 'src' ? newSource('') : oldRemove(key) },
        currentSrc: { get: () => state.url }, paused: { get: () => state.paused },
        duration: { get: () => state.duration }, readyState: { get: () => state.ready },
        seeking: { get: () => state.seeking }, ended: { get: () => state.ended }, error: { get: () => state.error },
        currentTime: { get: clock, set: seconds => {
          if (!Number.isFinite(seconds)) return;
          state.position = Math.max(0, seconds); state.at = performance.now(); state.seeking = true; state.running = false;
          sendCommand('seek', { value: Math.round(state.position * 1000) });
        } },
        buffered: { get: () => ({ length: state.buffered > 0 ? 1 : 0, start: () => 0, end: () => state.duration * state.buffered / 100 }) },
      };
      for (const [key, descriptor] of Object.entries(props)) Object.defineProperty(element, key, { ...descriptor, configurable: true });
    }
    newSource(url);
    window.dispatchEvent(new CustomEvent('mining-transport-owner', { detail: element }));
  }
  Object.defineProperty(prototype, 'src', { ...source, set(input) {
    const url = input && resolve(secureResourceUrl(String(input)))?.href;
    if (enabled && url && playbackOwner(this) && supported(url)) return adopt(this, url);
    source.set.call(this, input);
  } });
  let lastOwner;
  prototype.play = function () {
    if (playbackOwner(this)) {
      lastOwner = this;
      if (enabled && supported(this.src)) {
        const at = this.currentTime;
        adopt(this, this.src);
        if (at > 0) this.currentTime = at;
        return nativePlay();
      }
    }
    return webPlay.call(this);
  };
  addEventListener('mining-mobile-options', ({ detail }) => {
    const useNative = detail.mix || detail.lyrics;
    if (enabled === useNative) return;
    enabled = useNative;
    if (enabled && lastOwner?.src && supported(lastOwner.src)) {
      const element = lastOwner, at = element.currentTime, playing = !element.paused;
      adopt(element, element.src);
      if (at > 0) element.currentTime = at;
      if (playing) nativePlay().catch(() => {});
    } else if (!enabled && owner) {
      const element = owner, url = state.url, at = clock(), playing = !state.paused;
      lastOwner = element;
      release();
      if (!url) return;
      element.src = url;
      element.currentTime = at;
      if (playing) webPlay.call(element).catch(() => {});
    }
  });
  addEventListener('mining-mixed-audio', ({ detail: frame }) => {
    if (!owner || frame.generation !== generation) return;
    const event = frame.event;
    if (event === 'error') {
      state.error = { code: 3 }; state.running = false; state.paused = true;
      settle(new Error('System audio decoder failed')); emit(event); return;
    }
    if (event === 'loadedmetadata') { state.duration = frame.duration > 0 ? frame.duration / 1000 : NaN; state.ready = 1; emit('durationchange'); }
    if (event === 'canplay' || event === 'playing') state.ready = 4;
    if (event === 'waiting') state.ready = 2;
    if (event === 'seeked') state.seeking = false;
    if (!state.seeking) {
      state.position = frame.position / 1000; state.at = performance.now(); state.running = frame.running && !state.paused;
    }
    state.buffered = frame.buffered;
    if (event === 'playing' && !state.paused) settle();
    if (event === 'interrupted') {
      state.paused = true; state.running = false; settle(new DOMException('Audio interrupted', 'AbortError')); emit('pause'); return;
    }
    if (event === 'pause') return;
    if (event === 'ended') { state.ended = true; state.paused = true; state.running = false; }
    emit(event);
  });
})();
