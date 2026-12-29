import { afterEach, describe, expect, it } from 'vitest';
import { AiError, AiScheduler, type BestMoveRequest, type BestMoveResponse } from '../src/core/ai';
import { GameSession } from '../src/core/session';
import type { Color } from '../src/core/types';

class FakeClient {
  calls: BestMoveRequest[] = [];
  pending: {
    resolve: (r: BestMoveResponse) => void;
    reject: (e: unknown) => void;
    aborted: boolean;
  }[] = [];

  requestBestMove(req: BestMoveRequest, signal?: AbortSignal): Promise<BestMoveResponse> {
    this.calls.push(req);
    return new Promise<BestMoveResponse>((resolve, reject) => {
      const entry = { resolve, reject, aborted: false };
      this.pending.push(entry);
      signal?.addEventListener('abort', () => {
        entry.aborted = true;
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
  }

  last() {
    return this.pending[this.pending.length - 1];
  }
}

const okResponse = (move: string): BestMoveResponse => ({
  move,
  winrate: 0.6,
  scoreLead: 2.5,
  visits: 500,
  backend: 'read19',
  backendName: 'Read19',
  modelVersion: 'test',
});

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function setup(options: { retries?: number } = {}) {
  const session = GameSession.create({ boardSize: 9 });
  const client = new FakeClient();
  const fallbacks: { side: Color; message: string }[] = [];
  const scheduler = new AiScheduler(session, client, {
    timeoutMs: 60_000,
    retries: options.retries ?? 1,
    retryDelayMs: 0,
    rateLimitDelayMs: 5,
    onFallback: (side, message) => fallbacks.push({ side, message }),
  });
  cleanups.push(() => scheduler.dispose());
  return { session, client, scheduler, fallbacks };
}

async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

describe('AiScheduler 控制器调度器', () => {
  it('轮到 AI 方时自动发起请求并在结果返回后落子', async () => {
    const { session, client, scheduler } = setup();
    session.setControl('W', 'AI');
    session.play('B', 4, 4); // 轮到白（AI）
    scheduler.tick();

    expect(client.calls).toHaveLength(1);
    expect(client.calls[0].moves).toEqual([{ color: 'B', move: 'E5' }]);
    expect(client.calls[0].boardSize).toBe(9);
    expect(session.state.activeAiTaskId).not.toBeNull();
    expect(session.state.thinkingSince).not.toBeNull();

    client.last().resolve(okResponse('D4'));
    await flush();

    expect(session.state.moveHistory).toHaveLength(2);
    expect(session.state.moveHistory[1]).toMatchObject({
      color: 'W',
      coord: { x: 3, y: 5 },
      source: 'AI',
    });
    expect(session.state.toMove).toBe('B');
    expect(session.state.activeAiTaskId).toBeNull();
    expect(session.state.lastAiError).toBeNull();
  });

  it('AI 返回 pass 时执行虚手', async () => {
    const { session, client, scheduler } = setup();
    session.setControl('W', 'AI');
    session.play('B', 4, 4);
    scheduler.tick();
    client.last().resolve(okResponse('pass'));
    await flush();
    expect(session.state.moveHistory[1].coord).toBeNull();
    expect(session.state.toMove).toBe('B');
  });

  it('思考中接管：迟到结果被丢弃并记录审计', async () => {
    const { session, client, scheduler } = setup();
    session.setControl('W', 'AI');
    session.play('B', 4, 4);
    scheduler.tick();
    const first = client.last();
    expect(first).toBeDefined();

    // 玩家接管白方；结果在取消生效前已到达（迟到）
    session.setControl('W', 'HUMAN');
    first.resolve(okResponse('D4'));
    await flush();

    expect(session.state.moveHistory).toHaveLength(1);
    expect(session.state.events.some((e) => e.type === 'AI_DROPPED')).toBe(true);

    // 再 tick 也不会为已接管的一方发起任务
    scheduler.tick();
    expect(client.calls).toHaveLength(1);
  });

  it('思考中接管：tick 取消在途请求', () => {
    const { session, client, scheduler } = setup();
    session.setControl('W', 'AI');
    session.play('B', 4, 4);
    scheduler.tick();
    const first = client.last();

    session.setControl('W', 'HUMAN');
    scheduler.tick();
    expect(first.aborted).toBe(true);
    expect(session.state.activeAiTaskId).toBeNull();
  });

  it('思考中切换阵营：旧任务作废，不产生迟到落子', async () => {
    const { session, client, scheduler } = setup();
    session.setControl('W', 'AI');
    session.play('B', 4, 4);
    scheduler.tick();
    const first = client.last();

    session.switchSeat('seat+control'); // 玩家改执白，黑方归 AI
    scheduler.tick();
    expect(first.aborted).toBe(true);

    first.resolve(okResponse('D4'));
    await flush();
    // 旧任务作废：不产生任何落子
    expect(session.state.moveHistory).toHaveLength(1);
    // 此时轮到白（玩家），不触发 AI
    expect(client.calls).toHaveLength(1);

    // 玩家落子后轮到黑（AI），才发起新任务
    expect(session.play('W', 3, 3).ok).toBe(true);
    scheduler.tick();
    expect(client.calls).toHaveLength(2);
    expect(client.calls[1].moves).toHaveLength(2);
  });

  it('思考中悔棋：旧任务作废', async () => {
    const { session, client, scheduler } = setup();
    session.setControl('W', 'AI');
    session.play('B', 4, 4);
    scheduler.tick();
    const first = client.last();

    session.undo(1); // 回到空盘，轮到黑（玩家）
    scheduler.tick();
    expect(first.aborted).toBe(true);
    first.resolve(okResponse('D4'));
    await flush();
    expect(session.state.moveHistory).toHaveLength(0);
  });

  it('失败重试一次，仍失败则 L4 降级为双人控盘', async () => {
    const { session, client, scheduler, fallbacks } = setup();
    session.setControl('W', 'AI');
    session.play('B', 4, 4);
    scheduler.tick();
    expect(client.calls).toHaveLength(1);

    // 第一次失败 → 自动重试
    client.last().reject(new Error('network down'));
    await flush();
    expect(client.calls).toHaveLength(2);
    expect(session.state.control.W).toBe('AI');

    // 第二次失败 → 降级
    client.last().reject(new Error('still down'));
    await flush();
    expect(session.state.control.W).toBe('HUMAN');
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0].side).toBe('W');
    expect(session.state.lastAiError).toContain('still down');
    expect(session.state.activeAiTaskId).toBeNull();
    // 对局未中断：玩家现在可以替白方落子
    expect(session.play('W', 3, 3).ok).toBe(true);
  });

  it('AI 返回非法着法 → 重试后降级', async () => {
    const { session, client, scheduler, fallbacks } = setup();
    session.setControl('W', 'AI');
    session.play('B', 4, 4);
    scheduler.tick();

    client.last().resolve(okResponse('ZZ99'));
    await flush();
    expect(client.calls).toHaveLength(2);

    client.last().resolve(okResponse('D4'));
    await flush();
    expect(session.state.moveHistory).toHaveLength(2);
    expect(fallbacks).toHaveLength(0);
  });

  it('AI 返回已被占用的点 → 视为非法并降级（连续非法）', async () => {
    const { session, client, scheduler, fallbacks } = setup();
    session.setControl('W', 'AI');
    session.play('B', 4, 4); // E5 已有黑子
    scheduler.tick();

    client.last().resolve(okResponse('E5')); // 非法：占用
    await flush();
    client.last().resolve(okResponse('E5'));
    await flush();

    expect(fallbacks).toHaveLength(1);
    expect(session.state.control.W).toBe('HUMAN');
    expect(session.state.moveHistory).toHaveLength(1);
  });

  it('非 AI 回合不发起请求', () => {
    const { session, client, scheduler } = setup();
    session.play('B', 4, 4); // 双方 HUMAN
    scheduler.tick();
    expect(client.calls).toHaveLength(0);
  });

  it('AI 自对弈：双方自动落子直至终局前', async () => {
    const { session, client, scheduler } = setup({ retries: 0 });
    session.setControl('B', 'AI');
    session.setControl('W', 'AI');
    scheduler.tick();
    expect(client.calls).toHaveLength(1);
    client.last().resolve(okResponse('E5'));
    await flush();
    expect(session.state.moveHistory).toHaveLength(1);
    // 轮到白方 AI，再次 tick 触发
    scheduler.tick();
    expect(client.calls).toHaveLength(2);
    client.last().resolve(okResponse('D4'));
    await flush();
    expect(session.state.moveHistory).toHaveLength(2);
    expect(session.state.toMove).toBe('B');
  });

  it('延迟重试期间对局状态变化（epoch 改变）则放弃重试', async () => {
    const session = GameSession.create({ boardSize: 9 });
    const client = new FakeClient();
    const scheduler = new AiScheduler(session, client, {
      timeoutMs: 60_000,
      retries: 1,
      retryDelayMs: 20,
    });
    cleanups.push(() => scheduler.dispose());

    session.setControl('W', 'AI');
    session.play('B', 4, 4);
    scheduler.tick();
    expect(client.calls).toHaveLength(1);

    client.last().reject(new Error('connection reset'));
    await flush();
    expect(client.calls).toHaveLength(1); // 重试已排期、尚未触发

    session.setControl('W', 'HUMAN'); // 玩家接管 → epoch 变化
    await new Promise((r) => setTimeout(r, 40));
    expect(client.calls).toHaveLength(1); // 放弃重试
    expect(session.state.lastAiError).toContain('connection reset');
  });

  it('限流 / 并发满类错误使用更长退避后重试，不立即重试', async () => {
    const { session, client, scheduler } = setup();
    session.setControl('W', 'AI');
    session.play('B', 4, 4);
    scheduler.tick();
    expect(client.calls).toHaveLength(1);

    client.last().reject(new AiError('RATE_LIMITED', 'AI 代理并发已满，请稍后重试', 429));
    await flush();
    // 退避窗口内不立即重试
    expect(client.calls).toHaveLength(1);

    await new Promise((r) => setTimeout(r, 30));
    expect(client.calls).toHaveLength(2);

    client.last().resolve(okResponse('D4'));
    await flush();
    expect(session.state.moveHistory).toHaveLength(2);
    expect(session.state.lastAiError).toBeNull();
    expect(session.state.control.W).toBe('AI');
  });

  it('双虚手后进入终局确认，不再触发 AI', async () => {
    const { session, client, scheduler } = setup({ retries: 0 });
    session.setControl('W', 'AI');
    session.play('B', 4, 4);
    scheduler.tick();
    client.last().resolve(okResponse('pass')); // 白 pass
    await flush();
    expect(session.state.consecutivePasses).toBe(1);
    session.pass('B'); // 黑 pass → 进入 scoring
    expect(session.state.phase).toBe('scoring');
    scheduler.tick();
    expect(client.calls).toHaveLength(1);
    expect(session.state.thinkingSince).toBeNull();
  });
});
