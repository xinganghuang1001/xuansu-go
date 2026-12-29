/** Canvas 棋盘视图：渲染、视角翻转（白方在下时 180° 旋转）、点击命中 */
import type { Coord, GameState, Stone } from '../core/types';

export interface BoardViewOptions {
  onPoint?: (x: number, y: number) => void;
}

/** 星位：9 路与 13 路为四角星 + 天元，19 路为 9 星 */
const STAR_POINTS: Record<number, [number, number][]> = {
  9: [
    [2, 2],
    [6, 2],
    [4, 4],
    [2, 6],
    [6, 6],
  ],
  13: [
    [3, 3],
    [9, 3],
    [6, 6],
    [3, 9],
    [9, 9],
  ],
  19: [
    [3, 3],
    [9, 3],
    [15, 3],
    [3, 9],
    [9, 9],
    [15, 9],
    [3, 15],
    [9, 15],
    [15, 15],
  ],
};

const COL_LABELS = 'ABCDEFGHJKLMNOPQRST';

export class BoardView {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private state: GameState | null = null;
  private size = 480;
  private dpr = 1;
  private hover: Coord | null = null;
  private observer: ResizeObserver;

  constructor(
    private host: HTMLElement,
    private options: BoardViewOptions = {},
  ) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'board-canvas';
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', '围棋棋盘');
    host.appendChild(this.canvas);
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持 Canvas 2D');
    this.ctx = ctx;

    this.canvas.addEventListener('click', (ev) => this.handleClick(ev));
    this.canvas.addEventListener('mousemove', (ev) => this.handleHover(ev));
    this.canvas.addEventListener('mouseleave', () => {
      if (this.hover) {
        this.hover = null;
        this.draw();
      }
    });

    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(host);
    window.addEventListener('resize', this.onWindowResize);
    this.resize();
  }

  render(state: GameState): void {
    this.state = state;
    this.draw();
  }

  destroy(): void {
    this.observer.disconnect();
    window.removeEventListener('resize', this.onWindowResize);
  }

  private onWindowResize = (): void => {
    this.resize();
  };

  private resize(): void {
    const rect = this.host.getBoundingClientRect();
    const availW = rect.width > 0 ? rect.width : 520;
    // 紧凑横屏（手机横屏）需为顶部栏 + 底部快捷栏留出更多空间
    const compact = window.innerHeight < 520;
    const chrome = compact ? 150 : 190;
    const availH = Math.max(220, window.innerHeight - chrome);
    this.size = Math.floor(Math.max(220, Math.min(availW, availH, 760)));
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(this.size * this.dpr);
    this.canvas.height = Math.round(this.size * this.dpr);
    this.canvas.style.width = `${this.size}px`;
    this.canvas.style.height = `${this.size}px`;
    this.draw();
  }

  private metrics(n: number): { pad: number; cell: number } {
    const pad = this.size * 0.065;
    const cell = (this.size - pad * 2) / (n - 1);
    return { pad, cell };
  }

  /** 棋盘坐标 → 屏幕显示坐标（白方视角时旋转 180°） */
  private toDisplay(c: Coord): Coord {
    const s = this.state;
    if (!s || s.viewpoint === 'B') return c;
    return { x: s.boardSize - 1 - c.x, y: s.boardSize - 1 - c.y };
  }

  private fromDisplay(c: Coord): Coord {
    return this.toDisplay(c);
  }

  private draw(): void {
    const ctx = this.ctx;
    const s = this.state;
    const px = this.size;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, px, px);

    // 木纹底
    const bg = ctx.createLinearGradient(0, 0, px, px);
    bg.addColorStop(0, '#e4b964');
    bg.addColorStop(0.5, '#d9a648');
    bg.addColorStop(1, '#c8933a');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, px, px);

    ctx.save();
    ctx.globalAlpha = 0.06;
    ctx.strokeStyle = '#5a3d12';
    for (let i = 0; i < 14; i++) {
      const y = (i / 14) * px + ((i * 37) % 9);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.bezierCurveTo(px * 0.3, y + 6, px * 0.6, y - 6, px, y + 2);
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.restore();

    if (!s) return;
    const n = s.boardSize;
    const { pad, cell } = this.metrics(n);
    const pos = (x: number, y: number) => ({ sx: pad + x * cell, sy: pad + y * cell });

    // 网格
    ctx.strokeStyle = 'rgba(45, 28, 8, 0.85)';
    ctx.lineWidth = Math.max(1, px / 600);
    for (let i = 0; i < n; i++) {
      const v1 = pos(i, 0);
      const v2 = pos(i, n - 1);
      ctx.beginPath();
      ctx.moveTo(v1.sx, v1.sy);
      ctx.lineTo(v2.sx, v2.sy);
      ctx.stroke();
      const h1 = pos(0, i);
      const h2 = pos(n - 1, i);
      ctx.beginPath();
      ctx.moveTo(h1.sx, h1.sy);
      ctx.lineTo(h2.sx, h2.sy);
      ctx.stroke();
    }

    // 星位
    const stars = STAR_POINTS[n] ?? [];
    ctx.fillStyle = 'rgba(45, 28, 8, 0.9)';
    for (const [sx, sy] of stars) {
      const p = pos(sx, sy);
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, Math.max(2, cell * 0.09), 0, Math.PI * 2);
      ctx.fill();
    }

    // 坐标标注（随视角一起翻转）
    ctx.fillStyle = 'rgba(45, 28, 8, 0.72)';
    ctx.font = `${Math.max(9, Math.round(cell * 0.34))}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < n; i++) {
      const real = s.viewpoint === 'B' ? i : n - 1 - i;
      const letter = COL_LABELS[real];
      const top = pos(i, 0);
      ctx.fillText(letter, top.sx, pad * 0.45);
      const bottom = pos(i, n - 1);
      ctx.fillText(letter, bottom.sx, px - pad * 0.45);
      const row = String(n - real);
      const left = pos(0, i);
      ctx.fillText(row, pad * 0.42, left.sy);
      const right = pos(n - 1, i);
      ctx.fillText(row, px - pad * 0.42, right.sy);
    }

    // 棋子
    const stoneR = cell * 0.47;
    const dead = new Set((s.deadStones ?? []).map((c) => `${c.x},${c.y}`));
    for (let by = 0; by < n; by++) {
      for (let bx = 0; bx < n; bx++) {
        const stone = s.stones[by * n + bx];
        if (!stone) continue;
        const d = this.toDisplay({ x: bx, y: by });
        const p = pos(d.x, d.y);
        this.drawStone(p.sx, p.sy, stoneR, stone, dead.has(`${bx},${by}`));
      }
    }

    // 最后一手标记
    const lastMove = s.moveHistory.length > 0 ? s.moveHistory[s.moveHistory.length - 1] : null;
    if (lastMove && lastMove.coord) {
      const d = this.toDisplay(lastMove.coord);
      const p = pos(d.x, d.y);
      const stone: Stone = s.stones[lastMove.coord.y * n + lastMove.coord.x];
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, Math.max(2, stoneR * 0.26), 0, Math.PI * 2);
      ctx.fillStyle = stone === 'B' ? 'rgba(255,255,255,0.92)' : 'rgba(20,20,20,0.85)';
      ctx.fill();
    }

    // 悬停预览（仅玩家回合）
    if (this.hover && s.phase === 'playing' && s.status === 'active' && s.control[s.toMove] === 'HUMAN') {
      const idx = this.hover.y * n + this.hover.x;
      if (s.stones[idx] === null) {
        const d = this.toDisplay(this.hover);
        const p = pos(d.x, d.y);
        ctx.save();
        ctx.globalAlpha = 0.38;
        this.drawStone(p.sx, p.sy, stoneR, s.toMove, false);
        ctx.restore();
      }
    }
  }

  private drawStone(cx: number, cy: number, r: number, color: 'B' | 'W', isDead: boolean): void {
    const ctx = this.ctx;
    ctx.save();
    if (isDead) ctx.globalAlpha = 0.35;

    ctx.beginPath();
    ctx.arc(cx + r * 0.06, cy + r * 0.09, r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0,0,0,0.26)';
    ctx.fill();

    const g = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.4, r * 0.1, cx, cy, r * 1.05);
    if (color === 'B') {
      g.addColorStop(0, '#5a5f66');
      g.addColorStop(0.35, '#23262b');
      g.addColorStop(1, '#050506');
    } else {
      g.addColorStop(0, '#ffffff');
      g.addColorStop(0.6, '#f1efe8');
      g.addColorStop(1, '#c8c4b8');
    }
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = g;
    ctx.fill();
    if (color === 'W') {
      ctx.strokeStyle = 'rgba(60,50,30,0.35)';
      ctx.lineWidth = Math.max(1, r * 0.05);
      ctx.stroke();
    }
    ctx.restore();

    if (isDead) {
      ctx.save();
      ctx.strokeStyle = '#e5484d';
      ctx.lineWidth = Math.max(2, r * 0.14);
      const d = r * 0.5;
      ctx.beginPath();
      ctx.moveTo(cx - d, cy - d);
      ctx.lineTo(cx + d, cy + d);
      ctx.moveTo(cx + d, cy - d);
      ctx.lineTo(cx - d, cy + d);
      ctx.stroke();
      ctx.restore();
    }
  }

  private eventToCoord(ev: MouseEvent): Coord | null {
    const s = this.state;
    if (!s) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const x = ((ev.clientX - rect.left) / rect.width) * this.size;
    const y = ((ev.clientY - rect.top) / rect.height) * this.size;
    const n = s.boardSize;
    const { pad, cell } = this.metrics(n);
    const gx = Math.round((x - pad) / cell);
    const gy = Math.round((y - pad) / cell);
    if (gx < 0 || gy < 0 || gx >= n || gy >= n) return null;
    const px = pad + gx * cell;
    const py = pad + gy * cell;
    if (Math.hypot(x - px, y - py) > cell * 0.55) return null;
    return this.fromDisplay({ x: gx, y: gy });
  }

  private handleClick(ev: MouseEvent): void {
    const coord = this.eventToCoord(ev);
    if (coord && this.options.onPoint) this.options.onPoint(coord.x, coord.y);
  }

  private handleHover(ev: MouseEvent): void {
    const next = this.eventToCoord(ev);
    const same = (a: Coord | null, b: Coord | null) =>
      (a === null && b === null) || (a !== null && b !== null && a.x === b.x && a.y === b.y);
    if (!same(next, this.hover)) {
      this.hover = next;
      this.draw();
    }
  }
}
