import { describe, expect, it } from 'vitest';
import { handleRequest, createState } from '../workers/ai-proxy/src/index';
import {
  buildKataGoRequest,
  extractUpstreamError,
  fingerprint,
  normalizeKataGoResponse,
  resolveCors,
  validateBestMove,
  type Env,
} from '../workers/ai-proxy/src/lib';

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);

function kataGoReply(move = 'Q16', visits = 500) {
  return new Response(
    JSON.stringify({
      id: 'x',
      moveInfos: [
        { move, visits, winrate: 0.62, scoreLead: 3.4, order: 0, pv: [move] },
        { move: 'D4', visits: 120, winrate: 0.55, scoreLead: 1.0, order: 1, pv: ['D4'] },
      ],
      rootInfo: { winrate: 0.6, scoreLead: 3.0, visits },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof fetch;
}

function baseEnv(overrides: Partial<Env> = {}): Env {
  return {
    READ19_TOKEN: 'kg_live_test_token',
    READ19_ANALYZE_URL: 'https://go.malu.moe/v1/analyze',
    ALLOWED_ORIGINS: 'https://xinganghuang1001.github.io,http://localhost:5173',
    MONTHLY_UNIT_BUDGET: '100000',
    MAX_VISITS_LIMIT: '1000',
    UPSTREAM_TIMEOUT_MS: '5000',
    REGULAR_TIMEOUT_MS: '3000',
    ...overrides,
  };
}

function bestMoveRequest(body: unknown, origin = 'https://xinganghuang1001.github.io'): Request {
  return new Request('https://proxy.example/v1/bestmove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(body),
  });
}

const validBody = {
  gameId: 'g1',
  epoch: 3,
  revision: 3,
  boardSize: 19,
  rules: 'chinese',
  komi: 7.5,
  moves: [
    { color: 'B', move: 'Q16' },
    { color: 'W', move: 'D4' },
  ],
  maxVisits: 500,
};

describe('代理层纯函数', () => {
  it('validateBestMove 接受合法请求并 clamp maxVisits', () => {
    const r = validateBestMove({ ...validBody, maxVisits: 5000 }, 1000);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.maxVisits).toBe(1000);
      expect(r.value.moves).toHaveLength(2);
      expect(r.value.boardSize).toBe(19);
    }
    // 9 路与 13 路同样接受，并透传到 KataGo 请求
    for (const size of [9, 13]) {
      const v = validateBestMove({ ...validBody, boardSize: size, moves: [{ color: 'B', move: 'E5' }] }, 1000);
      expect(v.ok).toBe(true);
      if (v.ok) {
        const kg = buildKataGoRequest(v.value, 'fp');
        expect(kg.boardXSize).toBe(size);
        expect(kg.boardYSize).toBe(size);
      }
    }
  });

  it('validateBestMove 拒绝非法参数', () => {
    expect(validateBestMove({ ...validBody, boardSize: 11 }, 1000).ok).toBe(false);
    expect(validateBestMove({ ...validBody, rules: 'foo' }, 1000).ok).toBe(false);
    expect(validateBestMove({ ...validBody, moves: [{ color: 'B', move: 'ZZ99' }] }, 1000).ok).toBe(false);
    expect(validateBestMove({ ...validBody, moves: [{ color: 'X', move: 'A1' }] }, 1000).ok).toBe(false);
    expect(validateBestMove({ ...validBody, moves: 'nope' }, 1000).ok).toBe(false);
    expect(validateBestMove(null, 1000).ok).toBe(false);
  });

  it('buildKataGoRequest 输出标准 KataGo 分析请求', () => {
    const v = validateBestMove(validBody, 1000);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const req = buildKataGoRequest(v.value, 'fp-1');
    expect(req).toMatchObject({
      id: 'fp-1',
      rules: 'chinese',
      komi: 7.5,
      boardXSize: 19,
      boardYSize: 19,
      maxVisits: 500,
      reportAnalysisWinratesAs: 'BLACK',
      moves: [
        ['B', 'Q16'],
        ['W', 'D4'],
      ],
    });
  });

  it('normalizeKataGoResponse 取 order 最小候选，兼容 data 包装', () => {
    const raw = {
      data: {
        moveInfos: [
          { move: 'D4', visits: 400, winrate: 0.5, scoreLead: 1, order: 1 },
          { move: 'Q16', visits: 100, winrate: 0.6, scoreLead: 3, order: 0 },
        ],
        rootInfo: { winrate: 0.6, scoreLead: 3, visits: 500 },
      },
    };
    const r = normalizeKataGoResponse(raw);
    expect(r).not.toBeNull();
    expect(r!.move).toBe('Q16');
    expect(r!.visits).toBe(100);
    expect(r!.winrate).toBeCloseTo(0.6);
    expect(r!.candidates).toHaveLength(2);
    expect(normalizeKataGoResponse({ moveInfos: [] })).toBeNull();
    expect(normalizeKataGoResponse(null)).toBeNull();
    expect(normalizeKataGoResponse({ error: 'boom' })).toBeNull();
    // Read19 results[0] 包装
    const read19 = normalizeKataGoResponse({
      provider: 'onsite',
      results: [
        {
          moveInfos: [{ move: 'E4', visits: 19, winrate: 0.368, scoreLead: 0.229, order: 0 }],
          rootInfo: { winrate: 0.368, scoreLead: 0.229, visits: 19 },
        },
      ],
    });
    expect(read19).not.toBeNull();
    expect(read19!.move).toBe('E4');
    expect(read19!.winrate).toBeCloseTo(0.368);
    expect(normalizeKataGoResponse({ results: [] })).toBeNull();
  });

  it('normalizeKataGoResponse 保留 pass 着法', () => {
    const r = normalizeKataGoResponse({ moveInfos: [{ move: 'pass', visits: 100, winrate: 0.1, scoreLead: -20, order: 0 }] });
    expect(r!.move).toBe('pass');
  });

  it('fingerprint 对相同局面稳定、不同局面不同', () => {
    const v = validateBestMove(validBody, 1000);
    if (!v.ok) throw new Error('bad');
    const a = fingerprint(v.value, 'v1');
    const b = fingerprint({ ...v.value }, 'v1');
    const c = fingerprint({ ...v.value, moves: [{ color: 'B', move: 'Q16' }] }, 'v1');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('extractUpstreamError 解析 Read19 风格错误体', () => {
    expect(
      extractUpstreamError(JSON.stringify({ error: { code: 'EMAIL_NOT_VERIFIED', message: '请先验证邮箱后再开始分析。' } })),
    ).toBe('请先验证邮箱后再开始分析。（EMAIL_NOT_VERIFIED）');
    expect(extractUpstreamError(JSON.stringify({ error: 'boom' }))).toBe('boom');
    expect(extractUpstreamError(JSON.stringify({ code: 'X', message: 'bad' }))).toBe('bad（X）');
    expect(extractUpstreamError('plain text')).toBe('plain text');
    expect(extractUpstreamError('')).toBeNull();
  });

  it('上游 403 业务错误（邮箱未验证）透传可读信息', async () => {
    const env = baseEnv();
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch(
        () =>
          new Response(
            JSON.stringify({ error: { code: 'EMAIL_NOT_VERIFIED', message: '请先验证邮箱后再开始分析。' } }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          ),
      ),
      now: () => NOW,
      state: createState(NOW),
    });
    expect(res.status).toBe(502);
    const data = (await res.json()) as { message: string; attempts: { message: string }[] };
    expect(data.message).toContain('请先验证邮箱');
    expect(data.message).toContain('EMAIL_NOT_VERIFIED');
    expect(data.attempts[0].message).toContain('Read19');
  });

  it('CORS：白名单内的 Origin 放行，未知 Origin 拒绝', () => {
    const ok = resolveCors('https://xinganghuang1001.github.io', 'https://xinganghuang1001.github.io,http://localhost:5173');
    expect(ok).toEqual({ allowOrigin: 'https://xinganghuang1001.github.io', forbidden: false });
    const bad = resolveCors('https://evil.example', 'https://xinganghuang1001.github.io');
    expect(bad.forbidden).toBe(true);
    expect(resolveCors(null, 'https://xinganghuang1001.github.io').forbidden).toBe(false);
  });
});

describe('Worker 代理接口', () => {
  it('未配置任何后端时返回 503 NO_BACKEND', async () => {
    const env = baseEnv({ READ19_TOKEN: '' });
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch(() => { throw new Error('不应调用上游'); }),
      now: () => NOW,
      state: createState(NOW),
    });
    expect(res.status).toBe(503);
    const data = (await res.json()) as { code: string };
    expect(data.code).toBe('NO_BACKEND');
  });

  it('主源成功：转发请求、归一化响应、带 CORS 头', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const env = baseEnv();
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch((url, init) => {
        calls.push({ url, init });
        return kataGoReply('Q16', 480);
      }),
      now: () => NOW,
      state: createState(NOW),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://xinganghuang1001.github.io');
    expect(res.headers.get('X-Xuansu-Backend')).toBe('read19');
    const data = (await res.json()) as Record<string, unknown>;
    expect(data.move).toBe('Q16');
    expect(data.backend).toBe('read19');
    expect(data.visits).toBe(480);
    expect(data.winrate).toBeCloseTo(0.62);
    // 上游请求携带 Token 且不泄露给前端
    expect(calls[0].url).toBe('https://go.malu.moe/v1/analyze');
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer kg_live_test_token');
    const body = JSON.parse(String(calls[0].init?.body)) as {
      query: Record<string, unknown>;
    };
    // Read19 REST 需要 {"query": {...}} 包装
    expect(body.query.rules).toBe('chinese');
    expect(body.query.reportAnalysisWinratesAs).toBe('BLACK');
    expect(body.query.boardXSize).toBe(19);
    expect(JSON.stringify(data)).not.toContain('kg_live_test_token');
  });

  it('兼容 Read19 真实响应结构（results[0] 包装）', async () => {
    const env = baseEnv();
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch(
        () =>
          new Response(
            JSON.stringify({
              id: 'bbf3c80e',
              _read19Timing: { resultMs: 235 },
              provider: 'onsite',
              providerJobId: 'onsite-1',
              results: [
                {
                  id: 'fp',
                  isDuringSearch: false,
                  turnNumber: 2,
                  rootInfo: { winrate: 0.368, scoreLead: 0.23, visits: 10 },
                  moveInfos: [
                    { move: 'Q16', order: 0, visits: 9, winrate: 0.364, scoreLead: 0.198, pv: ['Q16'] },
                    { move: 'D4', order: 1, visits: 1, winrate: 0.36, scoreLead: 0.1, pv: ['D4'] },
                  ],
                },
              ],
              usage: { units: 10 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      ),
      now: () => NOW,
      state: createState(NOW),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { move: string; visits: number; winrate: number; backend: string };
    expect(data.move).toBe('Q16');
    expect(data.visits).toBe(9);
    expect(data.winrate).toBeCloseTo(0.364);
    expect(data.backend).toBe('read19');
  });

  it('相同局面命中缓存，不再消耗上游额度', async () => {
    let upstreamCalls = 0;
    const env = baseEnv();
    const state = createState(NOW);
    const deps = {
      fetchImpl: fakeFetch(() => {
        upstreamCalls += 1;
        return kataGoReply('Q16', 480);
      }),
      now: () => NOW,
      state,
    };
    const first = await handleRequest(bestMoveRequest(validBody), env, deps);
    const second = await handleRequest(bestMoveRequest(validBody), env, deps);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(upstreamCalls).toBe(1);
    const data = (await second.json()) as { cached?: boolean };
    expect(data.cached).toBe(true);
  });

  it('主源失败自动切备援源', async () => {
    const env = baseEnv({ BACKUP_API_URL: 'https://backup.example/analyze', BACKUP_API_KEY: 'bk' });
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch((url) => {
        if (url.includes('malu.moe')) return new Response('upstream error', { status: 500 });
        return kataGoReply('D4', 300);
      }),
      now: () => NOW,
      state: createState(NOW),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Xuansu-Backend')).toBe('backup');
    const data = (await res.json()) as { move: string; backend: string };
    expect(data.move).toBe('D4');
    expect(data.backend).toBe('backup');
  });

  it('全部源失败返回 502，不伪造着法', async () => {
    const env = baseEnv();
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch(() => new Response('bad gateway', { status: 500 })),
      now: () => NOW,
      state: createState(NOW),
    });
    expect(res.status).toBe(502);
    const data = (await res.json()) as { code: string; message: string };
    expect(data.code).toBe('UPSTREAM');
    expect(data.message).toContain('read19');
  });

  it('上游超时返回 504 COLD_START', async () => {
    const env = baseEnv({ UPSTREAM_TIMEOUT_MS: '30', REGULAR_TIMEOUT_MS: '30' });
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          }),
      ),
      now: () => NOW,
      state: createState(NOW),
    });
    expect(res.status).toBe(504);
    const data = (await res.json()) as { code: string };
    expect(data.code).toBe('COLD_START');
  });

  it('月度额度耗尽返回 429 EXHAUSTED 且不调用上游', async () => {
    const env = baseEnv({ MONTHLY_UNIT_BUDGET: '100' });
    const state = createState(NOW);
    state.usedUnits = 100;
    let called = false;
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch(() => {
        called = true;
        return kataGoReply();
      }),
      now: () => NOW,
      state,
    });
    expect(res.status).toBe(429);
    const data = (await res.json()) as { code: string };
    expect(data.code).toBe('EXHAUSTED');
    expect(called).toBe(false);
  });

  it('预算使用超过 80% 时自动降低 maxVisits 至 300', async () => {
    const env = baseEnv({ MONTHLY_UNIT_BUDGET: '1000' });
    const state = createState(NOW);
    state.usedUnits = 850;
    let sentMaxVisits = 0;
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch((_url, init) => {
        const body = JSON.parse(String(init?.body)) as { query: { maxVisits: number } };
        sentMaxVisits = body.query.maxVisits;
        return kataGoReply('Q16', 300);
      }),
      now: () => NOW,
      state,
    });
    expect(res.status).toBe(200);
    expect(sentMaxVisits).toBe(300);
  });

  it('非法 Origin 返回 403', async () => {
    const env = baseEnv();
    const res = await handleRequest(bestMoveRequest(validBody, 'https://evil.example'), env, {
      fetchImpl: fakeFetch(() => kataGoReply()),
      now: () => NOW,
      state: createState(NOW),
    });
    expect(res.status).toBe(403);
    const data = (await res.json()) as { code: string };
    expect(data.code).toBe('FORBIDDEN_ORIGIN');
  });

  it('请求体非法返回 400', async () => {
    const env = baseEnv();
    const res = await handleRequest(bestMoveRequest({ ...validBody, boardSize: 7 }), env, {
      fetchImpl: fakeFetch(() => kataGoReply()),
      now: () => NOW,
      state: createState(NOW),
    });
    expect(res.status).toBe(400);
  });

  it('GET /v1/status 返回后端状态与额度', async () => {
    const env = baseEnv();
    const res = await handleRequest(
      new Request('https://proxy.example/v1/status', { headers: { Origin: 'https://xinganghuang1001.github.io' } }),
      env,
      { fetchImpl: fakeFetch(() => kataGoReply()), now: () => NOW, state: createState(NOW) },
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      backends: { id: string; state: string; remainingUnits: number }[];
      monthBudget: number;
    };
    expect(data.backends.map((b) => b.id)).toEqual(['read19', 'backup']);
    expect(data.backends[0].state).toBe('ready');
    expect(data.backends[1].state).toBe('unavailable');
    expect(data.backends[0].remainingUnits).toBe(100000);
    expect(data.monthBudget).toBe(100000);
  });

  it('OPTIONS 预检返回 204 与 CORS 头', async () => {
    const env = baseEnv();
    const res = await handleRequest(
      new Request('https://proxy.example/v1/bestmove', {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:5173' },
      }),
      env,
      { now: () => NOW, state: createState(NOW) },
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST');
  });

  it('并发闸：超过 3 个在途请求返回 429 并带 Retry-After', async () => {
    const env = baseEnv({ CONCURRENCY_WAIT_MS: '5' });
    const state = createState(NOW);
    state.inflight = [NOW, NOW, NOW];
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch(() => kataGoReply()),
      now: () => NOW,
      state,
    });
    expect(res.status).toBe(429);
    const data = (await res.json()) as { code: string };
    expect(data.code).toBe('CONCURRENCY_LIMIT');
    expect(res.headers.get('Retry-After')).toBe('2');
  });

  it('陈旧的并发占位会被自动清理，不阻塞新请求', async () => {
    const env = baseEnv({ UPSTREAM_TIMEOUT_MS: '5000' });
    const state = createState(NOW);
    // 3 个很久以前的占位（超过 UPSTREAM_TIMEOUT_MS + 15s 清理窗口）
    state.inflight = [NOW - 60_000, NOW - 60_000, NOW - 60_000];
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch(() => kataGoReply('Q16', 100)),
      now: () => NOW,
      state,
    });
    expect(res.status).toBe(200);
    expect(state.inflight).toHaveLength(0); // 请求结束后占位已释放
  });

  it('并发满时短暂等待后若有名额释放则继续处理', async () => {
    const env = baseEnv({ CONCURRENCY_WAIT_MS: '30' });
    const state = createState(NOW);
    state.inflight = [NOW, NOW, NOW];
    // 15ms 后模拟一个在途请求完成释放
    setTimeout(() => {
      state.inflight.pop();
    }, 15);
    const res = await handleRequest(bestMoveRequest(validBody), env, {
      fetchImpl: fakeFetch(() => kataGoReply('Q16', 100)),
      now: () => NOW,
      state,
    });
    expect(res.status).toBe(200);
  });

  it('cancel 接口为无状态确认', async () => {
    const env = baseEnv();
    const res = await handleRequest(
      new Request('https://proxy.example/v1/cancel', { method: 'POST', body: '{}' }),
      env,
      { now: () => NOW, state: createState(NOW) },
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean };
    expect(data.ok).toBe(true);
  });
});
