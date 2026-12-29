/**
 * AI 网关客户端与控制器调度器
 * - 所有 AI 请求纯远程：前端只调用云端代理，不接触模型与第三方 Token
 * - 任何状态变更后调用 scheduler.tick()；epoch 不一致的迟到结果一律丢弃
 * - 重试一次仍失败 → L4 兜底：AI 方转 HUMAN，对局不中断
 */
import { fromGtp, toGtp } from './coords';
import type { GameSession } from './session';
import type { Color, RulesPreset } from './types';

export type AiErrorCode =
  | 'NOT_CONFIGURED'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'RATE_LIMITED'
  | 'EXHAUSTED'
  | 'COLD_START'
  | 'UPSTREAM'
  | 'INVALID_MOVE'
  | 'NO_RESULT'
  | 'CANCELLED'
  | 'BAD_REQUEST'
  | 'UNKNOWN';

export class AiError extends Error {
  constructor(
    public code: AiErrorCode,
    message: string,
    public status?: number,
  ) {
    super(message);
    this.name = 'AiError';
  }
}

export interface BestMoveRequest {
  gameId: string;
  epoch: number;
  revision: number;
  boardSize: number;
  rules: RulesPreset;
  komi: number;
  /** 按手序的着法：GTP 坐标或 "pass" */
  moves: { color: Color; move: string }[];
  maxVisits: number;
  backendId?: string;
}

export interface BestMoveResponse {
  move: string;
  /** 黑方视角胜率 0..1 */
  winrate: number;
  /** 黑方视角目差 */
  scoreLead: number;
  visits: number;
  backend: string;
  backendName: string;
  modelVersion: string;
  cached?: boolean;
  coldStart?: boolean;
}

export interface BackendStatusInfo {
  id: string;
  name: string;
  role: 'primary' | 'backup' | 'emergency';
  modelVersion: string;
  state: 'ready' | 'cold-start' | 'degraded' | 'exhausted' | 'unavailable';
  remainingUnits?: number | null;
  monthlyBudget?: number | null;
  maxVisitsLimit?: number | null;
}

export interface StatusResponse {
  backends: BackendStatusInfo[];
  usedUnits?: number | null;
  monthBudget?: number | null;
  serverTime: string;
}

function mapHttpError(status: number, payload: unknown): AiError {
  const p = (payload ?? {}) as { code?: string; message?: string };
  const message = p.message || `HTTP ${status}`;
  switch (p.code) {
    case 'EXHAUSTED':
      return new AiError('EXHAUSTED', message, status);
    case 'COLD_START':
      return new AiError('COLD_START', message, status);
    case 'RATE_LIMITED':
    case 'CONCURRENCY_LIMIT':
      return new AiError('RATE_LIMITED', message, status);
    case 'NO_RESULT':
      return new AiError('NO_RESULT', message, status);
    case 'BAD_REQUEST':
      return new AiError('BAD_REQUEST', message, status);
    default:
      break;
  }
  if (status === 429) return new AiError('RATE_LIMITED', message, status);
  if (status === 504) return new AiError('COLD_START', message, status);
  if (status === 400 || status === 422) return new AiError('BAD_REQUEST', message, status);
  if (status >= 500) return new AiError('UPSTREAM', message, status);
  return new AiError('UNKNOWN', message, status);
}

export class AiClient {
  constructor(
    private baseUrl: string,
    private fetchImpl: typeof fetch = (...args) => fetch(...args),
  ) {}

  get configured(): boolean {
    return this.baseUrl.trim().length > 0;
  }

  private url(path: string): string {
    return this.baseUrl.trim().replace(/\/+$/, '') + path;
  }

  async getStatus(signal?: AbortSignal): Promise<StatusResponse> {
    if (!this.configured) throw new AiError('NOT_CONFIGURED', '未配置 AI 代理地址');
    let res: Response;
    try {
      res = await this.fetchImpl(this.url('/v1/status'), { method: 'GET', signal });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new AiError('NETWORK', '无法连接 AI 代理');
    }
    if (!res.ok) {
      let payload: unknown = null;
      try {
        payload = await res.json();
      } catch {
        /* ignore */
      }
      throw mapHttpError(res.status, payload);
    }
    return (await res.json()) as StatusResponse;
  }

  async requestBestMove(req: BestMoveRequest, signal?: AbortSignal): Promise<BestMoveResponse> {
    if (!this.configured) throw new AiError('NOT_CONFIGURED', '未配置 AI 代理地址');
    let res: Response;
    try {
      res = await this.fetchImpl(this.url('/v1/bestmove'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
        signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new AiError('NETWORK', '无法连接 AI 代理');
    }
    if (!res.ok) {
      let payload: unknown = null;
      try {
        payload = await res.json();
      } catch {
        /* ignore */
      }
      throw mapHttpError(res.status, payload);
    }
    let data: BestMoveResponse;
    try {
      data = (await res.json()) as BestMoveResponse;
    } catch {
      throw new AiError('UPSTREAM', 'AI 代理返回了无法解析的响应');
    }
    if (!data || typeof data.move !== 'string') {
      throw new AiError('NO_RESULT', 'AI 代理未返回着法');
    }
    return data;
  }
}

export interface SchedulerOptions {
  /** 单次请求超时（含冷启动），默认 150 s */
  timeoutMs?: number;
  /** 失败后自动重试次数，默认 1 */
  retries?: number;
  /** 重试前的延迟（毫秒），默认 400；用于抗间歇性网络重置 */
  retryDelayMs?: number;
  /** 限流 / 冷启动 / 超时类错误的退避基数（毫秒），默认 1500；乘以第几次失败 */
  rateLimitDelayMs?: number;
  now?: () => number;
  newTaskId?: () => string;
  /** 降级为双人控盘时通知 UI */
  onFallback?: (side: Color, message: string) => void;
  /** 思考状态变化（开始 / 结束 / 丢弃）时通知 UI */
  onThinkingChange?: () => void;
}

interface InflightTask {
  taskId: string;
  gameId: string;
  epoch: number;
  side: Color;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  startedAt: number;
}

export class AiScheduler {
  private inflight: InflightTask | null = null;
  private failures = 0;
  private disposed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private session: GameSession,
    private client: Pick<AiClient, 'requestBestMove'>,
    private options: SchedulerOptions = {},
  ) {}

  get thinking(): boolean {
    return this.inflight !== null;
  }

  /** 每次对局状态变更后调用：决定是否触发 / 取消 AI */
  tick(): void {
    if (this.disposed) return;
    const s = this.session.state;
    const shouldRun = s.status === 'active' && s.phase === 'playing' && s.control[s.toMove] === 'AI';

    if (!shouldRun) {
      this.clearRetryTimer();
      if (this.inflight) {
        this.cancelInflight();
      } else if (s.activeAiTaskId !== null || s.thinkingSince !== null) {
        this.session.setAiRuntime({ activeAiTaskId: null, aiTaskEpoch: null, thinkingSince: null });
      }
      return;
    }

    if (this.inflight) {
      if (this.inflight.epoch === s.epoch && this.inflight.gameId === s.gameId) return;
      this.cancelInflight();
    }
    this.start();
  }

  /** 手动重试（清除失败计数后重新调度） */
  retryNow(): void {
    this.failures = 0;
    this.clearRetryTimer();
    if (this.inflight) this.cancelInflight();
    this.tick();
  }

  dispose(): void {
    this.disposed = true;
    this.clearRetryTimer();
    this.cancelInflight();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private cancelInflight(): void {
    const f = this.inflight;
    if (!f) return;
    this.inflight = null;
    f.cancelled = true;
    clearTimeout(f.timer);
    f.controller.abort();
    this.session.setAiRuntime({ activeAiTaskId: null, aiTaskEpoch: null, thinkingSince: null });
    this.options.onThinkingChange?.();
  }

  private start(): void {
    this.clearRetryTimer();
    const s = this.session.state;
    const now = this.options.now ?? (() => Date.now());
    const epoch = s.epoch;
    const gameId = s.gameId;
    const side = s.toMove;
    const taskId =
      this.options.newTaskId?.() ??
      `ai-${epoch}-${Math.random().toString(36).slice(2, 8)}`;
    const startedAt = now();

    this.session.setAiRuntime({
      activeAiTaskId: taskId,
      aiTaskEpoch: epoch,
      thinkingSince: startedAt,
      lastAiError: null,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 150_000);
    const record: InflightTask = {
      taskId,
      gameId,
      epoch,
      side,
      controller,
      timer,
      cancelled: false,
      startedAt,
    };
    this.inflight = record;
    this.options.onThinkingChange?.();

    const req: BestMoveRequest = {
      gameId,
      epoch,
      revision: s.revision,
      boardSize: s.boardSize,
      rules: s.rulesPreset,
      komi: s.komi,
      moves: s.moveHistory.map((m) => ({
        color: m.color,
        move: m.coord ? toGtp(s.boardSize, m.coord) : 'pass',
      })),
      maxVisits: s.maxVisits,
    };

    this.client.requestBestMove(req, controller.signal).then(
      (res) => this.onResult(record, res),
      (err) => this.onError(record, err),
    );
  }

  private onResult(rec: InflightTask, res: BestMoveResponse): void {
    if (rec.cancelled) return;
    clearTimeout(rec.timer);
    if (this.inflight === rec) this.inflight = null;

    const s = this.session.state;
    const now = this.options.now ?? (() => Date.now());
    const elapsed = Math.max(0, now() - rec.startedAt);

    if (s.gameId !== rec.gameId || s.epoch !== rec.epoch || s.activeAiTaskId !== rec.taskId) {
      this.session.noteDropped('epoch-mismatch');
      this.options.onThinkingChange?.();
      return;
    }
    if (s.control[rec.side] !== 'AI' || s.toMove !== rec.side) {
      this.session.noteDropped('control-changed');
      this.session.setAiRuntime({ activeAiTaskId: null, aiTaskEpoch: null, thinkingSince: null });
      this.options.onThinkingChange?.();
      return;
    }

    const coord = fromGtp(s.boardSize, res.move);
    if (coord === undefined) {
      this.handleFailure(rec, new AiError('INVALID_MOVE', `AI 返回非法着法：${res.move}`), elapsed);
      return;
    }

    const outcome =
      coord === null
        ? this.session.pass(rec.side, 'AI', elapsed)
        : this.session.play(rec.side, coord.x, coord.y, 'AI', elapsed);

    if (!outcome.ok) {
      this.handleFailure(
        rec,
        new AiError('INVALID_MOVE', `AI 着法被规则拒绝：${res.move}（${outcome.error ?? '非法'}）`),
        elapsed,
      );
      return;
    }

    this.failures = 0;
    this.options.onThinkingChange?.();
  }

  private onError(rec: InflightTask, err: unknown): void {
    if (rec.cancelled) return;
    clearTimeout(rec.timer);
    if (this.inflight === rec) this.inflight = null;
    const now = this.options.now ?? (() => Date.now());
    const elapsed = Math.max(0, now() - rec.startedAt);
    this.handleFailure(rec, err, elapsed);
  }

  private handleFailure(rec: InflightTask, err: unknown, _elapsed: number): void {
    const s = this.session.state;
    if (s.gameId !== rec.gameId || s.epoch !== rec.epoch) {
      this.session.noteDropped('stale-error');
      this.options.onThinkingChange?.();
      return;
    }

    let message: string;
    if (err instanceof AiError) message = err.message;
    else if (err instanceof DOMException && err.name === 'AbortError') message = 'AI 请求超时';
    else if (err instanceof Error) message = err.message;
    else message = String(err);

    const retries = this.options.retries ?? 1;
    if (this.failures < retries) {
      this.failures += 1;
      this.session.setAiRuntime({
        activeAiTaskId: null,
        aiTaskEpoch: null,
        thinkingSince: null,
        lastAiError: message,
      });
      const isBackoff =
        err instanceof AiError &&
        (err.code === 'RATE_LIMITED' || err.code === 'COLD_START' || err.code === 'TIMEOUT');
      const base = isBackoff
        ? (this.options.rateLimitDelayMs ?? 1500)
        : (this.options.retryDelayMs ?? 400);
      const delay = base * this.failures;
      this.clearRetryTimer();
      if (delay <= 0) {
        this.start();
      } else {
        // 延迟重试：期间若对局状态变化（epoch 改变）则放弃
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          const cur = this.session.state;
          if (cur.gameId === rec.gameId && cur.epoch === rec.epoch) this.start();
        }, delay);
      }
      return;
    }

    this.failures = 0;
    this.session.setAiRuntime({
      activeAiTaskId: null,
      aiTaskEpoch: null,
      thinkingSince: null,
      lastAiError: message,
    });
    this.session.noteAiError(message);
    // L4：全部免费远程源不可用 → AI 暂停，转双人自由控盘，对局不中断
    this.session.setControl(rec.side, 'HUMAN', 'FALLBACK');
    this.options.onFallback?.(rec.side, message);
    this.options.onThinkingChange?.();
  }
}
