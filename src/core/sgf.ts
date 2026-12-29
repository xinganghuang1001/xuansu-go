/** SGF 导出与导入：含贴目、规则、控制权扩展属性 XU_CTRL / XU_SRC */
import { fromSgfPoint, toSgfPoint } from './coords';
import { RULE_SPECS } from './rules';
import type { Color, Controller, Coord, GameState, RulesPreset } from './types';

function sgfResult(result: string): string {
  if (/resign/i.test(result)) {
    const winner = result.startsWith('W') ? 'W' : 'B';
    return `${winner}+R`;
  }
  return result;
}

export function exportSgf(state: GameState): string {
  const date = new Date().toISOString().slice(0, 10);
  const props: string[] = [
    'GM[1]',
    'FF[4]',
    'CA[UTF-8]',
    'AP[XuanSuGo:0.1]',
    `SZ[${state.boardSize}]`,
    `KM[${state.komi}]`,
    `RU[${state.rulesPreset}]`,
    'PB[Black]',
    'PW[White]',
    `DT[${date}]`,
  ];
  if (state.result) props.push(`RE[${sgfResult(state.result)}]`);
  props.push(`XU_CTRL[B=${state.control.B};W=${state.control.W}]`);
  props.push(`XU_SEAT[${state.playerSeat}]`);

  let out = `(;${props.join('')}\n`;
  for (const m of state.moveHistory) {
    const point = m.coord ? toSgfPoint(m.coord) : '';
    out += `;${m.color}[${point}]`;
    if (m.source === 'AI') out += 'XU_SRC[AI]';
    out += '\n';
  }
  out += ')\n';
  return out;
}

export interface ParsedSgf {
  boardSize?: 9 | 13 | 19;
  komi?: number;
  rulesPreset?: RulesPreset;
  control?: Record<Color, Controller>;
  moves: { color: Color; coord: Coord | null }[];
}

function parseControl(raw: string): Record<Color, Controller> | undefined {
  const m = /B=(HUMAN|AI);W=(HUMAN|AI)/.exec(raw);
  if (!m) return undefined;
  return { B: m[1] as Controller, W: m[2] as Controller };
}

export function parseSgf(text: string): ParsedSgf | null {
  if (!text || !text.includes('(;')) return null;
  const result: ParsedSgf = { moves: [] };

  const sizeMatch = /SZ\[(\d+)\]/.exec(text);
  if (sizeMatch) {
    const n = parseInt(sizeMatch[1], 10);
    if (n === 9 || n === 13 || n === 19) result.boardSize = n;
  }
  const komiMatch = /KM\[(-?\d+(?:\.\d+)?)\]/.exec(text);
  if (komiMatch) result.komi = parseFloat(komiMatch[1]);
  const rulesMatch = /RU\[([^\]]+)\]/.exec(text);
  if (rulesMatch) {
    const ru = rulesMatch[1].trim().toLowerCase();
    if (ru in RULE_SPECS) result.rulesPreset = ru as RulesPreset;
  }
  const ctrlMatch = /XU_CTRL\[([^\]]+)\]/.exec(text);
  if (ctrlMatch) result.control = parseControl(ctrlMatch[1]);

  const size = result.boardSize ?? 19;
  const moveRe = /;\s*([BW])\[([a-z]{0,2})\]/g;
  let m: RegExpExecArray | null;
  while ((m = moveRe.exec(text)) !== null) {
    const color = m[1] as Color;
    const coord = fromSgfPoint(size, m[2]);
    if (coord === undefined) continue;
    result.moves.push({ color, coord });
  }
  return result;
}
