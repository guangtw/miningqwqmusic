import { useEffect, useState } from 'react';
import { formatBytes } from '../lib/clientDownloads';
import { clearAudioCache, configureAudioCache, offlineAccountGeneration, offlineAudioError, type OfflineLibrary } from '../lib/offlineAudio';
import { toast } from '../lib/toast';
import { useOfflineLibrary } from '../lib/useOfflineLibrary';
import { Icon } from './Icon';
import { ErrorState } from './States';

const MIB = 1024 * 1024;

export function OfflineCacheField() {
  const { library, error, refresh, whenRead, generation, supported } = useOfflineLibrary(true);
  if (!supported) return null;
  return (
    <div className="field reveal">
      <span className="label">播放缓存</span>
      {error ? <ErrorState error={error} onRetry={refresh} /> : library && (
        <CacheControls key={generation} library={library} generation={generation} whenRead={whenRead} />
      )}
    </div>
  );
}

function CacheControls({ library, generation, whenRead }: { library: OfflineLibrary; generation: number; whenRead: () => Promise<void> }) {
  const { cacheEnabled, maxCacheBytes } = library;
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const entries = library.entries.filter(e => e.kind === 'cache');
  const used = entries.reduce((sum, e) => sum + (e.status === 'ready' ? e.bytes : e.status === 'transferring' ? e.writtenBytes : 0), 0);
  const requested = Number(draft);
  const valid = Number.isInteger(requested) && requested >= 64 && requested <= 1024;
  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(false), 3000);
    return () => window.clearTimeout(timer);
  }, [confirming]);

  async function change(run: () => Promise<unknown>, savedLimit = false) {
    if (busy || generation !== offlineAccountGeneration()) return;
    setBusy(true);
    setConfirming(false);
    try {
      await run();
      // 命令完成会通知当前页面重读。等上一次设置回显再放开按钮，避免下一次保存带回旧开关或上限。
      await whenRead();
      if (generation !== offlineAccountGeneration()) return;
      if (savedLimit) setDraft(null);
    } catch (e) {
      if (generation === offlineAccountGeneration()) toast(offlineAudioError(e), { tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="madmin-switch pref-switch">
        <span>
          <b>自动缓存</b>
          <small>在不计量网络上保存已播放的完整音源，断网也能听。</small>
        </span>
        <button type="button" role="switch" className={'switch' + (cacheEnabled ? ' on' : '')}
          aria-checked={cacheEnabled} aria-label="自动缓存" disabled={busy}
          onClick={() => void change(() => configureAudioCache(!cacheEnabled, maxCacheBytes))}><i /></button>
      </div>
      <p className="help">已用 {formatBytes(used) || '0 MB'} · 上限 {maxCacheBytes / MIB} MiB。空间满时先清理最久没听的缓存，手动下载单独保留。</p>
      <form className="acct-inline" onSubmit={e => {
        e.preventDefault();
        if (valid) void change(() => configureAudioCache(cacheEnabled, requested * MIB), true);
      }}>
        <label className="small" htmlFor="offline-cache-limit">缓存上限（MiB）</label>
        <input className="acct-input" id="offline-cache-limit" type="number" min={64} max={1024} step={1} required
          value={draft ?? String(maxCacheBytes / MIB)} onChange={e => setDraft(e.target.value)} disabled={busy} />
        <button type="submit" className="btn sm" disabled={busy || !valid || requested * MIB === maxCacheBytes}>保存上限</button>
      </form>
      <p className="help">可设 64–1024 MiB。调小上限可能会移除已有缓存。</p>
      <button type="button" className={'btn sm ' + (confirming ? 'danger' : 'ghost')} disabled={busy || entries.length === 0}
        onClick={() => confirming ? void change(clearAudioCache) : setConfirming(true)}>
        <Icon name="trash" size={16} /> {confirming ? '确认清空' : '清空缓存'}
      </button>
    </div>
  );
}
