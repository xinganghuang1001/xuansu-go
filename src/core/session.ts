/**
 * 对局状态机（单一事实源）
 * - revision 随每次有效写操作递增；epoch 同时递增以作废在途 AI 任务
 * - 阵营切换 / 控制权切换不改变棋盘、手数、贴目、提子、劫历史
 */
import { applyMove, boardHash, createBoard, inBounds, indexOf, opponent } from './board';
import { ruleSpec } from './rules';
import { scoreArea, scoreTerritory } from './scoring';
import { exportSgf, parseSgf } from './sgf';
import type {
  ActionResult,
  Color,
  ControlChangeEvent,
  ControlChangeReason,
  Controller,
  GameConfig,
  GameEvent,
  GameState,
  MoveRecord,
  MoveSource,
  RulesPreset,
  ScoreResult,
  Stone,
  SwitchScope,
} from './types';

export const DEFAULT_CONFIG: GameConfig = {
  boardSize: 19,
  rulesPreset: 'chinese',
  komi: 7.5,
  handicap: 0,
  maxVisits: 500,
  switchScope: 'seat+control',
};

const MAX_EVENTS = 300;

function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'g-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function nowIso(): string {
  return new Date().toISOString();
}

export class GameSession {
  state: GameState;

  private constructor(state: GameState) {
    this.state = state;
  }

  static create(config: Partial<GameConfig> = {}, gameId: string = newId()): GameSession {
    const cfg: GameConfig = { ...DEFAULT_CONFIG, ...config };
    const stones = createBoard(cfg.boardSize);
    const state: GameState = {
      gameId,
      revision: 0,
      epoch: 0,
      boardSize: cfg.boardSize,
      stones,
      capturedByBlack: 0,
      capturedByWhite: 0,
      moveHistory: [],
      moveNumber: 0,
      toMove: 'B',
      consecutivePasses: 0,
      phase: 'playing',
      status: 'active',
      rulesPreset: cfg.rulesPreset,
      komi: cfg.komi,
      handicap: cfg.handicap,
      maxVisits: cfg.maxVisits,
      switchScope: cfg.switchScope,
      control: { B: 'HUMAN', W: 'HUMAN' },
      playerSeat: 'B',
      viewpoint: 'B',
      activeAiTaskId: null,
      aiTaskEpoch: null,
      thinkingSince: null,
      lastAiError: null,
      result: null,
      score: null,
      deadStones: [],
      positionHashes: [boardHash(stones)],
      events: [],
      controlEvents: [],
    };
    return new GameSession(state);
  }

  static deserialize(json: string): GameSession | null {
    try {
      const raw = JSON.parse(json) as Partial<GameState>;
      if (!raw || typeof raw.gameId !== 'string') return null;
      const boardSize = raw.boardSize;
      if (boardSize !== 9 && boardSize !== 13 && boardSize !== 19) return null;
      if (!Array.isArray(raw.stones) || raw.stones.length !== boardSize * boardSize) return null;
      const base = GameSession.create(
        {
          boardSize,
          rulesPreset: (raw.rulesPreset ?? 'chinese') as RulesPreset,
          komi: typeof raw.komi === 'number' ? raw.komi : 7.5,
          handicap: typeof raw.handicap === 'number' ? raw.handicap : 0,
          maxVisits: typeof raw.maxVisits === 'number' ? raw.maxVisits : 500,
          switchScope: raw.switchScope === 'view-only' ? 'view-only' : 'seat+control',
        },
        raw.gameId,
      );
      const state: GameState = {
        ...base.state,
        ...raw,
        stones: raw.stones as Stone[],
        moveHistory: Array.isArray(raw.moveHistory) ? raw.moveHistory : [],
        positionHashes:
          Array.isArray(raw.positionHashes) && raw.positionHashes.length > 0
            ? raw.positionHashes
            : [boardHash(raw.stones as Stone[])],
        events: Array.isArray(raw.events) ? raw.events : [],
        controlEvents: Array.isArray(raw.controlEvents) ? raw.controlEvents : [],
        deadStones: Array.isArray(raw.deadStones) ? raw.deadStones : [],
        control: raw.control ?? { B: 'HUMAN', W: 'HUMAN' },
      } as GameState;
      return new GameSession(state);
    } catch {
      return null;
    }
  }

  serialize(): string {
    return JSON.stringify(this.state);
  }

  // ---------- 内部工具 ----------

  private bump(): void {
    this.state.revision += 1;
    this.state.epoch += 1;
  }

  private pushEvent(type: GameEvent['type'], detail?: Record<string, unknown>): void {
    const ev: GameEvent = { revision: this.state.revision, type, at: nowIso() };
    if (detail) ev.detail = detail;
    const next = [...this.state.events, ev];
    this.state.events = next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : next;
  }

  private pushControlEvents(events: ControlChangeEvent[]): void {
    const next = [...this.state.controlEvents, ...events];
    this.state.controlEvents = next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : next;
  }

  private clearAiRuntime(): void {
    this.state.activeAiTaskId = null;
    this.state.aiTaskEpoch = null;
    this.state.thinkingSince = null;
  }

  private checkRepeat(newHash: string): 'KO' | 'SUPERKO' | null {
    const s = this.state;
    const spec = ruleSpec(s.rulesPreset);
    const h = s.positionHashes;
    if (spec.superko === 'positional') {
      if (h.includes(newHash)) return 'SUPERKO';
      return null;
    }
    // 简单劫：不能立即回到上一手之前的局面
    if (h.length >= 2 && h[h.length - 2] === newHash) return 'KO';
    return null;
  }

  private computeScore(): ScoreResult {
    const s = this.state;
    const spec = ruleSpec(s.rulesPreset);
    if (spec.scoring === 'territory') {
      return scoreTerritory(
        s.stones,
        s.boardSize,
        s.deadStones,
        s.komi,
        s.capturedByBlack,
        s.capturedByWhite,
      );
    }
    return scoreArea(s.stones, s.boardSize, s.deadStones, s.komi);
  }

  private replay(moves: MoveRecord[]): void {
    const s = this.state;
    const size = s.boardSize;
    let stones = createBoard(size);
    let capturedByBlack = 0;
    let capturedByWhite = 0;
    const hashes: string[] = [boardHash(stones)];
    let consecutivePasses = 0;
    let toMove: Color = 'B';

    for (const m of moves) {
      if (m.coord === null) {
        consecutivePasses += 1;
        hashes.push(hashes[hashes.length - 1]);
      } else {
        const res = applyMove(stones, size, m.coord.x, m.coord.y, m.color);
        if (res.ok) {
          stones = res.stones;
          if (m.color === 'B') capturedByBlack += res.captured;
          else capturedByWhite += res.captured;
          hashes.push(res.hash);
        } else {
          hashes.push(boardHash(stones));
        }
        consecutivePasses = 0;
      }
      toMove = opponent(m.color);
    }

    s.stones = stones;
    s.capturedByBlack = capturedByBlack;
    s.capturedByWhite = capturedByWhite;
    s.moveHistory = moves;
    s.moveNumber = moves.length;
    s.toMove = toMove;
    s.consecutivePasses = consecutivePasses;
    s.positionHashes = hashes;
    s.phase = 'playing';
    s.status = 'active';
    s.result = null;
    s.score = null;
    s.deadStones = [];
    this.clearAiRuntime();
    s.lastAiError = null;
  }

  // ---------- 写操作 ----------

  play(color: Color, x: number, y: number, source: MoveSource = 'HUMAN', thinkingMs?: number): ActionResult {
    const s = this.state;
    if (s.status !== 'active') return { ok: false, error: 'GAME_OVER' };
    if (s.phase !== 'playing') return { ok: false, error: 'NOT_PLAYING' };
    if (color !== s.toMove) return { ok: false, error: 'NOT_YOUR_TURN' };
    if (!inBounds(s.boardSize, x, y)) return { ok: false, error: 'OUT_OF_BOUNDS' };

    const res = applyMove(s.stones, s.boardSize, x, y, color);
    if (!res.ok) return { ok: false, error: res.error };

    const repeat = this.checkRepeat(res.hash);
    if (repeat) return { ok: false, error: repeat };

    s.stones = res.stones;
    if (color === 'B') s.capturedByBlack += res.captured;
    else s.capturedByWhite += res.captured;
    s.moveNumber += 1;
    const record: MoveRecord = {
      color,
      coord: { x, y },
      moveNumber: s.moveNumber,
      source,
      recordedAt: nowIso(),
    };
    if (typeof thinkingMs === 'number') record.thinkingMs = thinkingMs;
    s.moveHistory = [...s.moveHistory, record];
    s.toMove = opponent(color);
    s.consecutivePasses = 0;
    s.positionHashes = [...s.positionHashes, res.hash];
    this.clearAiRuntime();
    s.lastAiError = null;
    this.bump();
    this.pushEvent('MOVE', { color, x, y, source, captured: res.captured });
    return { ok: true };
  }

  pass(color: Color, source: MoveSource = 'HUMAN', thinkingMs?: number): ActionResult {
    const s = this.state;
    if (s.status !== 'active') return { ok: false, error: 'GAME_OVER' };
    if (s.phase !== 'playing') return { ok: false, error: 'NOT_PLAYING' };
    if (color !== s.toMove) return { ok: false, error: 'NOT_YOUR_TURN' };

    s.moveNumber += 1;
    const record: MoveRecord = {
      color,
      coord: null,
      moveNumber: s.moveNumber,
      source,
      recordedAt: nowIso(),
    };
    if (typeof thinkingMs === 'number') record.thinkingMs = thinkingMs;
    s.moveHistory = [...s.moveHistory, record];
    s.consecutivePasses += 1;
    s.toMove = opponent(color);
    s.positionHashes = [...s.positionHashes, boardHash(s.stones)];
    this.clearAiRuntime();
    s.lastAiError = null;
    this.bump();
    this.pushEvent('PASS', { color, source });

    if (s.consecutivePasses >= 2) {
      s.phase = 'scoring';
      s.deadStones = [];
      s.score = this.computeScore();
      s.result = s.score.result;
      this.pushEvent('END', { phase: 'scoring', result: s.result });
    }
    return { ok: true };
  }

  undo(steps = 1): ActionResult {
    const s = this.state;
    if (s.moveHistory.length === 0) return { ok: false, error: 'NOTHING_TO_UNDO' };
    const n = Math.min(Math.max(1, Math.floor(steps)), s.moveHistory.length);
    const keep = s.moveHistory.slice(0, s.moveHistory.length - n);
    this.replay(keep);
    this.bump();
    this.pushEvent('UNDO', { steps: n });
    return { ok: true };
  }

  setControl(side: Color, controller: Controller, reason?: ControlChangeReason): ActionResult {
    const s = this.state;
    const from = s.control[side];
    if (from === controller) return { ok: true };
    const at = nowIso();
    const revision = s.revision + 1;
    s.control = { ...s.control, [side]: controller } as Record<Color, Controller>;
    const resolved: ControlChangeReason = reason ?? (controller === 'HUMAN' ? 'TAKE_OVER' : 'RELEASE');
    this.pushControlEvents([{ revision, side, from, to: controller, reason: resolved, at }]);
    this.clearAiRuntime();
    this.bump();
    this.pushEvent('CONTROL', { side, from, to: controller, reason: resolved });
    return { ok: true };
  }

  /**
   * 切换玩家执黑/执白（FR-01）。
   * 不变项：stones、moveHistory、moveNumber、toMove、komi、rulesPreset、提子、劫历史、棋盘视角全部不变
   * （棋盘与棋子位置保持不动，不会镜像翻转）。
   * seat+control：人机模式下玩家控制权迁移到新阵营；双人/双 AI 不改 control。
   * view-only：只换身份，不改 control。
   * 需要换视角请调用 setViewpoint() / toggleViewpoint()。
   */
  switchSeat(scope?: SwitchScope): ActionResult {
    const s = this.state;
    const eff: SwitchScope = scope ?? s.switchScope;
    const oldSeat = s.playerSeat;
    const newSeat = opponent(oldSeat);
    let controlChanged = false;
    const at = nowIso();
    const revision = s.revision + 1;

    if (eff === 'seat+control' && s.control[oldSeat] === 'HUMAN' && s.control[newSeat] === 'AI') {
      s.control = { ...s.control, [oldSeat]: 'AI', [newSeat]: 'HUMAN' } as Record<Color, Controller>;
      controlChanged = true;
      this.pushControlEvents([
        { revision, side: oldSeat, from: 'HUMAN', to: 'AI', reason: 'SWITCH_SEAT', at },
        { revision, side: newSeat, from: 'AI', to: 'HUMAN', reason: 'SWITCH_SEAT', at },
      ]);
    }

    s.playerSeat = newSeat;
    this.clearAiRuntime();
    this.bump();
    this.pushEvent('SEAT', { oldSeat, newSeat, scope: eff, controlChanged });
    return { ok: true };
  }

  /** 仅切换棋盘视角（显示层），不改变对局状态、不作废在途 AI 任务 */
  setViewpoint(viewpoint: Color): ActionResult {
    this.state.viewpoint = viewpoint;
    return { ok: true };
  }

  /** 翻转棋盘视角（黑方在下 ↔ 白方在下） */
  toggleViewpoint(): ActionResult {
    return this.setViewpoint(opponent(this.state.viewpoint));
  }

  resign(color: Color): ActionResult {
    const s = this.state;
    if (s.status !== 'active' || s.phase !== 'playing') return { ok: false, error: 'GAME_OVER' };
    s.status = 'ended';
    s.phase = 'ended';
    s.result = `${opponent(color)}+Resign`;
    s.score = null;
    this.clearAiRuntime();
    this.bump();
    this.pushEvent('RESIGN', { color });
    return { ok: true };
  }

  toggleDeadStone(x: number, y: number): ActionResult {
    const s = this.state;
    if (s.phase !== 'scoring') return { ok: false, error: 'NOT_SCORING' };
    if (!inBounds(s.boardSize, x, y)) return { ok: false, error: 'OUT_OF_BOUNDS' };
    const i = indexOf(s.boardSize, x, y);
    if (s.stones[i] === null) return { ok: false, error: 'EMPTY_POINT' };
    const exists = s.deadStones.some((c) => c.x === x && c.y === y);
    s.deadStones = exists
      ? s.deadStones.filter((c) => !(c.x === x && c.y === y))
      : [...s.deadStones, { x, y }];
    s.score = this.computeScore();
    s.result = s.score.result;
    this.clearAiRuntime();
    this.bump();
    this.pushEvent('DEAD_STONES', { x, y, dead: !exists });
    return { ok: true };
  }

  confirmScore(): ActionResult {
    const s = this.state;
    if (s.phase !== 'scoring') return { ok: false, error: 'NOT_SCORING' };
    s.phase = 'ended';
    s.status = 'ended';
    s.result = s.score?.result ?? null;
    this.clearAiRuntime();
    this.bump();
    this.pushEvent('END', { phase: 'ended', result: s.result });
    return { ok: true };
  }

  resume(): ActionResult {
    const s = this.state;
    if (s.phase === 'playing' && s.status === 'active') return { ok: true };
    s.phase = 'playing';
    s.status = 'active';
    s.consecutivePasses = 0;
    s.result = null;
    s.score = null;
    s.deadStones = [];
    this.clearAiRuntime();
    this.bump();
    this.pushEvent('RESUME');
    return { ok: true };
  }

  reset(config: Partial<GameConfig> = {}): ActionResult {
    const prev = this.state;
    const cfg: Partial<GameConfig> = {
      boardSize: prev.boardSize as 9 | 13 | 19,
      rulesPreset: prev.rulesPreset,
      komi: prev.komi,
      handicap: prev.handicap,
      maxVisits: prev.maxVisits,
      switchScope: prev.switchScope,
      ...config,
    };
    const fresh = GameSession.create(cfg);
    fresh.state.epoch = prev.epoch + 1;
    fresh.state.revision = 1;
    fresh.state.events = [{ revision: 1, type: 'RESET', at: nowIso(), detail: { boardSize: fresh.state.boardSize } }];
    this.state = fresh.state;
    return { ok: true };
  }

  // ---------- AI 运行时元数据（不参与 revision/epoch） ----------

  setAiRuntime(
    patch: Partial<Pick<GameState, 'activeAiTaskId' | 'aiTaskEpoch' | 'thinkingSince' | 'lastAiError'>>,
  ): void {
    Object.assign(this.state, patch);
  }

  noteDropped(reason: string): void {
    this.pushEvent('AI_DROPPED', { reason });
  }

  noteAiError(message: string): void {
    this.state.lastAiError = message;
    this.pushEvent('AI_ERROR', { message });
  }

  // ---------- SGF ----------

  toSgf(): string {
    return exportSgf(this.state);
  }

  loadSgf(text: string): ActionResult {
    const parsed = parseSgf(text);
    if (!parsed) return { ok: false, error: 'BAD_SGF' };
    const prev = this.state;
    const fresh = GameSession.create(
      {
        boardSize: parsed.boardSize ?? 19,
        rulesPreset: parsed.rulesPreset ?? prev.rulesPreset,
        komi: parsed.komi ?? prev.komi,
        handicap: prev.handicap,
        maxVisits: prev.maxVisits,
        switchScope: prev.switchScope,
      },
    );
    const moves: MoveRecord[] = parsed.moves.map((m, i) => ({
      color: m.color,
      coord: m.coord,
      moveNumber: i + 1,
      source: 'HUMAN',
      recordedAt: nowIso(),
    }));
    fresh.replay(moves);
    if (parsed.control) fresh.state.control = { ...parsed.control };
    fresh.state.epoch = prev.epoch + 1;
    fresh.state.revision = 1;
    this.state = fresh.state;
    return { ok: true };
  }
}
