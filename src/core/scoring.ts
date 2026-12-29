/** 终局计分：数子（Area）与数目（Territory），支持死子标记 */
import { inBounds, indexOf, neighborsOf } from './board';
import type { Color, Coord, ScoreResult, Stone } from './types';

export function removeDeadStones(stones: Stone[], size: number, dead: Coord[]): Stone[] {
  if (dead.length === 0) return stones.slice();
  const next = stones.slice();
  for (const c of dead) {
    if (inBounds(size, c.x, c.y)) next[indexOf(size, c.x, c.y)] = null;
  }
  return next;
}

/** 统计空点归属：只邻接单色的空区域归该色，否则中立 */
export function territoryCounts(stones: Stone[], size: number): { black: number; white: number } {
  const visited = new Uint8Array(stones.length);
  let black = 0;
  let white = 0;
  for (let i = 0; i < stones.length; i++) {
    if (stones[i] !== null || visited[i]) continue;
    const stack: number[] = [i];
    visited[i] = 1;
    let touchBlack = false;
    let touchWhite = false;
    let count = 0;
    while (stack.length > 0) {
      const cur = stack.pop() as number;
      count++;
      for (const n of neighborsOf(size, cur)) {
        const s = stones[n];
        if (s === null) {
          if (!visited[n]) {
            visited[n] = 1;
            stack.push(n);
          }
        } else if (s === 'B') {
          touchBlack = true;
        } else {
          touchWhite = true;
        }
      }
    }
    if (touchBlack && !touchWhite) black += count;
    else if (touchWhite && !touchBlack) white += count;
  }
  return { black, white };
}

function formatNumber(n: number): string {
  const rounded = Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function formatResult(black: number, white: number): { winner: Color | null; margin: number; result: string } {
  const diff = Math.round((black - white) * 10) / 10;
  if (diff > 0) return { winner: 'B', margin: diff, result: `B+${formatNumber(diff)}` };
  if (diff < 0) return { winner: 'W', margin: -diff, result: `W+${formatNumber(-diff)}` };
  return { winner: null, margin: 0, result: '0' };
}

/** 数子法（中国规则）：己方棋子 + 围空，白方加贴目 */
export function scoreArea(stones: Stone[], size: number, dead: Coord[], komi: number): ScoreResult {
  const s = removeDeadStones(stones, size, dead);
  const t = territoryCounts(s, size);
  let blackStones = 0;
  let whiteStones = 0;
  for (const c of s) {
    if (c === 'B') blackStones++;
    else if (c === 'W') whiteStones++;
  }
  const black = blackStones + t.black;
  const white = whiteStones + t.white + komi;
  const f = formatResult(black, white);
  return { black, white, winner: f.winner, margin: f.margin, result: f.result, method: 'area' };
}

/** 数目法（日本规则）：围空 + 提子数 + 死子（视为对方提子），白方加贴目 */
export function scoreTerritory(
  stones: Stone[],
  size: number,
  dead: Coord[],
  komi: number,
  capturedByBlack: number,
  capturedByWhite: number,
): ScoreResult {
  const deadBlack = dead.filter((c) => inBounds(size, c.x, c.y) && stones[indexOf(size, c.x, c.y)] === 'B').length;
  const deadWhite = dead.filter((c) => inBounds(size, c.x, c.y) && stones[indexOf(size, c.x, c.y)] === 'W').length;
  const s = removeDeadStones(stones, size, dead);
  const t = territoryCounts(s, size);
  const black = t.black + capturedByBlack + deadWhite;
  const white = t.white + capturedByWhite + deadBlack + komi;
  const f = formatResult(black, white);
  return { black, white, winner: f.winner, margin: f.margin, result: f.result, method: 'territory' };
}
