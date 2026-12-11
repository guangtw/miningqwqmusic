// 线性图标，统一 24×24、1.6 描边。
const paths = {
  play: <path d="M7 4.5v15l12.5-7.5z" fill="currentColor" stroke="none" />,
  pause: (
    <g fill="currentColor" stroke="none">
      <rect x="6" y="4.5" width="4" height="15" />
      <rect x="14" y="4.5" width="4" height="15" />
    </g>
  ),
  prev: (
    <g>
      <path d="M18 5v14L8 12z" fill="currentColor" stroke="none" />
      <path d="M6 5v14" />
    </g>
  ),
  next: (
    <g>
      <path d="M6 5v14l10-7z" fill="currentColor" stroke="none" />
      <path d="M18 5v14" />
    </g>
  ),
  order: <path d="M4 7h12M4 12h12M4 17h8M18 14v6m0 0-2.5-2.5M18 20l2.5-2.5" />,
  loop: <path d="M4 11V9a3 3 0 0 1 3-3h12l-3-3M20 13v2a3 3 0 0 1-3 3H5l3 3" />,
  one: (
    <g>
      <path d="M4 11V9a3 3 0 0 1 3-3h12l-3-3M20 13v2a3 3 0 0 1-3 3H5l3 3" />
      <path d="M11 10.5l1.5-1v5" />
    </g>
  ),
  shuffle: <path d="M3 7h3.5c4 0 6.5 10 11 10H21m0 0-3-3m3 3-3 3M3 17h3.5c1.6 0 2.9-1.2 4-3M21 7h-3.5c-1.6 0-2.9 1.2-4 3M21 7l-3-3m3 3-3 3" />,
  heart: <path d="M12 20s-7.5-4.6-7.5-10A4.3 4.3 0 0 1 12 7.4 4.3 4.3 0 0 1 19.5 10c0 5.4-7.5 10-7.5 10z" />,
  heartFill: (
    <path
      d="M12 20s-7.5-4.6-7.5-10A4.3 4.3 0 0 1 12 7.4 4.3 4.3 0 0 1 19.5 10c0 5.4-7.5 10-7.5 10z"
      fill="currentColor"
    />
  ),
  volume: <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4zM15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" />,
  mute: <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4zM16 9.5l5 5m0-5-5 5" />,
  queue: <path d="M4 6h16M4 11h16M4 16h9M17 15v5l4-2.5z" />,
  lyrics: <path d="M5 4h10l4 4v12H5zM9 10h6M9 14h6M9 18h3" />,
  search: <path d="M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM20 20l-4.8-4.8" />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  plus: <path d="M12 5v14M5 12h14" />,
  down: <path d="M6 9l6 6 6-6" />,
  expand: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  left: <path d="M15 6l-6 6 6 6" />,
  right: <path d="M9 6l6 6-6 6" />,
  arrow: <path d="M5 12h14m-5-5 5 5-5 5" />,
  more: (
    <g fill="currentColor" stroke="none">
      <circle cx="5.5" cy="12" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="18.5" cy="12" r="1.6" />
    </g>
  ),
  listAdd: <path d="M4 6h12M4 11h12M4 16h7M17 14v6M14 17h6" />,
  link: <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />,
  edit: <path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4" />,
  check: <path d="M5 12.5l4.5 4.5L19 7" />,
  undo: <path d="M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />,
  card: <path d="M3.5 6.5h17v11h-17zM3.5 10h17M7 14.5h4" />,
  grip: (
    <g fill="currentColor" stroke="none">
      <circle cx="9" cy="6" r="1.4" />
      <circle cx="15" cy="6" r="1.4" />
      <circle cx="9" cy="12" r="1.4" />
      <circle cx="15" cy="12" r="1.4" />
      <circle cx="9" cy="18" r="1.4" />
      <circle cx="15" cy="18" r="1.4" />
    </g>
  ),
  trash: <path d="M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13" />,
  download: <path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19.5h14" />,
  notes: <path d="M6 4h9l3 3v13H6zM9 9h6M9 12.5h6M9 16h3" />,
  chorus: <path d="M4 12h2l2-5 3 10 3-8 2 5 2-2h2" />,
  // 心动模式专用（爱心只表示收藏）。两层同一条线：开着时底下那层变淡，上面那层像心电监护一样一段段扫过去（heartbeat.css）
  pulse: (
    <g>
      <path className="pulse-base" d="M3 12h4l2-6 4 12 2-6h6" />
      <path className="pulse-trace" d="M3 12h4l2-6 4 12 2-6h6" pathLength={1} />
    </g>
  ),
  people: <path d="M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c.6-3.4 3.2-5.5 6.5-5.5s5.9 2.1 6.5 5.5M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.8c2 .7 3.2 2.5 3.5 5.2" />,
  copy: <path d="M8 8h11v12H8zM5 16V4h11" />,
  userAdd: <path d="M10 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM3.5 20c.6-3.4 3.2-5.5 6.5-5.5 1.3 0 2.5.3 3.5.9M18 14v6M15 17h6" />,
  mail: <path d="M4 6.5h16v11H4zM4.5 7l7.5 6 7.5-6" />,
  share: <path d="M12 4v11M7.5 8.5 12 4l4.5 4.5M5 13.5v5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5v-5" />,
  chat: <path d="M4.5 18.8V6.5a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8.2zM8.5 9.5h7M8.5 12.5h4.5" />,
  send: <path d="M12 19V5.5M6.5 11 12 5.5l5.5 5.5" />,
  comment: <path d="M12 19.5c4.7 0 8.5-3.2 8.5-7.25S16.7 5 12 5s-8.5 3.2-8.5 7.25c0 1.8.8 3.5 2 4.7L5 20l3.6-1.2c1 .45 2.2.7 3.4.7z" />,
  sort: <path d="M8 5v14m0 0-3-3m3 3 3-3M16 19V5m0 0-3 3m3-3 3 3" />,
  user: <path d="M12 12a3.8 3.8 0 1 0 0-7.6 3.8 3.8 0 0 0 0 7.6zM4.8 20c.9-3.6 3.6-5.6 7.2-5.6s6.3 2 7.2 5.6" />,
  // 手机底部导航用：榜单（高低柱）、电台（收音机）、唱片架（一箱竖着插的唱片）
  chart: <path d="M5 20v-8M10 20V5M15 20v-6M20 20V9" />,
  radio: <path d="M4.5 9.5h15v10h-15zM8.5 9.5l7.5-5M9 15.2h.01M8.6 15.2a.4.4 0 1 0 .8 0 .4.4 0 1 0-.8 0M13 13.5h3.5M13 16.5h3.5" />,
  shelf: <path d="M4 12.5h16v7H4zM7 12.5V8M10.5 12.5V5.5M14 12.5V7M17.5 12.5V9.5" />,
  lock: <path d="M6 10.5h12v9H6zM8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5M12 14v2" />,
  unlock: <path d="M6 10.5h12v9H6zM8.5 10.5V8a3.5 3.5 0 0 1 6.7-1.4M12 14v2" />,
  type: <path d="M3 18.5 8 5.5l5 13M4.7 14h6.6M20.5 12v6.5M20.5 15.2a2.8 2.8 0 1 1-5.6 0 2.8 2.8 0 0 1 5.6 0z" />,
  disc: (
    <g>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="2.4" />
    </g>
  ),
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size }: { name: IconName; size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}
