import { useState } from 'react';
import { qualityOf } from '../config/site';
import { formatBytes } from '../lib/clientDownloads';
import { formatTime } from '../lib/format';
import {
  enqueueOfflineDownload, offlineAccountGeneration, offlineAudioError, offlineEntryTrack, removeOfflineAudio, type OfflineEntry,
} from '../lib/offlineAudio';
import { toast } from '../lib/toast';
import { playOfflineEntry } from '../player/player';
import { Icon } from './Icon';
import { QualityMark } from './QualityMark';
import { Empty } from './States';

const filters = [
  ['download', '全部下载'], ['active', '进行中'], ['ready', '已下载'], ['failed', '失败'], ['cache', '播放缓存'],
] as const;
type Filter = typeof filters[number][0];
const active = (e: OfflineEntry) => e.status === 'queued' || e.status === 'transferring';
const emptyTitle: Record<Filter, string> = {
  download: '还没有下载', active: '没有进行中的下载', ready: '还没有已下载的歌', failed: '没有失败的下载', cache: '还没有播放缓存',
};

function matches(entry: OfflineEntry, filter: Filter) {
  if (filter === 'cache') return entry.kind === 'cache';
  return entry.kind === 'download' && (filter === 'download' || (filter === 'active' ? active(entry) : entry.status === filter));
}

export function OfflineShelf({ entries, generation }: { entries: OfflineEntry[]; generation: number }) {
  const [filter, setFilter] = useState<Filter>('download');
  const visible = entries.filter(entry => matches(entry, filter));
  return (
    <>
      <div className="shelf-bar">
        <div className="seg seg-sm" role="tablist" aria-label="离线筛选">
          {filters.map(([key, label]) => (
            <button key={key} role="tab" aria-selected={key === filter} className={key === filter ? 'on' : ''} onClick={() => setFilter(key)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {visible.length ? (
        <div className="tracks with-covers no-album" role="list" aria-label={filter === 'cache' ? '播放缓存' : '下载列表'}>
          {visible.map((entry, i) => <OfflineRow key={entry.id} entry={entry} number={i + 1} generation={generation} />)}
        </div>
      ) : (
        <Empty title={emptyTitle[filter]}>
          {filter === 'download' && <p className="muted">在曲目菜单里点「下载」，就会放到这里。</p>}
          {filter === 'cache' && <p className="muted">在唱机调校中开启自动缓存，听过的歌会留在这里。</p>}
        </Empty>
      )}
    </>
  );
}

function OfflineRow({ entry, number, generation }: { entry: OfflineEntry; number: number; generation: number }) {
  const [busy, setBusy] = useState(false);
  const { name, status, bytes, writtenBytes } = entry;
  const percentage = bytes > 0 ? Math.min(100, Math.floor(100 * writtenBytes / bytes)) : 0;
  const downloading = active(entry);
  const action = downloading ? '取消' : '删除';
  const info = {
    queued: '排队中', transferring: writtenBytes >= bytes ? '校验中' : '传输中 ' + percentage + '%',
    ready: '可离线播放', failed: '失败',
  }[status];

  async function change(retry: boolean) {
    if (busy || generation !== offlineAccountGeneration()) return;
    setBusy(true);
    try {
      if (retry) await enqueueOfflineDownload(offlineEntryTrack(entry), entry.quality);
      else await removeOfflineAudio(entry.id);
    } catch (e) {
      if (generation === offlineAccountGeneration()) toast(offlineAudioError(e), { tone: 'error' });
    } finally {
      setBusy(false);
    }
  }
  const play = () => { if (generation === offlineAccountGeneration()) playOfflineEntry(entry); };

  return (
    <div role="listitem" aria-label={name} className="track" onClick={status === 'ready' ? play : undefined}>
      <span className="no"><span>{String(number).padStart(2, '0')}</span></span>
      <span className="name">
        <span className="name-text">
          <span className="t">{name}</span>
          <span className="sub">{entry.artist} · {formatTime(entry.durationMs)}</span>
          <span className="sub">
            实际 {entry.rendition === 'mining' ? 'Mining 声场' : <QualityMark option={qualityOf(entry.level)} withLabel />}
            {entry.quality !== entry.level && ' · 所选 ' + qualityOf(entry.quality).label}
          </span>
          <span className="sub" title={status === 'failed' && entry.error ? offlineAudioError(entry.error) : undefined}>
            {info}{status === 'failed' && entry.error && ' · ' + offlineAudioError(entry.error)}
            {status === 'ready' && ' · ' + formatBytes(bytes)}
            {status === 'transferring' && ' · ' + (formatBytes(writtenBytes) || '0 KB') + ' / ' + formatBytes(bytes)}
          </span>
          {status === 'transferring' && (
            <span className="bar-track" role="progressbar" aria-label={name + '传输进度'} aria-valuenow={percentage} aria-valuemin={0} aria-valuemax={100}>
              <span className="bar-fill" style={{ transform: 'scaleX(' + percentage / 100 + ')' }} />
            </span>
          )}
        </span>
      </span>
      <span className="row-actions">
        {status === 'ready' && <button className="icon-btn" aria-label={'播放 ' + name} title="播放" onClick={e => { e.stopPropagation(); play(); }}><Icon name="play" /></button>}
        {status === 'failed' && entry.kind === 'download' && (
          <button className="icon-btn" disabled={busy} aria-label={'重试 ' + name} title="重试" onClick={() => void change(true)}><Icon name="undo" /></button>
        )}
      </span>
      <span className="dur">
        <button className="icon-btn" disabled={busy} aria-label={action + ' ' + name} title={action} onClick={e => { e.stopPropagation(); void change(false); }}>
          <Icon name={downloading ? 'close' : 'trash'} />
        </button>
      </span>
    </div>
  );
}
