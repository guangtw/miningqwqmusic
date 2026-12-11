// Packaged counterpart to the site's shelf, settings fields and playback controls.
import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Icon } from 'record-store/components/Icon';
import { SeekBar } from 'record-store/components/SeekBar';
import { Empty, ErrorState, Loading } from 'record-store/components/States';
import { useStore } from 'record-store/lib/store';
import { MobilePlaybackSettings } from 'record-store/components/MobilePlaybackSettings';
import { formatTime } from 'record-store/lib/format';
import { getPlayQualityLabel } from '@/src/lib/play-quality';
import { bindPlayback, playerStore, seek } from './saved-playback';

type Entry = {
  id: string; trackId: string; name: string; artist: string;
  kind: 'download' | 'cache'; status: 'queued' | 'transferring' | 'ready' | 'failed';
  rendition?: string; quality: string; level: string; bytes: number; writtenBytes: number; durationMs: number; error?: string;
};
type Settings = { version: number; cacheEnabled: boolean; maxCacheBytes: number };
type Library = Settings & { entries: Entry[] };
type Bridge = { version: number; request(command: string, payload?: object): Promise<unknown> };
declare global {
  interface Window {
    MiningOffline?: Bridge;
    harmonyOfflineSite?: { reconnect(): Promise<void> | void };
    echoMusicCommand(action: string, seconds: number): void;
  }
}
const MiB = 1024 * 1024;
const active = (row: Entry) => row.status === 'queued' || row.status === 'transferring';
const size = (bytes: number) => (bytes / MiB).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' MiB';
const errors: Record<string, string> = {
  unsupported_client: '离线曲库暂不可用。', unsupported_source: '这首歌没有可保存的完整音源。',
  space_low: '设备空间不足。', queue_full: '队列已满，请稍后重试。', integrity_failed: '文件校验失败。',
  transfer_failed: '传输失败，请联网后重试。', interrupted: '传输已中断。', file_missing: '本地文件已不存在。',
  network_unavailable: '请连接到不计量网络后重试。',
  storage_unavailable: '暂时无法访问设备存储。', timeout: '离线曲库响应超时。',
};
const describe = (error: unknown) => errors[error instanceof Error ? error.message : String(error)] || '操作失败，请重试。';
async function request<T>(command: string, payload?: object): Promise<T> {
  const bridge = window.MiningOffline;
  if (bridge?.version !== 1) throw Error('unsupported_client');
  return await bridge.request(command, payload) as T;
}

function SavedPlayer() {
  const [library, setLibrary] = useState<Library>();
  const [failure, setFailure] = useState('');
  const [message, setMessage] = useState('');
  const [loadingKey, retry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<Entry>();
  const [limit, setLimit] = useState('');
  const [tab, setTab] = useState<Entry['kind']>('download');
  const element = useRef<HTMLAudioElement>(null);
  const generation = useRef(0);
  const revision = useRef(0);
  const playing = useStore(playerStore, s => s.playing);
  const rows = library?.entries ?? [];

  const refresh = useCallback(async () => {
    const id = ++revision.current;
    const next = await request<Library>('list');
    if (next.version !== 1 || !Array.isArray(next.entries)) throw Error('unsupported_client');
    if (revision.current === id) setLibrary(next);
  }, []);
  useEffect(() => {
    let closed = false;
    let timer: number;
    let tries = 0;
    let checking = false;
    setFailure('');
    async function handshake() {
      clearTimeout(timer);
      if (closed || checking) return;
      checking = true;
      try {
        if (window.MiningOffline?.version !== 1 && ++tries < 12) {
          timer = window.setTimeout(handshake, 250);
          return;
        }
        if ((await request<Settings>('capabilities')).version !== 1) throw Error('unsupported_client');
        if (!closed) {
          await refresh();
          setFailure('');
        }
      } catch (error) { if (!closed) setFailure(describe(error)); }
      finally { checking = false; }
    }
    window.addEventListener('mining-offline-ready', handshake);
    void handshake();
    return () => {
      closed = true; clearTimeout(timer); revision.current++;
      window.removeEventListener('mining-offline-ready', handshake);
    };
  }, [loadingKey, refresh]);
  useEffect(() => {
    if (!library) return;
    let closed = false;
    let timer: number;
    const update = async () => {
      clearTimeout(timer);
      if (closed || document.hidden) return;
      try { await refresh(); }
      catch (error) {
        if (closed) return;
        setMessage(describe(error));
        if (library.entries.some(active)) timer = window.setTimeout(update, 1500);
      }
    };
    if (!document.hidden && library.entries.some(active)) timer = window.setTimeout(update, 1200);
    document.addEventListener('visibilitychange', update);
    return () => { closed = true; clearTimeout(timer); document.removeEventListener('visibilitychange', update); };
  }, [library, refresh]);
  useEffect(() => { if (library) setLimit(String(library.maxCacheBytes / MiB)); }, [library?.maxCacheBytes]);
  useEffect(() => bindPlayback(element.current!), []);

  function stop() {
    generation.current++;
    const audio = element.current!;
    audio.pause(); audio.removeAttribute('src'); audio.load();
    setSelected(undefined);
  }
  useEffect(() => {
    if (selected && !rows.some(row => row.id === selected.id && row.status === 'ready')) stop();
  }, [rows, selected]);
  async function playRow(row: Entry) {
    stop();
    const ticket = generation.current;
    setMessage('');
    try {
      const file = await request<Entry & { url: string }>('find', { id: row.id, trackId: row.trackId, quality: row.quality });
      if (ticket !== generation.current) return;
      if (file.id !== row.id || file.status !== 'ready' || !file.url) throw Error('file_missing');
      const audio = element.current!;
      window.recordStoreMedia?.metadataChanged(JSON.stringify({
        title: row.name, artist: row.artist, album: '', cover: '', lyric: '',
      }));
      audio.src = file.url;
      setSelected(row);
      await audio.play();
    } catch (error) {
      if (ticket !== generation.current) return;
      stop(); setMessage(describe(error));
      try { await refresh(); } catch { /* Keep the original playback error. */ }
    }
  }
  function changeTrack(delta: number, wrap: boolean) {
    const ready = rows.filter(row => row.kind === selected?.kind && row.status === 'ready');
    const index = ready.findIndex(row => row.id === selected?.id) + delta;
    if (ready.length && (wrap || (index >= 0 && index < ready.length))) void playRow(ready[(index + ready.length) % ready.length]);
  }
  function resume() {
    if (selected) void element.current?.play().catch(() => setMessage('暂时无法播放此文件。'));
  }
  useEffect(() => {
    window.echoMusicCommand = (action, seconds) => {
      if (action === 'seekto') seek(seconds * 1000);
      else if (action === 'pause') element.current?.pause();
      else if (action === 'play') resume();
      else if (action === 'nexttrack') changeTrack(1, true);
      else if (action === 'previoustrack') changeTrack(-1, true);
    };
    return () => { window.echoMusicCommand = () => {}; };
  }, [library, selected]);
  async function change(command: string, payload?: object) {
    if (busy) return;
    setBusy(true); setMessage('');
    try { await request(command, payload); await refresh(); }
    catch (error) { setMessage(describe(error)); }
    finally { setBusy(false); }
  }
  const visible = rows.filter(row => row.kind === tab);
  return <main className="main">
    <div className="page">
      <header className="page-head shelf-head reveal">
        <h1 className="page-title">离线唱片架</h1>
        <div className="account-line">
          <a className="btn" href="/.well-known/mining-harmony-connection-settings">更改网站地址</a>
          {library && window.harmonyOfflineSite && <button className="btn"
          onClick={async () => {
            try { await window.harmonyOfflineSite?.reconnect(); }
            catch (error) { setMessage(describe(error)); }
          }}>返回唱片行</button>}
        </div>
      </header>
      {failure ? <ErrorState error={new Error(failure)} onRetry={() => retry(n => n + 1)} /> : !library ? <Loading rows={2} /> : <>
        <div className="shelf-bar"><div className="seg" role="group" aria-label="离线曲库">
          {(['download', 'cache'] as const).map(kind => <button key={kind} aria-pressed={tab === kind} className={tab === kind ? 'on' : ''}
            onClick={() => setTab(kind)}>{kind === 'download' ? '下载管理' : '缓存管理'}</button>)}
        </div></div>
        {tab === 'cache' && <div className="form"><MobilePlaybackSettings />
          <div className="field"><span className="label">自动缓存</span><div className="field-inline">
            <button role="switch" aria-label="自动缓存" aria-checked={library.cacheEnabled} className={'switch' + (library.cacheEnabled ? ' on' : '')}
              disabled={busy} onClick={() => change('set-cache', { enabled: !library.cacheEnabled, maxBytes: library.maxCacheBytes })}><i /></button>
            <span className="small">已使用 {size(visible.reduce((sum, row) => sum + row.writtenBytes, 0))}</span>
          </div></div>
          <div className="field"><label className="label" htmlFor="cache-limit">容量上限（MiB）</label><div>
            <form className="field-inline" onSubmit={event => {
              event.preventDefault();
              void change('set-cache', { enabled: library.cacheEnabled, maxBytes: Number(limit) * MiB });
            }}>
              <input id="cache-limit" className="input" type="number" required min={64} max={1024} step={1} value={limit}
                onChange={event => setLimit(event.target.value)} />
              <button className="btn" disabled={busy}>保存</button>
            </form><p className="help">调低上限会优先移除最近较少播放的缓存。</p>
          </div></div>
          <div className="field"><span className="label">清理缓存</span><div className="field-inline">
            <button className="btn" disabled={busy || !visible.length} onClick={() => change('clear-cache')}>清空播放缓存</button>
            <span className="small">手动下载的歌曲会保留。</span>
          </div></div>
        </div>}
        {visible.length === 0 ? <Empty title={tab === 'download' ? '还没有下载' : '还没有播放缓存'} /> :
          <div className="form">{visible.map(row => <article className="field" key={row.id}>
            <div><strong>{row.name}</strong><p className="small muted">{row.artist}</p></div><div>
              <p className="small">{row.rendition === 'mining' ? 'Mining 声场' : getPlayQualityLabel(row.level) || '待确认'} · 所选 {getPlayQualityLabel(row.quality)} · {formatTime(row.durationMs)}</p>
              <p className="help">{{ queued: '排队中', transferring: '传输或校验中', ready: '可离线播放', failed: '失败' }[row.status]}
                {' · '}{size(row.writtenBytes)} / {size(row.bytes)}{row.status === 'failed' && ' · ' + describe(row.error)}</p>
              {active(row) && <progress aria-label={row.name + '传输进度'} value={row.writtenBytes} max={row.bytes || 1} />}
              <div className="field-inline">
                {row.status === 'ready' && <button className="btn" onClick={() => playRow(row)} aria-label={'播放 ' + row.name}>
                  <Icon name="play" size={14} />播放</button>}
                {row.status === 'failed' && row.kind === 'download' && <button className="btn" disabled={busy}
                  onClick={() => change('start', { kind: 'download', quality: row.quality,
                    track: { id: row.trackId, name: row.name, artist: row.artist }, unmeteredOnly: true })}>重试</button>}
                <button className="text-btn" disabled={busy} onClick={() => change('remove', { id: row.id })}>{active(row) ? '取消' : '删除'}</button>
              </div>
            </div>
          </article>)}</div>}
      </>}
      {message && <p className="field-error" role="alert">{message}</p>}
    </div>
    <audio ref={element} preload="metadata" onEnded={() => changeTrack(1, false)}
      onError={() => { if (element.current?.getAttribute('src')) setMessage('本地文件无法播放。'); }} />
    {selected && <footer className="player np-open" aria-label={'播放控制 · ' + selected.name}>
      <div className="np"><strong>{selected.name}</strong></div>
      <div className="transport">
        <div className="transport-btns">
          <button className="icon-btn nudge-left t-prev" onClick={() => changeTrack(-1, true)} aria-label="上一首"><Icon name="prev" /></button>
          <button className={'play-btn' + (playing ? ' is-playing' : '')} onClick={() => playing ? element.current?.pause() : resume()}
            aria-label={playing ? '暂停' : '继续播放'}><span className="pp pp-play"><Icon name="play" /></span><span className="pp pp-pause"><Icon name="pause" /></span></button>
          <button className="icon-btn nudge-right" onClick={() => changeTrack(1, true)} aria-label="下一首"><Icon name="next" /></button>
        </div>
        <SeekBar />
      </div>
    </footer>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<SavedPlayer />);
