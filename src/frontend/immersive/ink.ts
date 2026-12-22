// 画布上的字不会像网页那样等字体下载完再自己换上：画下去是什么样就一直是什么样。
// 站里的汉字是按页面用字分片下载的（assets/fonts/glow-sans-sc），所以落笔之前先把这几个字要来。
const PATIENCE = 1500;
const asked = new Map<string, number>();

/** 这几个字能落笔了吗。没到就去要，最多等一秒半；要不来就用设备自己的字 */
export function inkReady(font: string, text: string): boolean {
  if (!document.fonts || !text.trim()) return true;
  try {
    if (document.fonts.check(font, text)) return true;
  } catch {
    return true;
  }
  const key = `${font}|${text}`;
  const since = asked.get(key);
  if (since === undefined) {
    asked.set(key, performance.now());
    void loadInk(font, text);
    return false;
  }
  return performance.now() - since > PATIENCE;
}

export async function loadInk(font: string, text: string): Promise<void> {
  if (!document.fonts || !text.trim()) return;
  await Promise.race([document.fonts.load(font, text).catch(() => []), new Promise((r) => setTimeout(r, PATIENCE))]);
}
