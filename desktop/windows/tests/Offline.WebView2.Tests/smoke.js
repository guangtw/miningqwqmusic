(async () => {
  const wait = async test => {
    const end = performance.now() + 15000;
    while (!test()) {
      if (performance.now() > end) throw new Error('Timed out waiting for ' + test);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  try {
    await wait(() => window.MiningOffline?.version === 1 && document.querySelector('#rows [data-action="play"]'));
    const library = await window.MiningOffline.request('list');
    if (library.entries.length !== 1 || library.entries[0].name !== 'Synthetic PCM') throw new Error('Wrong offline library');
    const audio = document.getElementById('audio');
    audio.muted = true;
    document.querySelector('#rows [data-action="play"]').click();
    await wait(() => audio.currentTime > 0.1 && !audio.paused && Math.abs(audio.duration - 12) < 0.02);
    audio.pause();
    const before = audio.currentTime;
    document.getElementById('seek').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await wait(() => !audio.seeking && audio.currentTime >= before + 4.9);
    if (!audio.currentSrc.startsWith(location.origin + '/__mining_offline__/media/')) throw new Error('Unexpected media origin');
    chrome.webview.postMessage({ type: 'offline-smoke', ok: true, duration: audio.duration, before, after: audio.currentTime });
  } catch (error) { chrome.webview.postMessage({ type: 'offline-smoke', ok: false, message: String(error) }); }
})();
