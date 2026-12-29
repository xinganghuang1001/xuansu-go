/** 玄素弈 — 核心类型定义 */

export type Color = 'B' | 'W';
export type Stone = Color | null;
export type Controller = 'HUMAN' | 'AI';
export type RulesPreset = 'chinese' | 'chinese-ogs' | 'japanese' | 'tromp-taylor';
export type Phase = 'playing' | 'scoring' | 'ended';
export type GameStatus = 'active' | 'ended';
export type MoveSource = 'HUMAN' | 'AI';
export type SwitchScope = 'seat+control' | 'view-only';

export interface Coord {
  x: number;
  y: number;
}

export interface MoveRecord {
  color: Color;
  /** null 表示虚手（pass） */
  coord: Coord | null;
  moveNumber: number;
  source: MoveSource;
  thinkingMs?: number;
  recordedAt: string;
}

export interface GameConfig {
  boardSize: 9 | 13 | 19;
  rulesPreset: RulesPreset;
  komi: number;
  handicap: number;
  maxVisits: number;
  switchScope: SwitchScope;
}

export type ControlChangeReason =
  | 'SWITCH_SEAT'
  | 'TAKE_OVER'
  | 'RELEASE'
  | 'RESET'
  | 'FALLBACK';

export interface ControlChangeEvent {
  revision: number;
  side: Color;
  from: Controller;
  to: Controller;
  reason: ControlChangeReason;
  at: string;
}

export type GameEventType =
  | 'MOVE'
  | 'PASS'
  | 'UNDO'
  | 'CONTROL'
  | 'SEAT'
  | 'RESET'
  | 'RESIGN'
  | 'DEAD_STONES'
  | 'END'
  | 'RESUME'
  | 'AI_DROPPED'
  | 'AI_ERROR';

export interface GameEvent {
  revision: number;
  type: GameEventType;
  at: string;
  detail?: Record<string, unknown>;
}

export interface ScoreResult {
  black: number;
  white: number;
  winner: Color | null;
  margin: number;
  /** 如 "B+7.5" / "W+0.5" / "0" */
  result: string;
  method: 'area' | 'territory';
}

export interface GameState {
  gameId: string;
  /** 每次有效写操作单调递增 */
  revision: number;
  /** 作废在途 AI 任务的世代号，写操作时递增 */
  epoch: number;
  boardSize: number;
  /** 长度 boardSize*boardSize，index = y*boardSize + x，y=0 在顶部 */
  stones: Stone[];
  capturedByBlack: number;
  capturedByWhite: number;
  moveHistory: MoveRecord[];
  moveNumber: number;
  toMove: Color;
  consecutivePasses: number;
  phase: Phase;
  status: GameStatus;
  rulesPreset: RulesPreset;
  komi: number;
  handicap: number;
  maxVisits: number;
  switchScope: SwitchScope;
  /** 黑白双方各自的控制者，与玩家视角独立 */
  control: Record<Color, Controller>;
  /** 玩家当前执子身份 */
  playerSeat: Color;
  /** 棋盘渲染视角（B=黑在下，W=白在下，180° 翻转） */
  viewpoint: Color;
  /** 在途 AI 任务运行时元数据（不参与 revision/epoch 计数） */
  activeAiTaskId: string | null;
  aiTaskEpoch: number | null;
  thinkingSince: number | null;
  lastAiError: string | null;
  result: string | null;
  score: ScoreResult | null;
  deadStones: Coord[];
  /** 每个历史局面的棋盘 hash，用于劫 / superko 判定；positionHashes[0] 为初始局面 */
  positionHashes: string[];
  events: GameEvent[];
  controlEvents: ControlChangeEvent[];
}

export interface ActionResult {
  ok: boolean;
  error?: string;
}
