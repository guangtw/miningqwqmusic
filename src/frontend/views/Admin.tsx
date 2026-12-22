import { useEffect, useState } from 'react';
import { Icon } from '../components/Icon';
import { Empty, ErrorState, Loading } from '../components/States';
import { authStore } from '../lib/account';
import { grantAuthorization, listAuthorizedUsers, revokeAuthorization, type AuthorizedUser } from '../lib/membership';
import { href, useRoute } from '../lib/router';
import { FamiliarAdmin } from './AdminFamiliar';
import { MembershipAdmin } from './AdminMembership';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';

const nameOf = (u: AuthorizedUser) => u.nickname || u.email.split('@')[0];
const PRESENCE_REFRESH_MS = 15_000;
const lastSeenFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' });

function stateText(u: AuthorizedUser) {
  const a = u.playbackAuthorization;
  if (!a.enabled) return '未授权';
  const when = a.grantedAt ? ` · ${a.grantedAt.slice(0, 10)}` : '';
  return a.source === 'invite' ? `邀请码${a.inviteLabel ? `「${a.inviteLabel}」` : ''}${when}` : `手动开通${when}`;
}

function MemberPresence({ presence }: { presence: AuthorizedUser['presence'] }) {
  if (!presence) return <span className="a">在线状态暂不可用</span>;
  const { online, lastSeenAt, nowPlaying } = presence;
  const song = nowPlaying?.artist ? `${nowPlaying.name} · ${nowPlaying.artist}` : nowPlaying?.name;
  return (
    <span className="a admin-activity">
      {online ? <><strong>在线</strong> · {song ? `正在听 ${song}` : '未在播放'}</> : '离线'}
      <br />
      最后上线 {lastSeenAt ? <time dateTime={lastSeenAt}>{lastSeenFormat.format(new Date(lastSeenAt))}</time> : '暂无记录'}
    </span>
  );
}

/** 会员管理（仅管理员）：会员名单里开通 / 撤销播放授权，会员申请里管名额和开关 */
export function AdminView() {
  const status = useStore(authStore, (s) => s.status);
  const role = useStore(authStore, (s) => s.user?.role);
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<AuthorizedUser[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const allowed = status === 'authenticated' && role === 'admin';
  const rawTab = useRoute().query.get('tab');
  const tab = rawTab === 'apply' || rawTab === 'familiar' ? rawTab : 'members';

  // 输入停 300ms 再查，之后定时更新，离开名单或换查询时取消请求。
  useEffect(() => {
    if (!allowed || tab !== 'members') return;
    const ctrl = new AbortController();
    async function refreshRows() {
      try {
        const users = await listAuthorizedUsers(q, ctrl.signal);
        if (ctrl.signal.aborted) return;
        setRows((previous) => {
          const authorizations = new Map(previous?.map((user) => [user.id, user.playbackAuthorization]));
          return users.map((user) => {
            const latest = authorizations.get(user.id);
            return latest && latest.version > user.playbackAuthorization.version ? { ...user, playbackAuthorization: latest } : user;
          });
        });
        setError(null);
      } catch (error) {
        if (!ctrl.signal.aborted) setError(error as Error);
      } finally {
        if (!ctrl.signal.aborted) t = setTimeout(() => void refreshRows(), PRESENCE_REFRESH_MS);
      }
    }
    setError(null);
    let t = setTimeout(() => void refreshRows(), q ? 300 : 0);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [q, allowed, tick, tab]);

  const flip = async (u: AuthorizedUser) => {
    setBusy(u.id);
    try {
      const snap = u.playbackAuthorization.enabled ? await revokeAuthorization(u.id) : await grantAuthorization(u.id);
      setRows((rs) => rs?.map((r) => (r.id === u.id ? { ...r, playbackAuthorization: snap } : r)) ?? rs);
      toast(snap.enabled ? `给 ${nameOf(u)} 开通了。` : `撤销了 ${nameOf(u)} 的授权。`);
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    } finally {
      setBusy(null);
    }
  };

  if (status === 'checking') return <div className="page"><Loading /></div>;
  if (!allowed) {
    return (
      <div className="page">
        <Empty title="这一页只对管理员开放">
          <a className="btn" href={href.account()} style={{ marginTop: 18 }}>
            回个人中心
          </a>
        </Empty>
      </div>
    );
  }

  const granted = rows?.filter((r) => r.playbackAuthorization.enabled).length ?? 0;

  return (
    <div className="page">
      <header className="page-head reveal">
        <div className="kicker">管理</div>
        <h1 className="page-title">会员管理</h1>
        <p className="muted small" style={{ marginTop: 14 }}>
          {tab === 'familiar'
            ? '熟人暗号：题目、时期和资格。资格只说明对上过暗号，不代表核实过现实身份，也不会开通会员。'
            : tab === 'apply'
            ? '会员申请按名额自动发码：正常发放后不超过 9 人，10 到 15 是软限制区，15 是硬顶。'
            : '开通后对方可以放灰色歌曲。改动立刻生效，对方正在放的歌会按新权限重新取音源。在线状态自动更新，播放器断开连接约 2 分钟后显示离线。'}
        </p>
      </header>
      <div className="seg admin-tabs" role="tablist" aria-label="会员管理">
        <a role="tab" href={href.admin()} aria-selected={tab === 'members'} className={tab === 'members' ? 'on' : ''}>
          会员名单
        </a>
        <a role="tab" href={`${href.admin()}?tab=apply`} aria-selected={tab === 'apply'} className={tab === 'apply' ? 'on' : ''}>
          会员申请
        </a>
        <a role="tab" href={`${href.admin()}?tab=familiar`} aria-selected={tab === 'familiar'} className={tab === 'familiar' ? 'on' : ''}>
          熟人暗号
        </a>
      </div>
      {tab === 'familiar' ? (
        <FamiliarAdmin />
      ) : tab === 'apply' ? (
        <MembershipAdmin />
      ) : (
        <>

      <div className="admin-bar reveal" style={{ '--i': 1 } as React.CSSProperties}>
        <label className="admin-search">
          <Icon name="search" size={18} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="按邮箱或昵称找人" aria-label="搜索用户" />
        </label>
        {rows && (
          <span className="mono faint small">
            {rows.length} 人{rows.length === 50 ? '（最多显示 50）' : ''} · 已授权 {granted}
          </span>
        )}
      </div>

      {error ? (
        <ErrorState error={error} onRetry={() => setTick((n) => n + 1)} />
      ) : !rows ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Empty title="没找到这个人">
          <p className="muted">试试邮箱的一部分。</p>
        </Empty>
      ) : (
        <div className="admin-list" role="list">
          {rows.map((u, i) => (
            <div key={u.id} role="listitem" className={`admin-row ${i < 24 ? 'reveal' : ''}`} style={{ '--i': i } as React.CSSProperties}>
              <span className="admin-initial" aria-hidden="true">
                {nameOf(u).slice(0, 1).toUpperCase()}
              </span>
              <span className="admin-who">
                <span className="t">
                  {nameOf(u)}
                  {u.role === 'admin' && <span className="admin-tag mono">管理员</span>}
                </span>
                <span className="a">{u.email}</span>
                <MemberPresence presence={u.presence} />
              </span>
              <span className={`admin-state ${u.playbackAuthorization.enabled ? 'on' : ''}`}>{stateText(u)}</span>
              <button
                className={`btn sm ${u.playbackAuthorization.enabled ? '' : 'solid'}`}
                disabled={busy === u.id}
                onClick={() => void flip(u)}
              >
                {busy === u.id ? '处理中…' : u.playbackAuthorization.enabled ? '撤销' : '开通'}
              </button>
            </div>
          ))}
        </div>
      )}
        </>
      )}
    </div>
  );
}
