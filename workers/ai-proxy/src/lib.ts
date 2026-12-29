/**
 * AI 代理层纯函数：请求校验、KataGo 协议构造与归一化、CORS、指纹
 * 不依赖 Cloudflare 运行时 API，可在 Node 下直接单测
 */

export interface KVLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface Env {
  /** Read19 分析密钥（kg_live_...），仅存于 Worker 环境变量/Secret */
  READ19_TOKEN?: string;
  READ19_ANALYZE_URL?: string;
  READ19_USAGE_URL?: string;
  READ19_MODEL_VERSION?: string;
  /** 备援：公共测试型 KataGo API（可选） */
  BACKUP_API_URL?: string;
  BACKUP_API_KEY?: string;
  BACKUP_MODEL_VERSION?: string;
  /** 逗号分隔的 CORS 白名单 */
  ALLOWED_ORIGINS?: string;
  MONTHLY_UNIT_BUDGET?: string;
  MAX_VISITS_LIMIT?: string;
  UPSTREAM_TIMEOUT_MS?: string;
  REGULAR_TIMEOUT_MS?: string;
  /** 并发已满时的短暂等待窗口（毫秒），默认 1200 */
  CONCURRENCY_WAIT_MS?: string;
  /** 可选 KV：跨 isolate 缓存与月度额度计量 */
  AI_CACHE?: KVLike;
}

export const RULES_WHITELIST = ['chinese', 'chinese-ogs', 'japanese', 'tromp-taylor'] as const;
export const BOARD_SIZES = [9, 13, 19] as const;

export interface MoveInput {
  color: 'B' | 'W';
  move: string;
}

export interface NormalizedRequest {
  boardSize: number;
  rules: string;
  komi: number;
  moves: MoveInput[];
  maxVisits: number;
  backendId?: string;
}

export type ValidationResult =
  | { ok: true; value: NormalizedRequest }
  | { ok: false; error: string };

const MOVE_RE = /^(pass|[A-HJ-T](?:[1-9]|1\d))$/i;

export function isPassMove(m: string): boolean {
  return m.trim().toLowerCase() === 'pass';
}

export function validateBestMove(body: unknown, maxVisitsLimit: number): ValidationResult {
  if (!body || typeof body !== 'object') return { ok: false, error: '请求体必须是 JSON 对象' };
  const b = body as Record<string, unknown>;

  const boardSize = Number(b.boardSize ?? 19);
  if (!BOARD_SIZES.includes(boardSize as (typeof BOARD_SIZES)[number])) {
    return { ok: false, error: 'boardSize 必须是 9 / 13 / 19' };
  }

  const rules = String(b.rules ?? 'chinese').toLowerCase();
  if (!RULES_WHITELIST.includes(rules as (typeof RULES_WHITELIST)[number])) {
    return { ok: false, error: `rules 必须是 ${RULES_WHITELIST.join(' / ')} 之一` };
  }

  const komi = Number(b.komi ?? 7.5);
  if (!Number.isFinite(komi) || komi < -100 || komi > 100) {
    return { ok: false, error: 'komi 超出范围' };
  }

  if (!Array.isArray(b.moves)) return { ok: false, error: 'moves 必须是数组' };
  if (b.moves.length > 1000) return { ok: false, error: 'moves 数量超过上限' };
  const moves: MoveInput[] = [];
  for (const raw of b.moves) {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'moves 元素格式非法' };
    const item = raw as Record<string, unknown>;
    const color = String(item.color ?? '').toUpperCase();
    const move = String(item.move ?? '').trim();
    if (color !== 'B' && color !== 'W') return { ok: false, error: 'moves.color 必须是 B 或 W' };
    if (!MOVE_RE.test(move)) return { ok: false, error: `非法着法：${move}` };
    moves.push({ color, move: isPassMove(move) ? 'pass' : move.toUpperCase() });
  }

  const rawVisits = Number(b.maxVisits ?? 500);
  if (!Number.isFinite(rawVisits) || rawVisits < 1) return { ok: false, error: 'maxVisits 必须是正整数' };
  const maxVisits = Math.min(Math.floor(rawVisits), Math.max(1, maxVisitsLimit));

  const backendId = typeof b.backendId === 'string' && b.backendId.trim() ? b.backendId.trim() : undefined;

  return { ok: true, value: { boardSize, rules, komi, moves, maxVisits, backendId } };
}

/** 标准 KataGo Analysis Engine 请求体 */
export interface KataGoAnalyzeRequest {
  id: string;
  moves: [string, string][];
  rules: string;
  komi: number;
  boardXSize: number;
  boardYSize: number;
  maxVisits: number;
  reportAnalysisWinratesAs: 'BLACK';
}

export function buildKataGoRequest(req: NormalizedRequest, id: string): KataGoAnalyzeRequest {
  return {
    id,
    moves: req.moves.map((m) => [m.color, m.move] as [string, string]),
    rules: req.rules,
    komi: req.komi,
    boardXSize: req.boardSize,
    boardYSize: req.boardSize,
    maxVisits: req.maxVisits,
    reportAnalysisWinratesAs: 'BLACK',
  };
}

export interface MoveCandidate {
  move: string;
  visits: number;
  winrate: number;
  scoreLead: number;
  order: number;
}

export interface NormalizedResult {
  move: string;
  winrate: number;
  scoreLead: number;
  visits: number;
  candidates: MoveCandidate[];
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0.5;
  return Math.min(1, Math.max(0, v));
}

/**
 * 归一化 KataGo 分析输出：取 order 最小（或 visits 最大）的候选着法，
 * 胜率 / 目差统一为黑方视角（Read19 实测固定返回黑方视角）。
 * 兼容三种包装：
 * - Read19 REST：{ results: [ { moveInfos, rootInfo, ... } ] }
 * - { data: {...} }
 * - 标准 KataGo Analysis JSON：{ moveInfos, rootInfo, ... }
 */
export function normalizeKataGoResponse(raw: unknown): NormalizedResult | null {
  if (!raw || typeof raw !== 'object') return null;
  let obj = raw as Record<string, unknown>;
  if (obj.error) return null;
  // Read19 REST 包装
  if (Array.isArray(obj.results) && obj.results.length > 0 && obj.results[0] && typeof obj.results[0] === 'object') {
    obj = obj.results[0] as Record<string, unknown>;
  }
  // 兼容 { data: {...} } 包装
  if (obj.data && typeof obj.data === 'object') obj = obj.data as Record<string, unknown>;
  if (obj.error) return null;

  const infosRaw = obj.moveInfos;
  if (!Array.isArray(infosRaw) || infosRaw.length === 0) return null;

  const infos = infosRaw
    .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object' && typeof (m as Record<string, unknown>).move === 'string')
    .map((m) => ({
      move: String(m.move),
      visits: Number.isFinite(Number(m.visits)) ? Number(m.visits) : 0,
      winrate: clamp01(Number(m.winrate ?? 0.5)),
      scoreLead: Number.isFinite(Number(m.scoreLead)) ? Number(m.scoreLead) : 0,
      order: Number.isFinite(Number(m.order)) ? Number(m.order) : Number.MAX_SAFE_INTEGER,
    }));

  if (infos.length === 0) return null;

  infos.sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return b.visits - a.visits;
  });

  const best = infos[0];
  const root = (obj.rootInfo ?? {}) as Record<string, unknown>;
  const rootVisits = Number.isFinite(Number(root.visits)) ? Number(root.visits) : 0;
  const rootWinrate = Number.isFinite(Number(root.winrate)) ? clamp01(Number(root.winrate)) : best.winrate;

  return {
    move: isPassMove(best.move) ? 'pass' : best.move.toUpperCase(),
    winrate: best.visits > 0 ? best.winrate : rootWinrate,
    scoreLead: best.scoreLead,
    visits: best.visits > 0 ? best.visits : rootVisits,
    candidates: infos.slice(0, 5),
  };
}

/** 局面指纹（含规则、贴目、手序、预算），用于结果缓存与上游请求 id */
export function fingerprint(req: NormalizedRequest, extra = ''): string {
  const payload = JSON.stringify([
    req.boardSize,
    req.rules,
    req.komi,
    req.maxVisits,
    extra,
    req.moves.map((m) => `${m.color}:${m.move}`),
  ]);
  let h = 2166136261;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `xs-${(h >>> 0).toString(16)}-${payload.length.toString(16)}`;
}

export interface CorsResult {
  /** 若 Origin 在白名单内则返回允许的 Origin，否则 null */
  allowOrigin: string | null;
  /** Origin 存在但不在白名单 */
  forbidden: boolean;
}

export function resolveCors(origin: string | null, allowedRaw: string | undefined): CorsResult {
  const allowed = (allowedRaw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowed.includes('*')) return { allowOrigin: origin ?? '*', forbidden: false };
  if (!origin) return { allowOrigin: null, forbidden: false };
  if (allowed.includes(origin)) return { allowOrigin: origin, forbidden: false };
  return { allowOrigin: null, forbidden: true };
}

export function monthKey(nowMs: number): string {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function intEnv(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

/**
 * 从上游错误响应体提取可读信息，兼容：
 * - {"error":{"code":"EMAIL_NOT_VERIFIED","message":"..."}}
 * - {"error":"..."} / {"code":"...","message":"..."}
 * - 非 JSON 文本（截断返回）
 */
export function extractUpstreamError(text: string): string | null {
  if (!text) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const err = raw.error;
    if (err && typeof err === 'object') {
      const e = err as Record<string, unknown>;
      const msg = typeof e.message === 'string' ? e.message : '';
      const code = typeof e.code === 'string' ? e.code : '';
      if (msg || code) return `${msg}${code ? `（${code}）` : ''}`;
    }
    if (typeof err === 'string' && err) return err;
    if (typeof raw.message === 'string' && raw.message) {
      const code = typeof raw.code === 'string' ? `（${raw.code}）` : '';
      return `${raw.message}${code}`;
    }
  } catch {
    /* 非 JSON，退回原文 */
  }
  return text.slice(0, 160);
}
