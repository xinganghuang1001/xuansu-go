/**
 * 玄素弈 AI 代理层（Cloudflare Workers Free）
 * 职责：保管第三方 Token、CORS 白名单、限流、结果缓存、额度计量、免费远程源切换
 * 绝不启动本地推理、绝不自动付费、绝不向前端暴露任何 Token
 */
import {
  buildKataGoRequest,
  extractUpstreamError,
  fingerprint,
  intEnv,
  isPassMove,
  monthKey,
  normalizeKataGoResponse,
  resolveCors,
  validateBestMove,
  type Env,
  type KataGoAnalyzeRequest,
  type NormalizedRequest,
  type NormalizedResult,
} from './lib';

export type BackendId = 'read19' | 'backup';

export interface BackendRuntime {
  state: 'ready' | 'cold-start' | 'degraded' | 'exhausted' | 'unavailable';
  lastOkAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  totalRequests: number;
  totalUnits: number;
  avgLatencyMs: number | null;
}

export interface CachedResult {
  move: string;
  winrate: number;
  scoreLead: number;
  visits: number;
  backend: string;
  backendName: string;
  modelVersion: string;
}

export interface ProxyState {
  monthKey: string;
  usedUnits: number;
  cache: Map<string, { value: CachedResult; expiresAt: number }>;
  /** 在途请求占位（起始时间戳），超过上游超时窗口自动清理，防止中断请求导致计数泄漏 */
  inflight: number[];
  rate: Map<string, { count: number; resetAt: number }>;
  backends: Record<string, BackendRuntime>;
}

export interface HandlerDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  state?: ProxyState;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const RATE_LIMIT_PER_MIN = 60;
const MAX_CONCURRENCY = 3;

export function createState(now = Date.now()): ProxyState {
  return {
    monthKey: monthKey(now),
    usedUnits: 0,
    cache: new Map(),
    inflight: [],
    rate: new Map(),
    backends: {},
  };
}

const defaultState = createState();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runtimeOf(state: ProxyState, id: string): BackendRuntime {
  let rt = state.backends[id];
  if (!rt) {
    rt = {
      state: 'ready',
      lastOkAt: null,
      lastErrorAt: null,
      lastError: null,
      consecutiveFailures: 0,
      totalRequests: 0,
      totalUnits: 0,
      avgLatencyMs: null,
    };
    state.backends[id] = rt;
  }
  return rt;
}

class UpstreamError extends Error {
  constructor(
    public status: number,
    message: string,
    public code: 'UPSTREAM' | 'COLD_START' | 'RATE_LIMITED' | 'NO_RESULT',
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

interface BackendDef {
  id: BackendId;
  name: string;
  role: 'primary' | 'backup';
  configured: boolean;
  modelVersion: string;
  call: (req: KataGoAnalyzeRequest, timeoutMs: number) => Promise<unknown>;
}

function makeBackends(env: Env, fetchImpl: typeof fetch): BackendDef[] {
  const read19Token = (env.READ19_TOKEN ?? '').trim();
  const read19Url = env.READ19_ANALYZE_URL || 'https://go.malu.moe/v1/analyze';
  const backupUrl = (env.BACKUP_API_URL ?? '').trim();
  const backupKey = (env.BACKUP_API_KEY ?? '').trim();

  return [
    {
      id: 'read19',
      name: 'Read19 云端 KataGo（免费 Beta）',
      role: 'primary',
      configured: read19Token.length > 0,
      modelVersion: env.READ19_MODEL_VERSION || '由服务方维护',
      call: async (req, timeoutMs) => {
        const res = await fetchWithTimeout(
          fetchImpl,
          read19Url,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${read19Token}`,
            },
            // Read19 REST 实测格式：标准 KataGo 请求需包一层 {"query": {...}}
            // 响应：{ results: [ { moveInfos, rootInfo, ... } ], usage }，胜率/目差固定黑方视角
            body: JSON.stringify({ query: req }),
          },
          timeoutMs,
        );
        const text = await res.text();
        if (!res.ok) {
          const detail = extractUpstreamError(text) ?? `HTTP ${res.status}`;
          const code = res.status === 429 || res.status === 402 ? 'RATE_LIMITED' : 'UPSTREAM';
          throw new UpstreamError(res.status, `Read19：${detail}`, code);
        }
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new UpstreamError(502, 'Read19 返回了非 JSON 响应', 'UPSTREAM');
        }
      },
    },
    {
      id: 'backup',
      name: '公共测试型 KataGo API（备援）',
      role: 'backup',
      configured: backupUrl.length > 0,
      modelVersion: env.BACKUP_MODEL_VERSION || '由服务方维护',
      call: async (req, timeoutMs) => {
        const res = await fetchWithTimeout(
          fetchImpl,
          backupUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(backupKey ? { Authorization: `Bearer ${backupKey}` } : {}),
            },
            body: JSON.stringify(req),
          },
          timeoutMs,
        );
        const text = await res.text();
        if (!res.ok) {
          const detail = extractUpstreamError(text) ?? `HTTP ${res.status}`;
          const code = res.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM';
          throw new UpstreamError(res.status, `备援源：${detail}`, code);
        }
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new UpstreamError(502, '备援源返回了非 JSON 响应', 'UPSTREAM');
        }
      },
    },
  ];
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    if (name === 'AbortError' || name === 'TimeoutError') {
      throw new UpstreamError(504, `上游超时（${Math.round(timeoutMs / 1000)}s）`, 'COLD_START');
    }
    throw new UpstreamError(502, `上游不可达：${err instanceof Error ? err.message : String(err)}`, 'UPSTREAM');
  } finally {
    clearTimeout(timer);
  }
}

function corsHeaders(allowOrigin: string | null): Record<string, string> {
  const h: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (allowOrigin) h['Access-Control-Allow-Origin'] = allowOrigin;
  return h;
}

function json(
  data: unknown,
  status: number,
  cors: Record<string, string>,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...cors,
      ...extra,
    },
  });
}

// ---------- 用量与缓存（内存 + 可选 KV） ----------

async function readUsedUnits(env: Env, state: ProxyState, nowMs: number): Promise<number> {
  const key = monthKey(nowMs);
  if (state.monthKey !== key) {
    state.monthKey = key;
    state.usedUnits = 0;
    state.cache.clear();
  }
  if (env.AI_CACHE) {
    try {
      const raw = await env.AI_CACHE.get(`usage:${key}`);
      if (raw !== null) {
        const n = parseInt(raw, 10);
        if (Number.isFinite(n) && n > state.usedUnits) state.usedUnits = n;
      }
    } catch {
      /* KV 不可用时退回内存计量 */
    }
  }
  return state.usedUnits;
}

async function addUsage(env: Env, state: ProxyState, nowMs: number, units: number): Promise<void> {
  state.usedUnits += units;
  const key = monthKey(nowMs);
  if (env.AI_CACHE) {
    try {
      await env.AI_CACHE.put(`usage:${key}`, String(state.usedUnits), { expirationTtl: 60 * 60 * 24 * 40 });
    } catch {
      /* ignore */
    }
  }
}

async function cacheGet(env: Env, state: ProxyState, fp: string, nowMs: number): Promise<CachedResult | null> {
  const mem = state.cache.get(fp);
  if (mem) {
    if (mem.expiresAt > nowMs) return mem.value;
    state.cache.delete(fp);
  }
  if (env.AI_CACHE) {
    try {
      const raw = await env.AI_CACHE.get(`cache:${fp}`);
      if (raw) {
        const parsed = JSON.parse(raw) as { expiresAt: number; value: CachedResult };
        if (parsed && parsed.expiresAt > nowMs && parsed.value) return parsed.value;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

async function cacheSet(env: Env, state: ProxyState, fp: string, value: CachedResult, nowMs: number): Promise<void> {
  const expiresAt = nowMs + CACHE_TTL_MS;
  state.cache.set(fp, { value, expiresAt });
  if (state.cache.size > 200) {
    const oldest = state.cache.keys().next().value;
    if (oldest !== undefined) state.cache.delete(oldest);
  }
  if (env.AI_CACHE) {
    try {
      await env.AI_CACHE.put(`cache:${fp}`, JSON.stringify({ expiresAt, value }), { expirationTtl: 300 });
    } catch {
      /* ignore */
    }
  }
}

function allowRate(state: ProxyState, ip: string, nowMs: number): boolean {
  const entry = state.rate.get(ip);
  if (!entry || entry.resetAt <= nowMs) {
    state.rate.set(ip, { count: 1, resetAt: nowMs + 60_000 });
    if (state.rate.size > 5000) state.rate.clear();
    return true;
  }
  if (entry.count >= RATE_LIMIT_PER_MIN) return false;
  entry.count += 1;
  return true;
}

// ---------- 路由处理 ----------

async function handleBestMove(
  request: Request,
  env: Env,
  state: ProxyState,
  now: () => number,
  fetchImpl: typeof fetch,
  cors: Record<string, string>,
): Promise<Response> {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
  if (!allowRate(state, ip, now())) {
    return json({ code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' }, 429, cors);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ code: 'BAD_REQUEST', message: '请求体不是合法 JSON' }, 400, cors);
  }

  const maxVisitsLimit = intEnv(env.MAX_VISITS_LIMIT, 1000);
  const validated = validateBestMove(body, maxVisitsLimit);
  if (!validated.ok) {
    return json({ code: 'BAD_REQUEST', message: validated.error }, 400, cors);
  }
  const req: NormalizedRequest = validated.value;

  const budget = intEnv(env.MONTHLY_UNIT_BUDGET, 100_000);
  const used = await readUsedUnits(env, state, now());
  if (used >= budget) {
    return json(
      {
        code: 'EXHAUSTED',
        message: '本月免费分析额度已用完，AI 已暂停（不自动付费）。请等待额度恢复或使用双人自由控盘。',
      },
      429,
      cors,
    );
  }

  // 预算保护：用到 80% 后自动降预算，延长免费额度可用时长
  const ratio = used / budget;
  let effectiveVisits = Math.min(req.maxVisits, maxVisitsLimit);
  if (ratio >= 0.8) effectiveVisits = Math.min(effectiveVisits, 300);
  const effectiveReq: NormalizedRequest = { ...req, maxVisits: effectiveVisits };

  const fp = fingerprint(effectiveReq, 'v1');
  const cached = await cacheGet(env, state, fp, now());
  if (cached) {
    return json({ ...cached, cached: true }, 200, cors, { 'X-Xuansu-Backend': cached.backend });
  }

  // 并发闸：在途占位带时间戳，超过上游超时窗口的陈旧占位自动清理（防止中断请求导致计数泄漏）
  const staleMs = intEnv(env.UPSTREAM_TIMEOUT_MS, 140_000) + 15_000;
  const pruneInflight = (): void => {
    const cutoff = now() - staleMs;
    state.inflight = state.inflight.filter((t) => t > cutoff);
  };
  pruneInflight();
  if (state.inflight.length >= MAX_CONCURRENCY) {
    // 并发已满：短暂等待后再试一次，避免瞬时抖动直接失败
    await sleep(Math.max(1, intEnv(env.CONCURRENCY_WAIT_MS, 1200)));
    pruneInflight();
    if (state.inflight.length >= MAX_CONCURRENCY) {
      return json(
        { code: 'CONCURRENCY_LIMIT', message: 'AI 代理并发已满，请稍后重试' },
        429,
        cors,
        { 'Retry-After': '2' },
      );
    }
  }

  const allBackends = makeBackends(env, fetchImpl);
  if (req.backendId && !allBackends.some((b) => b.id === req.backendId)) {
    return json({ code: 'BAD_REQUEST', message: `未知后端：${req.backendId}` }, 400, cors);
  }
  const candidates = allBackends.filter((b) => b.configured && (!req.backendId || b.id === req.backendId));
  if (candidates.length === 0) {
    return json(
      {
        code: 'NO_BACKEND',
        message: 'AI 代理尚未配置任何免费远程源（缺少 READ19_TOKEN 等 Secret），请按 workers/ai-proxy/README.md 配置。',
      },
      503,
      cors,
    );
  }

  const slot = now();
  state.inflight.push(slot);
  const attempts: { backend: string; code: string; message: string }[] = [];
  try {
    for (const backend of candidates) {
      const rt = runtimeOf(state, backend.id);
      const recentlyOk = rt.lastOkAt !== null && now() - rt.lastOkAt < 5 * 60_000;
      const timeoutMs = recentlyOk
        ? intEnv(env.REGULAR_TIMEOUT_MS, 30_000)
        : intEnv(env.UPSTREAM_TIMEOUT_MS, 140_000);
      const started = now();
      try {
        const kgReq = buildKataGoRequest(effectiveReq, fp);
        const raw = await backend.call(kgReq, timeoutMs);
        const norm: NormalizedResult | null = normalizeKataGoResponse(raw);
        if (!norm || !norm.move) {
          throw new UpstreamError(502, '上游未返回候选着法', 'NO_RESULT');
        }
        const units = norm.visits > 0 ? Math.round(norm.visits) : effectiveVisits;
        rt.state = 'ready';
        rt.lastOkAt = now();
        rt.lastError = null;
        rt.consecutiveFailures = 0;
        rt.totalRequests += 1;
        rt.totalUnits += units;
        const latency = now() - started;
        rt.avgLatencyMs = rt.avgLatencyMs === null ? latency : Math.round(rt.avgLatencyMs * 0.8 + latency * 0.2);
        await addUsage(env, state, now(), units);

        const result: CachedResult = {
          move: isPassMove(norm.move) ? 'pass' : norm.move,
          winrate: norm.winrate,
          scoreLead: norm.scoreLead,
          visits: units,
          backend: backend.id,
          backendName: backend.name,
          modelVersion: backend.modelVersion,
        };
        await cacheSet(env, state, fp, result, now());
        return json(result, 200, cors, { 'X-Xuansu-Backend': backend.id });
      } catch (err) {
        const ue =
          err instanceof UpstreamError
            ? err
            : new UpstreamError(502, err instanceof Error ? err.message : String(err), 'UPSTREAM');
        rt.consecutiveFailures += 1;
        rt.lastError = ue.message;
        rt.lastErrorAt = now();
        rt.state = ue.code === 'COLD_START' ? 'cold-start' : 'degraded';
        attempts.push({ backend: backend.id, code: ue.code, message: ue.message });
      }
    }

    const allTimeout = attempts.length > 0 && attempts.every((a) => a.code === 'COLD_START');
    const anyRate = attempts.some((a) => a.code === 'RATE_LIMITED');
    const status = allTimeout ? 504 : anyRate ? 429 : 502;
    const code = allTimeout ? 'COLD_START' : anyRate ? 'RATE_LIMITED' : 'UPSTREAM';
    return json(
      {
        code,
        message: `所有免费远程 AI 源均不可用：${attempts.map((a) => `${a.backend}: ${a.message}`).join('；')}`,
        attempts,
      },
      status,
      cors,
    );
  } finally {
    const i = state.inflight.indexOf(slot);
    if (i >= 0) state.inflight.splice(i, 1);
  }
}

async function handleStatus(
  env: Env,
  state: ProxyState,
  now: () => number,
  fetchImpl: typeof fetch,
  cors: Record<string, string>,
): Promise<Response> {
  const nowMs = now();
  const used = await readUsedUnits(env, state, nowMs);
  const budget = intEnv(env.MONTHLY_UNIT_BUDGET, 100_000);
  const maxVisitsLimit = intEnv(env.MAX_VISITS_LIMIT, 1000);
  const backends = makeBackends(env, fetchImpl).map((b) => {
    const rt = state.backends[b.id];
    let st: BackendRuntime['state'] = rt?.state ?? 'ready';
    if (!b.configured) st = 'unavailable';
    else if (used >= budget) st = 'exhausted';
    return {
      id: b.id,
      name: b.name,
      role: b.role,
      modelVersion: b.modelVersion,
      state: st,
      remainingUnits: Math.max(0, budget - used),
      monthlyBudget: budget,
      maxVisitsLimit,
      lastError: rt?.lastError ?? null,
    };
  });
  return json(
    {
      backends,
      usedUnits: used,
      monthBudget: budget,
      serverTime: new Date(nowMs).toISOString(),
    },
    200,
    cors,
  );
}

async function handleUsage(
  env: Env,
  state: ProxyState,
  now: () => number,
  fetchImpl: typeof fetch,
  cors: Record<string, string>,
): Promise<Response> {
  const nowMs = now();
  const used = await readUsedUnits(env, state, nowMs);
  const budget = intEnv(env.MONTHLY_UNIT_BUDGET, 100_000);
  let upstream: unknown = null;
  const token = (env.READ19_TOKEN ?? '').trim();
  if (token) {
    try {
      const url = env.READ19_USAGE_URL || 'https://go.malu.moe/v1/usage';
      const res = await fetchWithTimeout(
        fetchImpl,
        url,
        { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
        10_000,
      );
      if (res.ok) upstream = (await res.json()) as unknown;
    } catch {
      upstream = null;
    }
  }
  return json(
    {
      localUsedUnits: used,
      localMonthlyBudget: budget,
      remainingUnits: Math.max(0, budget - used),
      upstream,
      serverTime: new Date(nowMs).toISOString(),
    },
    200,
    cors,
  );
}

export async function handleRequest(request: Request, env: Env, deps: HandlerDeps = {}): Promise<Response> {
  const now = deps.now ?? (() => Date.now());
  const state = deps.state ?? defaultState;
  const fetchImpl = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  const corsResult = resolveCors(origin, env.ALLOWED_ORIGINS);
  const cors = corsHeaders(corsResult.allowOrigin);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }

  if (corsResult.forbidden) {
    return json({ code: 'FORBIDDEN_ORIGIN', message: '该来源不在 CORS 白名单内' }, 403, cors);
  }

  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/v1/status' && request.method === 'GET') {
    return handleStatus(env, state, now, fetchImpl, cors);
  }
  if (path === '/v1/usage' && request.method === 'GET') {
    return handleUsage(env, state, now, fetchImpl, cors);
  }
  if (path === '/v1/bestmove' && request.method === 'POST') {
    return handleBestMove(request, env, state, now, fetchImpl, cors);
  }
  if (path === '/v1/cancel' && request.method === 'POST') {
    // 无状态代理无法真正取消上游；取消语义由客户端 epoch 作废保证
    return json(
      { ok: true, note: '无状态代理：取消以客户端 epoch 为准，过期结果会被丢弃' },
      200,
      cors,
    );
  }
  if (path === '/' || path === '/health') {
    return json({ ok: true, service: 'xuansu-go-ai-proxy', time: new Date(now()).toISOString() }, 200, cors);
  }

  return json({ code: 'NOT_FOUND', message: '接口不存在' }, 404, cors);
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
