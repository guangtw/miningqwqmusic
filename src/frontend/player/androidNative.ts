/** Capability gate for the Android shell. A missing, stale or malformed bridge is unavailable. */
export interface AndroidNativeCapabilities {
  version: 1;
  nativePlayback: boolean;
  eq: boolean;
  mining: boolean;
  backgroundQueue: boolean;
}

const unavailable: AndroidNativeCapabilities = Object.freeze({
  version: 1, nativePlayback: false, eq: false, mining: false, backgroundQueue: false,
});

type Bridge = { version: number; capabilities(): Promise<unknown> };

export async function androidNativeCapabilities(): Promise<AndroidNativeCapabilities> {
  if (typeof window === 'undefined' || window.top !== window || window.location.origin !== 'https://echo.miningqwq.cn') return unavailable;
  const bridge = (window as unknown as { MiningNativePlayback?: Bridge }).MiningNativePlayback;
  if (!bridge || bridge.version !== 1 || typeof bridge.capabilities !== 'function') return unavailable;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      bridge.capabilities(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 2000); }),
    ]);
    if (!value || typeof value !== 'object') return unavailable;
    const caps = value as Record<string, unknown>;
    if (caps.version !== 1 || ['nativePlayback', 'eq', 'mining', 'backgroundQueue'].some(key => typeof caps[key] !== 'boolean')) return unavailable;
    if (!caps.nativePlayback) return unavailable;
    return { version: 1, nativePlayback: true, eq: caps.eq as boolean,
      mining: caps.mining as boolean, backgroundQueue: caps.backgroundQueue as boolean };
  } catch { return unavailable; } finally { if (timer !== undefined) clearTimeout(timer); }
}
