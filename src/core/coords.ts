/** 坐标转换：内部 (x,y) ↔ GTP（KataGo）↔ SGF */
import type { Coord } from './types';

/** GTP 列字母，跳过 I */
export const GTP_COLUMNS = 'ABCDEFGHJKLMNOPQRST';

export function toGtp(size: number, c: Coord): string {
  return `${GTP_COLUMNS[c.x]}${size - c.y}`;
}

/**
 * 解析 GTP 着法：返回 null 表示 pass；返回 undefined 表示非法
 */
export function fromGtp(size: number, s: string): Coord | null | undefined {
  if (typeof s !== 'string') return undefined;
  const t = s.trim().toUpperCase();
  if (t === 'PASS') return null;
  const m = /^([A-HJ-T])(\d{1,2})$/.exec(t);
  if (!m) return undefined;
  const x = GTP_COLUMNS.indexOf(m[1]);
  const y = size - parseInt(m[2], 10);
  if (x < 0 || x >= size || y < 0 || y >= size) return undefined;
  return { x, y };
}

export function toSgfPoint(c: Coord): string {
  return String.fromCharCode(97 + c.x) + String.fromCharCode(97 + c.y);
}

/** 解析 SGF 着法坐标：null = pass，undefined = 非法 */
export function fromSgfPoint(size: number, s: string): Coord | null | undefined {
  if (s === '' || s === 'tt') return null;
  if (s.length !== 2) return undefined;
  const x = s.charCodeAt(0) - 97;
  const y = s.charCodeAt(1) - 97;
  if (x < 0 || y < 0 || x >= size || y >= size) return undefined;
  return { x, y };
}
