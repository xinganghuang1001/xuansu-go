/** 棋盘表示、气与提子、落子合法性（空点 / 自杀）；劫与 superko 在 GameSession 中判定 */
import type { Color, Coord, Stone } from './types';

export const opponent = (c: Color): Color => (c === 'B' ? 'W' : 'B');

export function createBoard(size: number): Stone[] {
  return new Array<Stone>(size * size).fill(null);
}

export function indexOf(size: number, x: number, y: number): number {
  return y * size + x;
}

export function coordOf(size: number, i: number): Coord {
  return { x: i % size, y: Math.floor(i / size) };
}

export function inBounds(size: number, x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < size && y < size;
}

export function neighborsOf(size: number, i: number): number[] {
  const x = i % size;
  const y = Math.floor(i / size);
  const out: number[] = [];
  if (x > 0) out.push(i - 1);
  if (x < size - 1) out.push(i + 1);
  if (y > 0) out.push(i - size);
  if (y < size - 1) out.push(i + size);
  return out;
}

export interface GroupInfo {
  stones: number[];
  liberties: number;
}

export function groupAt(stones: Stone[], size: number, start: number): GroupInfo {
  const color = stones[start];
  if (color === null) return { stones: [], liberties: 0 };
  const seen = new Set<number>([start]);
  const stack: number[] = [start];
  const liberties = new Set<number>();
  while (stack.length > 0) {
    const cur = stack.pop() as number;
    for (const n of neighborsOf(size, cur)) {
      const s = stones[n];
      if (s === null) {
        liberties.add(n);
      } else if (s === color && !seen.has(n)) {
        seen.add(n);
        stack.push(n);
      }
    }
  }
  return { stones: [...seen], liberties: liberties.size };
}

/** 棋盘局面指纹（不含轮走方），用于劫 / superko 判定 */
export function boardHash(stones: Stone[]): string {
  let out = '';
  for (let i = 0; i < stones.length; i++) out += stones[i] ?? '.';
  return out;
}

export type PlayError = 'OUT_OF_BOUNDS' | 'OCCUPIED' | 'SUICIDE';

export interface PlayResult {
  ok: boolean;
  error?: PlayError;
  /** 落子后的新棋盘（失败时返回原棋盘引用） */
  stones: Stone[];
  captured: number;
  capturedStones: number[];
  hash: string;
}

/**
 * 在棋盘上落子：处理提子与自杀判定（禁止自杀）。
 * 不修改入参棋盘；劫 / superko 由调用方用返回的 hash 与历史比对。
 */
export function applyMove(
  stones: Stone[],
  size: number,
  x: number,
  y: number,
  color: Color,
): PlayResult {
  if (!inBounds(size, x, y)) {
    return { ok: false, error: 'OUT_OF_BOUNDS', stones, captured: 0, capturedStones: [], hash: boardHash(stones) };
  }
  const i = indexOf(size, x, y);
  if (stones[i] !== null) {
    return { ok: false, error: 'OCCUPIED', stones, captured: 0, capturedStones: [], hash: boardHash(stones) };
  }
  const next = stones.slice();
  next[i] = color;
  const opp = opponent(color);
  const capturedStones: number[] = [];
  for (const n of neighborsOf(size, i)) {
    if (next[n] === opp) {
      const g = groupAt(next, size, n);
      if (g.liberties === 0) {
        for (const s of g.stones) {
          next[s] = null;
          capturedStones.push(s);
        }
      }
    }
  }
  const own = groupAt(next, size, i);
  if (own.liberties === 0) {
    return { ok: false, error: 'SUICIDE', stones, captured: 0, capturedStones: [], hash: boardHash(stones) };
  }
  return {
    ok: true,
    stones: next,
    captured: capturedStones.length,
    capturedStones,
    hash: boardHash(next),
  };
}
