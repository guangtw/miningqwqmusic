import type { KernelBank } from './graph';

/**
 * Mining 声场的卷积核。
 *
 * 核由第三方测量数据派生，不进仓库（.gitignore 了 public/audio/mining-kernels.json）。
 * 部署时把冻结页里的 `bank` 原样放到下面的地址；格式就是冻结页的
 * `{"<采样率>": ["<base64 Float32 中置>", "<中置交叉>", "<侧向>"]}`。
 * 只认冻结验收过的那一份：哈希和 docs/mining-spatial/sha256.json 的 kernel-bank 不一致就不用，
 * Mining 退回不可用，播放照旧按原声走。换核要重新验收。
 */
export const KERNEL_URL = process.env.NEXT_PUBLIC_MINING_KERNEL_URL || '/audio/mining-kernels.json';
export const KERNEL_SHA256 = '2c837afa6cd75dc0574f92344847d09112825fe88a5712f3940a8cd799279357';

export type KernelState =
  | { status: 'ready'; bank: KernelBank }
  | { status: 'missing' | 'mismatch' | 'unverifiable' | 'error'; bank: null };

async function sha256Hex(text: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function isBank(x: unknown): x is KernelBank {
  if (!x || typeof x !== 'object') return false;
  const entries = Object.entries(x as Record<string, unknown>);
  return entries.length > 0 && entries.every(([rate, list]) =>
    Number.isFinite(Number(rate)) && Array.isArray(list) && list.length >= 3 && list.every((s) => typeof s === 'string'));
}

let pending: Promise<KernelState> | null = null;

/** 取一次、校验一次，结果整个页面生命周期复用；失败（缺文件、网络）下次再试 */
export function loadKernels(expected = KERNEL_SHA256): Promise<KernelState> {
  if (pending) return pending;
  const attempt = (async (): Promise<KernelState> => {
    let res: Response;
    try {
      res = await fetch(KERNEL_URL, { cache: 'force-cache' });
    } catch {
      return { status: 'error', bank: null };
    }
    if (res.status === 404) return { status: 'missing', bank: null };
    if (!res.ok) return { status: 'error', bank: null };
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return { status: 'mismatch', bank: null };
    }
    if (!isBank(data)) return { status: 'mismatch', bank: null };
    const hash = await sha256Hex(JSON.stringify(data));
    if (hash === null) return { status: 'unverifiable', bank: null };
    if (hash !== expected) return { status: 'mismatch', bank: null };
    return { status: 'ready', bank: data };
  })();
  pending = attempt;
  void attempt.then((s) => { if (s.status === 'error') pending = null; });
  return attempt;
}

/** 测试用 */
export function resetKernelCache() {
  pending = null;
}
