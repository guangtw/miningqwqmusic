import { loadInk } from './ink';
import * as THREE from 'three';

/**
 * 「接下来」卡片：队列里接下来的几首，竖着排在场景右侧、一张比一张更远，
 * 只露封面和名字。指上去会迎出来，点一下就跳到那首。
 */

export interface UpNext {
  /** 队列下标 */
  index: number;
  id: string;
  name: string;
  artists: string;
  cover?: string;
}

const W = 480;
const H = 600;

function loadImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function ellipsize(ctx: CanvasRenderingContext2D, text: string, max: number) {
  if (ctx.measureText(text).width <= max) return text;
  const chars = [...text];
  while (chars.length && ctx.measureText(chars.join('') + '…').width > max) chars.pop();
  return chars.join('') + '…';
}

async function paint(item: UpNext, order: number, fonts: { display: string }): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const [img] = await Promise.all([item.cover ? loadImage(item.cover) : null, loadInk(`500 24px ${fonts.display}`, `接下来${item.name}${item.artists}`), loadInk(`400 24px ${fonts.display}`, item.artists)]);
  // 只有一张封面和两行字，不套框：封面自己就是一张封套
  ctx.save();
  roundRect(ctx, 0, 0, W, W, 18);
  ctx.clip();
  if (img) {
    const s = Math.min(img.naturalWidth, img.naturalHeight) || 1;
    ctx.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, W, W);
  } else {
    const g = ctx.createLinearGradient(0, 0, W, W);
    g.addColorStop(0, '#4a4a4e');
    g.addColorStop(1, '#1a1a1c');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, W);
  }
  ctx.restore();
  ctx.fillStyle = '#ffffff';
  ctx.font = `500 34px ${fonts.display}`;
  ctx.fillText(ellipsize(ctx, item.name, W - 8), 2, W + 52);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.6)';
  ctx.font = `400 27px ${fonts.display}`;
  // 「接下来」只在第一张上说一次
  ctx.fillText(ellipsize(ctx, order === 0 ? `接下来 · ${item.artists}` : item.artists, W - 8), 2, W + 92);
  return canvas;
}

interface Card {
  key: string;
  item: UpNext;
  mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  hover: number;
  shown: number;
  order: number;
  gone: boolean;
}

export class UpNextCards {
  readonly group = new THREE.Group();
  private cards: Card[] = [];
  private signature = '';
  private hovered: Card | null = null;
  /** 整组露出来多少：沙铺开之后才浮出来，离开时先收 */
  presence = 1;
  private readonly geo = new THREE.PlaneGeometry(0.46, 0.46 * (H / W));

  constructor(private readonly fonts: { display: string }) {}

  set(items: UpNext[]) {
    const sig = items.map((i) => `${i.index}:${i.id}`).join('|');
    if (sig === this.signature) return;
    this.signature = sig;
    for (const c of this.cards) c.gone = true;
    items.forEach((item, order) => {
      const mat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, toneMapped: false, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(this.geo, mat);
      mesh.renderOrder = 5;
      const card: Card = { key: sig + order, item, mesh, hover: 0, shown: 0, order, gone: false };
      mesh.userData.card = card;
      this.cards.push(card);
      this.group.add(mesh);
      void paint(item, order, this.fonts).then((canvas) => {
        if (card.gone) return;
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 8;
        mat.map = tex;
        mat.needsUpdate = true;
      });
    });
  }

  /** 射线命中的卡片；没有返回 null */
  pick(ray: THREE.Raycaster): UpNext | null {
    if (!this.group.visible || this.presence < 0.5) return null;
    const live = this.cards.filter((c) => !c.gone && c.shown > 0.5).map((c) => c.mesh);
    const hit = ray.intersectObjects(live, false)[0];
    const card = (hit?.object.userData.card as Card | undefined) ?? null;
    this.hovered = card;
    return card?.item ?? null;
  }

  clearHover() {
    this.hovered = null;
  }

  update(dt: number, time: number) {
    const k = 1 - Math.exp(-dt * 7);
    for (const c of [...this.cards]) {
      c.hover += ((this.hovered === c ? 1 : 0) - c.hover) * k;
      c.shown += ((c.gone ? 0 : 1) - c.shown) * (1 - Math.exp(-dt * (c.gone ? 6 : 3.2)));
      const i = c.order;
      const s = c.shown;
      const bob = Math.sin(time * 0.6 + i * 1.3) * 0.012;
      c.mesh.position.set(-c.hover * 0.06 + (1 - s) * 0.3, 0.7 - i * 0.7 + bob, -i * 0.12 + c.hover * 0.14);
      c.mesh.rotation.set(0, -0.34 + c.hover * 0.2, 0);
      c.mesh.material.opacity = this.presence * s * (0.9 - i * 0.24 + c.hover * (0.1 + i * 0.24));
      if (c.gone && s < 0.01) {
        this.group.remove(c.mesh);
        c.mesh.material.map?.dispose();
        c.mesh.material.dispose();
        this.cards.splice(this.cards.indexOf(c), 1);
      }
    }
  }

  dispose() {
    for (const c of this.cards) {
      c.mesh.material.map?.dispose();
      c.mesh.material.dispose();
    }
    this.cards = [];
    this.geo.dispose();
  }
}
