(() => {
  'use strict';

  const el = id => document.getElementById(id);
  const audio = el('audio');
  const seek = el('seek');
  const MiB = 1024 * 1024;
  const labels = { standard: '标准', higher: '较高', exhigh: '极高', lossless: '无损', hires: 'Hi-Res',
    jyeffect: '高清环绕声', sky: '沉浸环绕声', dolby: '杜比全景声', jymaster: '超清母带' };
  const errors = { unsupported_client: '当前客户端不支持离线音频。', unsupported_source: '这首歌没有可保存的完整音源。',
    space_low: '本机空间不足。', queue_full: '下载队列已满，稍后再试。', integrity_failed: '歌曲文件校验失败，请重新下载。',
    transfer_failed: '下载中断，请重新下载。', interrupted: '下载中断，请重新下载。', file_missing: '本地文件已不存在。',
    storage_unavailable: '暂时无法读取本机唱片。', timeout: '本地音频服务暂未响应。' };
  const errorText = code => errors[code] || '操作未完成，请重试。';
  const request = (command, payload) => window.MiningOffline.request(command, payload);
  const active = row => row.status === 'queued' || row.status === 'transferring';
  const time = seconds => Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
  function amount(bytes) {
    if (bytes < MiB) return Math.round(bytes / 1024) + ' KiB';
    return (bytes / MiB).toFixed(1) + ' MiB';
  }

  let library;
  let kind = 'download';
  let currentId;
  let revision = 0;
  let pollTimer;
  let lastRows;
  let playAttempt = 0;
  let drag;
  let editingLimit = false;
  let changing = false;

  try {
    const settings = JSON.parse(localStorage.getItem('cph.settings.v2') || '{}');
    if (['paper', 'night'].includes(settings.theme)) document.documentElement.dataset.theme = settings.theme;
    if (settings.motion === 'reduced') document.documentElement.dataset.motion = 'reduced';
  } catch { /* System appearance remains available. */ }

  function describe(row) {
    const level = labels[row.level];
    const selected = labels[row.quality] || row.quality;
    const quality = !level ? '所选' + selected : level === selected ? level : level + '（所选' + selected + '）';
    let state;
    switch (row.status) {
      case 'ready': state = '已保存 · ' + amount(row.bytes); break;
      case 'queued': state = '等待下载'; break;
      case 'transferring': state = row.bytes > 0 && row.writtenBytes === row.bytes ? '正在校验' :
        '正在传输 ' + amount(row.writtenBytes) + (row.bytes > 0 ? ' / ' + amount(row.bytes) : ''); break;
      case 'failed': state = errorText(row.error); break;
    }
    return [row.artist, quality, state].filter(Boolean).join(' · ');
  }

  function renderRows(rows) {
    const signature = JSON.stringify([rows, currentId]);
    if (signature === lastRows) return;
    lastRows = signature;
    const focus = document.activeElement;
    const focusRow = focus.closest('#rows [data-id]')?.dataset.id;
    const fragment = document.createDocumentFragment();
    for (const [i, row] of rows.entries()) {
      const node = el('row').content.firstElementChild.cloneNode(true);
      node.dataset.id = row.id;
      node.classList.toggle('current', row.id === currentId);
      node.querySelector('.no').textContent = String(i + 1).padStart(2, '0');
      node.querySelector('.t').textContent = row.name;
      node.querySelector('.sub').textContent = describe(row);
      const remove = node.querySelector('[data-action="remove"]');
      remove.textContent = active(row) ? '取消' : '删除';
      remove.setAttribute('aria-label', remove.textContent + ' ' + row.name);
      const action = row.status === 'ready' ? 'play' : row.status === 'failed' && row.kind === 'download' ? 'retry' : null;
      if (action) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'text-btn';
        button.dataset.action = action;
        button.textContent = action === 'retry' ? '重试' : '播放';
        button.setAttribute('aria-label', button.textContent + ' ' + row.name);
        node.querySelector('.row-actions').append(button);
      }
      fragment.append(node);
    }
    el('rows').replaceChildren(fragment);
    if (focusRow) {
      const match = Array.from(el('rows').children).find(n => n.dataset.id === focusRow);
      match?.querySelector('[data-action="' + focus.dataset.action + '"]')?.focus({ preventScroll: true });
    }
  }

  function stop() {
    ++playAttempt;
    currentId = undefined;
    drag = undefined;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    el('player-wrap').hidden = true;
  }
  function render() {
    if (!library) return;
    const cache = kind === 'cache';
    const rows = library.entries.filter(row => row.kind === kind);
    if (currentId && !library.entries.some(row => row.id === currentId && row.status === 'ready')) stop();
    for (const [id, tabKind] of [['downloads', 'download'], ['cache', 'cache']]) {
      const button = el(id);
      button.querySelector('.shelf-n').textContent = String(library.entries.filter(row => row.kind === tabKind).length).padStart(2, '0');
      button.setAttribute('aria-selected', String(tabKind === kind));
      button.classList.toggle('on', tabKind === kind);
    }
    el('library-panel').setAttribute('aria-labelledby', cache ? 'cache' : 'downloads');
    document.querySelector('.shelf-tabs').style.setProperty('--at', cache ? '1' : '0');
    el('clear-wrap').hidden = !cache || !rows.length;
    el('cache-settings').hidden = !cache;
    el('auto-cache').classList.toggle('on', library.cacheEnabled);
    el('auto-cache').setAttribute('aria-checked', String(library.cacheEnabled));
    if (!editingLimit) el('capacity').value = String(Math.round(library.maxCacheBytes / MiB));
    el('summary').textContent = rows.length + ' 首 · ' + amount(rows.reduce((total, row) => total + (row.writtenBytes || 0), 0));
    el('empty-wrap').hidden = rows.length > 0;
    el('empty-title').textContent = cache ? '还没有播放缓存' : '还没有下载的唱片';
    el('empty-help').textContent = cache ? '开启自动缓存后，联网播放的完整音源会留在这里。' : '联网时，从歌曲菜单里把想听的歌下载到本机。';
    renderRows(rows);
    el('connecting').hidden = true;
    el('library').hidden = false;
  }

  async function refresh() {
    clearTimeout(pollTimer);
    if (window.MiningOffline?.version !== 1) {
      window.dispatchEvent(new Event('mining-offline-probe'));
      return;
    }
    const call = ++revision;
    try {
      const result = await request('list');
      if (call !== revision) return;
      if (result?.version !== 1 || !Array.isArray(result.entries)) throw new Error('unsupported_client');
      library = result;
      render();
      if (!document.hidden && library.entries.some(active)) pollTimer = setTimeout(refresh, 1500);
    } catch (error) {
      if (call !== revision) return;
      el('notice').textContent = errorText(error.message);
      el('connecting').hidden = false;
      el('service-state').textContent = '暂时无法读取本机唱片。';
    }
  }
  async function mutate(command, payload) {
    if (changing) return;
    changing = true;
    el('library-panel').inert = true;
    try {
      await request(command, payload);
      el('notice').textContent = '';
      editingLimit = false;
      await refresh();
    } catch (error) { el('notice').textContent = errorText(error.message); }
    finally { changing = false; el('library-panel').inert = false; }
  }
  for (const [id, value] of [['downloads', 'download'], ['cache', 'cache']]) {
    el(id).onclick = () => { kind = value; render(); };
  }
  el('auto-cache').onclick = () => mutate('set-cache', { enabled: !library.cacheEnabled, maxBytes: library.maxCacheBytes });
  el('capacity').oninput = () => { editingLimit = true; };
  el('capacity-form').onsubmit = event => {
    event.preventDefault();
    if (el('capacity').reportValidity()) void mutate('set-cache', { enabled: library.cacheEnabled, maxBytes: el('capacity').valueAsNumber * MiB });
  };
  el('clear-cache').onclick = () => { if (confirm('清空这台设备的播放缓存？已下载的歌曲会保留。')) void mutate('clear-cache', {}); };

  async function play(row) {
    const attempt = ++playAttempt;
    try {
      const file = await request('find', { id: row.id, trackId: row.trackId, quality: row.quality });
      if (attempt !== playAttempt) return;
      if (file?.status !== 'ready' || file.id !== row.id || typeof file.url !== 'string') throw new Error('file_missing');
      const url = new URL(file.url, location.href);
      if (url.origin !== location.origin || url.search || url.hash || url.username || url.password ||
        !/^\/__mining_offline__\/media\/[a-f0-9]{32}$/.test(url.pathname)) throw new Error('file_missing');
      currentId = row.id;
      el('notice').textContent = '';
      el('player-wrap').hidden = false;
      el('playing-title').textContent = row.name;
      el('playing-artist').textContent = row.artist;
      audio.src = url.href;
      render();
      await audio.play();
    } catch (error) {
      if (attempt === playAttempt) {
        el('notice').textContent = errorText(error.message);
        await refresh();
      }
    }
  }

  el('rows').onclick = event => {
    const node = event.target.closest('[data-id]');
    const row = node && library.entries.find(entry => entry.id === node.dataset.id);
    if (!row) return;
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'remove') {
      if (active(row) || confirm('删除「' + row.name + '」的这个本机副本？')) void mutate('remove', { id: row.id });
    } else if (action === 'retry') {
      void mutate('start', { track: { id: row.trackId, name: row.name, artist: row.artist },
        kind: 'download', quality: row.quality, unmeteredOnly: true });
    } else if (row.status === 'ready') void play(row);
  };

  function duration() { return Number.isFinite(audio.duration) ? audio.duration : 0; }
  function paint() {
    const total = duration();
    const shown = drag ?? audio.currentTime;
    const pct = total ? Math.min(1, Math.max(0, shown / total)) : 0;
    el('elapsed').textContent = time(shown);
    el('duration').textContent = time(total);
    seek.setAttribute('aria-valuemax', String(Math.round(total)));
    seek.setAttribute('aria-valuenow', String(Math.round(shown)));
    seek.setAttribute('aria-valuetext', time(shown));
    seek.querySelector('.bar-fill').style.transform = 'scaleX(' + pct + ')';
    seek.querySelector('.bar-rail').style.transform = 'translateX(' + pct * 100 + '%)';
    seek.classList.toggle('dragging', drag != null);
    el('toggle').classList.toggle('is-playing', !audio.paused);
    el('toggle').setAttribute('aria-label', audio.paused ? '播放' : '暂停');
  }
  for (const event of ['play', 'pause', 'timeupdate', 'durationchange', 'emptied', 'ended', 'seeked']) audio.addEventListener(event, paint);
  audio.onerror = () => { if (currentId) { el('notice').textContent = '暂时无法播放此文件，请重新下载。'; void refresh(); } };
  el('toggle').onclick = () => {
    if (audio.paused) audio.play().catch(() => { el('notice').textContent = '暂时无法播放此文件。'; });
    else audio.pause();
  };
  function pointerTime(event) {
    const rect = seek.getBoundingClientRect();
    return rect.width ? duration() * Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) : 0;
  }
  seek.onpointerdown = event => {
    if (!duration()) return;
    seek.setPointerCapture(event.pointerId);
    drag = pointerTime(event); paint();
  };
  seek.onpointermove = event => { if (drag != null) { drag = pointerTime(event); paint(); } };
  seek.onpointerup = event => { if (drag != null) { audio.currentTime = pointerTime(event); drag = undefined; paint(); } };
  seek.onpointercancel = () => { drag = undefined; paint(); };
  seek.onkeydown = event => {
    if (!duration()) return;
    const target = { ArrowRight: audio.currentTime + 5, ArrowLeft: audio.currentTime - 5, Home: 0, End: duration() };
    if (!Object.hasOwn(target, event.key)) return;
    event.preventDefault();
    audio.currentTime = Math.max(0, Math.min(duration(), target[event.key]));
  };

  el('reconnect').onclick = () => { el('notice').textContent = ''; void refresh(); };
  window.addEventListener('mining-offline-ready', refresh);
  window.addEventListener('online', () => location.replace('/'), { once: true });
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearTimeout(pollTimer); else void refresh(); });
  window.addEventListener('pagehide', () => { ++revision; ++playAttempt; clearTimeout(pollTimer); });
  void refresh();
})();
