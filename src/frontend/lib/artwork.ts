import { image } from '../config/site';

/** 网易云图床支持 ?param=WxH 缩略；可在配置里关掉 */
export function sized(url: string | undefined, px: number) {
  if (!url || !image.resizeParam || url.startsWith('data:') || url.includes('param=') || !/music\.126\.net/.test(url))
    return url;
  return `${url}${url.includes('?') ? '&' : '?'}param=${px}y${px}`;
}

/** 同一张图的身份：网易云图床会随机分到 p1~p4 等不同域名，去掉域名分片和查询参数再比 */
export function imageKey(url: string) {
  return url.replace(/^https?:\/\/p\d+\.music\.126\.net/, '126:').split('?')[0];
}
