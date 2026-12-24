import { useId, useState, useSyncExternalStore } from 'react';
import { coverOf } from '../api';
import { artistNames } from '../lib/format';
import { getSettings, subscribeSettings } from '../lib/settings';
import { useStore } from '../lib/store';
import { useMiningGains, type GainRow } from '../lib/useMiningGains';
import { currentTrack, miningGainUrl, playerStore, retrySound, setSound, toggle } from '../player/player';
import { uiStore } from '../player/ui';
import { Icon } from './Icon';
import { Shell } from './PlaylistDialogs';
import { Vinyl } from './Vinyl';

const bands = [25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800,
  1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];
const frequency = (i: number) => bands[i] < 1000 ? bands[i] + ' Hz' : bands[i] / 1000 + ' kHz';
const db = (n: number) => (n > 0 ? '+' : '') + n.toFixed(1);
const left = (i: number) => i / 29 * 100 + '%';

// Bounded control points. Missing references leave a gap, never a made-up zero.
function curves(row: GainRow) {
  let line = '', area = '';
  row.forEach((value, i) => {
    if (value === null) return;
    const x = i * 30;
    const previous = row[i - 1];
    const segment = previous == null ? 'M' + x + ' ' + value :
      'C' + (x - 17) + ' ' + previous + ' ' + (x - 13) + ' ' + value + ' ' + x + ' ' + value;
    line += segment;
    area += previous == null ? 'M' + x + ' 200L' + x + ' ' + value : segment;
    if (row[i + 1] == null) area += 'L' + x + ' 200Z';
  });
  return { line, area };
}

function GainPlot({ url, open }: { url: string; open: boolean }) {
  const { row, failed, scale } = useMiningGains(url, open);
  const [band, select] = useState<number | null>(null);
  const id = useId().replace(/:/g, '');
  const dry = row?.slice(0, 30) ?? [];
  const wet = row?.slice(30) ?? [];
  const { center = -40, spread = 8 } = scale ?? {};
  // Keep the original contour and give small changes room to move. Only the
  // drawing is magnified. Zero change still puts both curves on the same point.
  const baseline = dry.map(n => n == null ? null : 100 - 130 / Math.PI * Math.atan((n - center) / spread));
  const enhanced = wet.map((n, i) => {
    const source = dry[i], ref = baseline[i];
    if (n == null || source == null || ref == null) return null;
    return ref - 34 * Math.tanh((n - source) / 1.25);
  });
  const original = curves(baseline);
  const processed = curves(enhanced);
  const paired = enhanced.some((n, i) => n == null && baseline[i] != null)
    ? curves(baseline.map((n, i) => enhanced[i] == null ? null : n)) : original;
  const at = band ?? 16;
  const before = dry[at], after = wet[at];
  const change = before == null || after == null ? '—' : db(after - before) + ' dB';
  const message = !row ? (failed ? '暂时无法读取频谱' : '正在同步频谱…') :
    row.every(n => n === null) ? '这一段太轻，暂无读数' : '';
  return (
    <section className="gain" aria-label="实时频谱">
      <div className="gain-head">
        <span className="dry">原声</span><span className="wet">Mining</span>
        {band === null ? <small>差异放大</small> : <span className="gain-value mono">{frequency(at)}　{change}</span>}
      </div>
      <div className="gain-chart mono" onPointerLeave={e => { if (e.pointerType === 'mouse') select(null); }}
        onPointerMove={e => {
          const rect = e.currentTarget.getBoundingClientRect();
          select(Math.max(0, Math.min(29, Math.round(29 * (e.clientX - rect.left) / rect.width))));
        }}>
        <svg aria-hidden="true" viewBox="0 0 870 200" preserveAspectRatio="none">
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop stopColor="currentColor" stopOpacity=".24" />
              <stop offset="1" stopColor="currentColor" stopOpacity=".015" />
            </linearGradient>
          </defs>
          <path d={processed.area} fill={'url(#' + id + ')'} />
          <path d={paired.area + processed.area} fillRule="evenodd" fill="currentColor" opacity=".32" />
          <path className="dry" d={original.line} stroke="currentColor" strokeWidth="1.7" strokeDasharray="4 4" fill="none" />
          <path className="wet" d={processed.line} fill="none" stroke="currentColor" strokeWidth="2.5" />
        </svg>
        {band !== null && <div className="gain-cursor" style={{ left: left(at) }}>
          {baseline[at] != null && <i className="dry" style={{ top: baseline[at] / 2 + '%' }} />}
          {enhanced[at] != null && <i className="wet" style={{ top: enhanced[at] / 2 + '%' }} />}
        </div>}
        <input type="range" min="0" max="29" value={at} aria-label="查看频段"
          aria-valuetext={frequency(at) + '，增益 ' + change} onBlur={() => select(null)}
          onFocus={() => select(at)} onChange={e => select(e.target.valueAsNumber)} />
        {message && <span className="gain-message">{message}</span>}
      </div>
      <div className="gain-key"><span>低频</span><span>中频</span><span>高频</span></div>
    </section>
  );
}

function MiningContent({ open }: { open: boolean }) {
  const track = useStore(playerStore, currentTrack);
  const playing = useStore(playerStore, s => s.playing);
  const url = useStore(playerStore, miningGainUrl);
  const mining = useStore(playerStore, s => s.mining);
  const settings = useSyncExternalStore(subscribeSettings, getSettings);
  const selected = settings.sound === 'mining' && settings.quality === 'hires';
  return (
    <>
      <header className="mining-intro">
        <Vinyl className="mining-disc" cover={track && coverOf(track)} spinning={playing && open} />
        <h2 id="mining-title">Mining <sup>V6</sup></h2>
        <h3>神经网络声场</h3>
        <p>人声居中，乐器向两侧展开。</p>
      </header>
      {track && <div className="mining-track">
        <button type="button" className="icon-btn" onClick={toggle} aria-label={playing ? '暂停' : '播放'}>
          <Icon name={playing ? 'pause' : 'play'} />
        </button>
        <strong>{track.name}</strong>
        <span>{artistNames(track.artists)}</span>
      </div>}
      {url ? <GainPlot url={url} key={url} open={open} /> :
        <div className="mining-start">
          <h3>对比原声与 Mining</h3>
          <p>Mining 在云端分辨人声与伴奏，随旋律调整低频的力度和人声的亮度。开启后，可以边听边看它对这首歌的调整。</p>
          {!selected ? <button className="btn solid" onClick={() => setSound('mining')}>启用 Mining</button> :
            mining === 'unavailable' ? <button className="btn ghost" onClick={retrySound}>本曲暂不可用，重试</button> :
            <p role="status">{mining === 'resolving' ? '正在准备云端音频…' : mining === 'ready' ?
              '当前音频没有可用的增益数据。' : '已选择 Mining，播放歌曲后查看实时增益。'}</p>}
        </div>}
    </>
  );
}

export function MiningDialog() {
  const open = useStore(uiStore, s => s.miningInfo);
  return (
    <Shell open={open} onClose={() => uiStore.set({ miningInfo: false })} labelledBy="mining-title" className="mining-dialog">
      <MiningContent open={open} />
    </Shell>
  );
}
