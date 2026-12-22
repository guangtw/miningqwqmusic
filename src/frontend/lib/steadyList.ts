/**
 * 列表开着的时候，去掉一项不让它立刻消失、别的行也不跳位：
 * 已经摆出来的留在原位，新来的插到它前一项后面（没有前一项就放最前）。
 * shown 是屏幕上的，live 是现在真正有的
 */
export function keepInPlace<T extends { id: string }>(shown: T[], live: T[]): T[] {
  const fresh = new Map(live.map((x) => [x.id, x]));
  const next = shown.map((x) => fresh.get(x.id) ?? x);
  const at = new Set(next.map((x) => x.id));
  live.forEach((x, i) => {
    if (at.has(x.id)) return;
    const before = i ? next.findIndex((y) => y.id === live[i - 1].id) : -1;
    next.splice(before + 1, 0, x);
    at.add(x.id);
  });
  return next;
}
