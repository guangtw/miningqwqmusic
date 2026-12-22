import { useEffect, useState } from 'react';
import { coverOf, music, type DiscoverBlock, type DiscoverItem } from '../api';
import { Card, DiscoverCard, discoverActivate } from '../components/Cards';
import { Cover } from '../components/Cover';
import { Icon } from '../components/Icon';
import { MiniTrack } from '../components/MiniTrack';
import { useFullRows, useRail } from '../components/Rail';
import { ErrorState, Loading } from '../components/States';
import { Vinyl } from '../components/Vinyl';
import { epigraph as epigraphCfg, homeLayout, site, type BlockLayout } from '../config/site';
import { libraryStore } from '../lib/account';
import { resolveDiscover } from '../lib/discover';
import { cachedEpigraph, todaysEpigraph, type Epigraph } from '../lib/epigraph';
import { artistNames, dayKey, formatTime } from '../lib/format';
import { markHero, setPreview } from '../lib/motion';
import { quickPlay, type QuickPlayType } from '../lib/quickPlay';
import { useRoomLight } from '../lib/roomLight';
import { href, navigate } from '../lib/router';
import { useStore } from '../lib/store';
import { useAsync } from '../lib/useAsync';
import { playList, playTrack } from '../player/player';

function layoutOf(block: DiscoverBlock): BlockLayout {
  const byId = homeLayout.byBlockId[block.id];
  if (byId) return byId;
  const counts = new Map<string, number>();
  for (const it of block.items) counts.set(it.type, (counts.get(it.type) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] as DiscoverItem['type'] | undefined;
  return (top && homeLayout.byItemType[top]) || 'grid';
}

function pickFeature(blocks: DiscoverBlock[]): DiscoverItem | undefined {
  const preferred = blocks.find((b) => b.id === homeLayout.featureBlockId);
  const fallback = blocks.find((b) => layoutOf(b) === 'grid' && b.items.some((i) => resolveDiscover(i).kind === 'link'));
  return (preferred ?? fallback)?.items.find((i) => resolveDiscover(i).kind === 'link');
}

function SectionHead({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="section-head reveal">
      <h2>{title}</h2>
      {children}
    </div>
  );
}

/** 封面故事：大封套 + 慢慢滑出的唱片 */
function Feature({ item }: { item: DiscoverItem }) {
  const action = resolveDiscover(item);
  useRoomLight(item.coverUrl);
  if (action.kind !== 'link') return null;

  const open = (e: React.MouseEvent) => {
    const cover = (e.currentTarget.closest('.feature') as HTMLElement).querySelector<HTMLElement>('.feature-art .sleeve');
    markHero(cover, action.heroKey);
    setPreview(action.heroKey, { title: item.title, coverUrl: item.coverUrl, subtitle: item.subtitle });
  };


  return (
    <article className="feature">
      <a className="feature-art" href={action.to} onClick={open} aria-label={item.title}>
        <Vinyl cover={item.coverUrl} className="feature-vinyl tucked" labelPx={300} spinning />
        <Cover src={item.coverUrl} alt="" size={800} className="sleeve" />
      </a>
      <div className="feature-text">
        <h1 className="feature-title">{item.title}</h1>
        {item.subtitle && <p className="feature-sub">{item.subtitle}</p>}
        <div className="actions">
          <button className="btn solid" onClick={() => item.targetId && void quickPlay(item.type as QuickPlayType, item.targetId)}>
            <Icon name="play" /> 放上唱机
          </button>
          <a className="btn ghost" href={action.to} onClick={open}>
            翻开 <Icon name="arrow" />
          </a>
        </div>
      </div>
    </article>
  );
}

function BannerStrip({ items, className, railRef }: { items: DiscoverItem[]; className: string; railRef: React.Ref<HTMLDivElement> }) {
  return (
    <div ref={railRef} className={`banner-strip ${className}`}>
      {items.map((it, i) => {
        const action = resolveDiscover(it);
        const onActivate = discoverActivate(action);
        return (
          <a
            key={it.id}
            className={`banner reveal ${action.kind === 'none' ? 'inert' : ''}`}
            style={{ '--i': i } as React.CSSProperties}
            href={action.kind === 'link' ? action.to : action.kind === 'external' ? action.url : '#'}
            onClick={(e) => {
              if (onActivate) {
                e.preventDefault();
                onActivate();
              }
            }}
          >
            <Cover src={it.coverUrl} alt="" size={800} />
            <span className="banner-cap">
              <span>{it.subtitle}</span>
              <b>{it.title}</b>
            </span>
          </a>
        );
      })}
    </div>
  );
}

function ChartList({ items }: { items: DiscoverItem[] }) {
  return (
    <ol className="chart-list">
      {items.map((it, i) => {
        const action = resolveDiscover(it);
        const act = discoverActivate(action);
        return (
          <li key={it.id} className="reveal" style={{ '--i': i } as React.CSSProperties}>
            <a
              href={action.kind === 'link' ? action.to : '#'}
              onClick={(e) => {
                if (act) {
                  e.preventDefault();
                  return act();
                }
                if (action.kind === 'link') {
                  markHero(e.currentTarget.querySelector<HTMLElement>('.cover'), action.heroKey);
                  setPreview(action.heroKey, { title: it.title, coverUrl: it.coverUrl });
                }
              }}
            >
              <span className="chart-no">{i + 1}</span>
              <Cover src={it.coverUrl} alt="" size={120} />
              <span className="chart-text">
                <b>{it.title}</b>
                {it.subtitle && <span className="muted">{it.subtitle}</span>}
              </span>
              <Icon name="arrow" />
            </a>
          </li>
        );
      })}
    </ol>
  );
}

/** 最近放过的，回来就能接着听。一首都没放过时整块不出现 */
function Resume() {
  const recent = useStore(libraryStore, (s) => s.recent);
  // 进首页那一刻的顺序：在这里点歌会改「最近播放」，列表要是跟着重排，手底下的歌就跑了
  const [list] = useState(() => recent);
  const shown = (list.length ? list : recent).slice(0, 8);
  const grid = useFullRows(shown.length);
  if (!shown.length) return null;
  return (
    <section className="section section-resume">
      <SectionHead title="接着听">
        <a className="text-btn" href={href.library()}>
          最近播放
        </a>
      </SectionHead>
      <div ref={grid.ref} className="mini-tracks">
        {shown.slice(0, grid.visible).map((t, i) => (
          <MiniTrack key={t.id} id={t.id} title={t.name} sub={artistNames(t.artists)} coverUrl={coverOf(t)} index={i} onPlay={() => playList(shown, i)} />
        ))}
      </div>
    </section>
  );
}

function Block({ block, skip }: { block: DiscoverBlock; skip?: string }) {
  const layout = layoutOf(block);
  const items = block.items.filter((i) => i.id !== skip).slice(0, homeLayout.limits[layout]);
  if (!items.length) return null;
  if (layout === 'banner' || layout === 'shelf') return <RailBlock layout={layout} title={block.title} items={items} />;
  if (layout === 'grid' || layout === 'list') return <GridBlock title={block.title} items={items} />;
  return (
    <section className={`section section-${layout}`}>
      <SectionHead title={block.title} />
      <ChartList items={items} />
    </section>
  );
}

/** 横排：左右翻页，或者展开成网格一次看完 */
function RailBlock({ layout, title, items }: { layout: 'banner' | 'shelf'; title: string; items: DiscoverItem[] }) {
  const rail = useRail();
  return (
    <section className={`section section-${layout}`}>
      <SectionHead title={title}>
        {rail.controls}
      </SectionHead>
      {layout === 'banner' ? (
        <BannerStrip items={items} className={rail.className} railRef={rail.ref} />
      ) : (
        <div ref={rail.ref} className={`shelf ${rail.className}`}>
          {items.map((it, i) => (
            <DiscoverCard key={it.id} item={it} index={i} />
          ))}
        </div>
      )}
    </section>
  );
}

/** 网格：只露整行，不让最后一行孤零零剩一张 */
function GridBlock({ title, items }: { title: string; items: DiscoverItem[] }) {
  const grid = useFullRows(items.length);
  return (
    <section className="section section-grid">
      <SectionHead title={title}>
        {grid.controls}
      </SectionHead>
      <div ref={grid.ref} className="grid-cards">
        {items.slice(0, grid.visible).map((it, i) => (
          <DiscoverCard key={it.id} item={it} index={i} />
        ))}
      </div>
    </section>
  );
}

/** 把一句话拆成逐个浮现的小块：中文按字，英文按词（避免单词被拆到两行） */
function tokens(text: string) {
  return text.match(/[A-Za-z0-9'’\-]+|\s+|./gu) ?? [];
}

/**
 * 页眉：每天一句歌词，轻轻放在最上面，不和下面的唱片抢主角。
 * 下面一行是出处和它在歌里出现的时刻，点一下就从这一句听起。同一天固定，第二天自动换。
 */
function EpigraphHead({ source, ready }: { source?: DiscoverItem; ready: boolean }) {
  // undefined = 还在挑；null = 没挑到，用兜底句
  const [ep, setEp] = useState<Epigraph | null | undefined>(() => cachedEpigraph() ?? undefined);
  useEffect(() => {
    if (ep !== undefined || !ready) return;
    let alive = true;
    todaysEpigraph(source).then(
      (e) => alive && setEp(e),
      () => alive && setEp(null),
    );
    return () => {
      alive = false;
    };
  }, [ready, source?.targetId]); // eslint-disable-line react-hooks/exhaustive-deps

  const loading = ep === undefined;
  // 这句歌词在歌里出现的时刻；没有时间轴时只写出处
  const moment = ep?.timeMs != null ? formatTime(ep.timeMs) : '';
  const text = loading ? '' : (ep?.text ?? epigraphCfg.fallback);
  const play = () => ep && playTrack(ep.track, ep.timeMs != null ? Math.max(0, ep.timeMs - epigraphCfg.playLeadMs) : undefined);
  let c = 0;

  return (
    <figure className={`epigraph ${loading ? 'is-loading' : ''}`}>
      <div className="epigraph-line">
        <blockquote className="epigraph-text" aria-label={text} lang={/\p{Script=Han}/u.test(text) ? undefined : 'en'}>
          {text && (
            <span aria-hidden="true">
              {tokens(text).map((t, i) =>
                /^\s+$/.test(t) ? (
                  t
                ) : (
                  <span key={i} className="ch" style={{ '--c': c++ } as React.CSSProperties}>
                    {t}
                  </span>
                ),
              )}
            </span>
          )}
        </blockquote>
        {ep?.translation && <span className="epigraph-tr">{ep.translation}</span>}
      </div>
      <figcaption className="epigraph-meta">
        <span className="epigraph-label">{epigraphCfg.label}</span>
        {ep && (
          <button className="epigraph-src" style={{ '--c': c } as React.CSSProperties} onClick={play} aria-label={`从 ${moment || '头'} 开始播放《${ep.track.name}》`} title={moment ? '从这一句开始听' : undefined}>
            <Icon name="play" />
            <span>《{ep.track.name}》{ep.track.artists.map((a) => a.name).join(' / ')}</span>
            {moment && <span className="mono">{moment}</span>}
          </button>
        )}
      </figcaption>
    </figure>
  );
}

export function Home() {
  const { data, error, loading, reload } = useAsync(() => music.discoverHome(), [], 'discover');
  const feature = data && pickFeature(data.blocks);
  const kw = data?.searchAssist.defaultKeyword;

  return (
    <div className="page home">
      <header className="masthead reveal">
        <EpigraphHead source={feature} ready={!loading} />
        <div className="masthead-meta">
          {kw && (
            <a className="masthead-ask" href={href.search(kw)}>
              今天想听「{kw}」吗 <Icon name="arrow" />
            </a>
          )}
        </div>
      </header>

      {loading && <Loading rows={8} />}
      {error && <ErrorState error={error} onRetry={reload} />}

      {data && (
        <>
          {feature && <Feature item={feature} />}
          <Resume />
          {data.blocks.map((b) => (
            <Block key={b.id} block={b} skip={feature?.id} />
          ))}
          {!data.blocks.length && (
            <section className="section">
              <p className="muted">后端暂时没有推荐内容。去搜索看看？</p>
              <Card title="搜索" to={href.search()} onActivate={() => navigate(href.search())} />
            </section>
          )}
          <footer className="colophon mono">
            <span>
              {site.name} · {dayKey().replace(/-/g, '.')}
            </span>
            <span>{site.footerNote}</span>
          </footer>
        </>
      )}
    </div>
  );
}
