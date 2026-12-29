import { describe, expect, it } from 'vitest';
import { applyMove, boardHash, createBoard, groupAt, indexOf } from '../src/core/board';
import { fromGtp, toGtp } from '../src/core/coords';
import { scoreArea, scoreTerritory } from '../src/core/scoring';

function board(size: number, setup: [number, number, 'B' | 'W'][]): ('B' | 'W' | null)[] {
  const b = createBoard(size);
  for (const [x, y, c] of setup) b[indexOf(size, x, y)] = c;
  return b;
}

describe('GoCore 规则引擎', () => {
  it('落子并提走对方无气子', () => {
    const size = 5;
    // 白 (1,1) 三面被黑包围，黑落 (1,2) 提子
    const stones = board(size, [
      [1, 1, 'W'],
      [0, 1, 'B'],
      [2, 1, 'B'],
      [1, 0, 'B'],
    ]);
    const res = applyMove(stones, size, 1, 2, 'B');
    expect(res.ok).toBe(true);
    expect(res.captured).toBe(1);
    expect(res.stones[indexOf(size, 1, 1)]).toBeNull();
    expect(res.stones[indexOf(size, 1, 2)]).toBe('B');
    // 原棋盘不被修改
    expect(stones[indexOf(size, 1, 1)]).toBe('W');
  });

  it('一次落子可提多子（多块）', () => {
    const size = 5;
    // 白 (0,0) 与白 (2,0) 各自只剩 (1,0) 一口气；黑落 (1,0) 同时提两块
    const s2 = createBoard(size);
    s2[indexOf(size, 0, 0)] = 'W';
    s2[indexOf(size, 2, 0)] = 'W';
    s2[indexOf(size, 0, 1)] = 'B';
    s2[indexOf(size, 2, 1)] = 'B';
    s2[indexOf(size, 3, 0)] = 'B';
    const res = applyMove(s2, size, 1, 0, 'B');
    expect(res.ok).toBe(true);
    expect(res.captured).toBe(2);
    expect(res.stones[indexOf(size, 0, 0)]).toBeNull();
    expect(res.stones[indexOf(size, 2, 0)]).toBeNull();
  });

  it('禁着点：不能自杀', () => {
    const size = 5;
    const stones = board(size, [
      [0, 1, 'B'],
      [1, 0, 'B'],
    ]);
    const res = applyMove(stones, size, 0, 0, 'W');
    expect(res.ok).toBe(false);
    expect(res.error).toBe('SUICIDE');
  });

  it('占用点不可落子', () => {
    const size = 5;
    const stones = board(size, [[2, 2, 'B']]);
    const res = applyMove(stones, size, 2, 2, 'W');
    expect(res.ok).toBe(false);
    expect(res.error).toBe('OCCUPIED');
  });

  it('groupAt 正确统计气', () => {
    const size = 5;
    const stones = board(size, [
      [1, 1, 'B'],
      [1, 2, 'B'],
    ]);
    const g = groupAt(stones, size, indexOf(size, 1, 1));
    expect(g.stones.length).toBe(2);
    expect(g.liberties).toBe(6);
  });

  it('boardHash 对同一局面稳定', () => {
    const a = board(5, [[0, 0, 'B'], [1, 1, 'W']]);
    const b = board(5, [[0, 0, 'B'], [1, 1, 'W']]);
    expect(boardHash(a)).toBe(boardHash(b));
  });

  it('数子法：空盘贴目 7.5 白胜', () => {
    const r = scoreArea(createBoard(9), 9, [], 7.5);
    expect(r.black).toBe(0);
    expect(r.white).toBe(7.5);
    expect(r.result).toBe('W+7.5');
  });

  it('数子法：单色包围的空归该色，双色邻接为中立', () => {
    // 3 路：黑 3 子 / 白 5 子，中心空点同时邻接黑白 → 中立
    const stones = board(3, [
      [0, 0, 'B'], [1, 0, 'B'], [2, 0, 'W'],
      [0, 1, 'B'], [2, 1, 'W'],
      [0, 2, 'W'], [1, 2, 'W'], [2, 2, 'W'],
    ]);
    const r = scoreArea(stones, 3, [], 0.5);
    expect(r.black).toBe(3);
    expect(r.white).toBe(5.5);
    expect(r.result).toBe('W+2.5');
  });

  it('数子法：死子标记后重新计算归属', () => {
    // 全黑包围，中心一枚白子被标记为死子
    const stones = board(3, [
      [0, 0, 'B'], [1, 0, 'B'], [2, 0, 'B'],
      [0, 1, 'B'], [1, 1, 'W'], [2, 1, 'B'],
      [0, 2, 'B'], [1, 2, 'B'], [2, 2, 'B'],
    ]);
    const noDead = scoreArea(stones, 3, [], 0);
    expect(noDead.black).toBe(8);
    expect(noDead.white).toBe(1);
    const withDead = scoreArea(stones, 3, [{ x: 1, y: 1 }], 0);
    expect(withDead.black).toBe(9);
    expect(withDead.white).toBe(0);
    expect(withDead.result).toBe('B+9');
  });

  it('数目法：围空 + 提子 + 死子 + 贴目', () => {
    const stones = board(3, [
      [0, 0, 'B'], [1, 0, 'B'], [2, 0, 'W'],
      [0, 1, 'B'], [2, 1, 'W'],
      [0, 2, 'W'], [1, 2, 'W'], [2, 2, 'W'],
    ]);
    // 中心为中立空；黑提 1 子，白提 2 子
    const r = scoreTerritory(stones, 3, [], 0.5, 1, 2);
    expect(r.black).toBe(1);
    expect(r.white).toBe(2.5);
    expect(r.result).toBe('W+1.5');
    expect(r.method).toBe('territory');
  });

  it('GTP 坐标往返转换（跳过 I）', () => {
    expect(toGtp(19, { x: 0, y: 18 })).toBe('A1');
    expect(toGtp(19, { x: 15, y: 3 })).toBe('Q16');
    expect(toGtp(19, { x: 8, y: 0 })).toBe('J19');
    expect(fromGtp(19, 'Q16')).toEqual({ x: 15, y: 3 });
    expect(fromGtp(19, 'pass')).toBeNull();
    expect(fromGtp(19, 'Z99')).toBeUndefined();
    expect(fromGtp(9, 'A9')).toEqual({ x: 0, y: 0 });
  });
});
