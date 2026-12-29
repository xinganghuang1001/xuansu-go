import { describe, expect, it } from 'vitest';
import { boardHash } from '../src/core/board';
import { GameSession } from '../src/core/session';

function playSequence(session: GameSession, moves: [('B' | 'W'), number, number][]): void {
  for (const [c, x, y] of moves) {
    const r = session.play(c, x, y);
    expect(r.ok, `落子 ${c} (${x},${y}) 失败: ${r.error}`).toBe(true);
  }
}

describe('GameSession 对局状态机', () => {
  it('初始状态：空盘、黑先、双人控盘、贴目 7.5', () => {
    const s = GameSession.create({ boardSize: 9 });
    expect(s.state.toMove).toBe('B');
    expect(s.state.moveNumber).toBe(0);
    expect(s.state.control).toEqual({ B: 'HUMAN', W: 'HUMAN' });
    expect(s.state.komi).toBe(7.5);
    expect(s.state.phase).toBe('playing');
  });

  it('落子推进手数、轮走方与 revision/epoch', () => {
    const s = GameSession.create({ boardSize: 9 });
    const r0 = s.state.revision;
    const e0 = s.state.epoch;
    expect(s.play('B', 4, 4).ok).toBe(true);
    expect(s.state.revision).toBe(r0 + 1);
    expect(s.state.epoch).toBe(e0 + 1);
    expect(s.state.toMove).toBe('W');
    expect(s.state.moveNumber).toBe(1);
    expect(s.state.moveHistory[0].source).toBe('HUMAN');
    // 轮次错误
    expect(s.play('B', 4, 5).error).toBe('NOT_YOUR_TURN');
  });

  it('阵营切换：局面、手数、贴目、提子、劫历史完全不变', () => {
    const s = GameSession.create({ boardSize: 9 });
    playSequence(s, [
      ['B', 4, 4],
      ['W', 4, 5],
      ['B', 5, 5],
      ['W', 3, 4],
    ]);
    const before = {
      stones: s.state.stones.slice(),
      hash: boardHash(s.state.stones),
      moveNumber: s.state.moveNumber,
      moveHistory: s.state.moveHistory.map((m) => ({ ...m })),
      toMove: s.state.toMove,
      komi: s.state.komi,
      rules: s.state.rulesPreset,
      cb: s.state.capturedByBlack,
      cw: s.state.capturedByWhite,
      hashes: s.state.positionHashes.slice(),
      passes: s.state.consecutivePasses,
      phase: s.state.phase,
      status: s.state.status,
      viewpoint: s.state.viewpoint,
    };

    expect(s.switchSeat().ok).toBe(true);
    expect(s.state.playerSeat).toBe('W');
    // 切换阵营不翻转棋盘视角，棋子位置保持不动
    expect(s.state.viewpoint).toBe('B');

    expect(s.state.stones).toEqual(before.stones);
    expect(boardHash(s.state.stones)).toBe(before.hash);
    expect(s.state.moveNumber).toBe(before.moveNumber);
    expect(s.state.moveHistory).toEqual(before.moveHistory);
    expect(s.state.toMove).toBe(before.toMove);
    expect(s.state.komi).toBe(before.komi);
    expect(s.state.rulesPreset).toBe(before.rules);
    expect(s.state.capturedByBlack).toBe(before.cb);
    expect(s.state.capturedByWhite).toBe(before.cw);
    expect(s.state.positionHashes).toEqual(before.hashes);
    expect(s.state.consecutivePasses).toBe(before.passes);
    expect(s.state.phase).toBe(before.phase);
    expect(s.state.status).toBe(before.status);
    expect(s.state.viewpoint).toBe(before.viewpoint);

    // 再切回
    s.switchSeat();
    expect(s.state.playerSeat).toBe('B');
  });

  it('人机模式下切换阵营：玩家控制权迁移到新阵营', () => {
    const s = GameSession.create({ boardSize: 9 });
    s.setControl('B', 'HUMAN');
    s.setControl('W', 'AI');
    expect(s.state.control).toEqual({ B: 'HUMAN', W: 'AI' });

    s.switchSeat('seat+control');
    expect(s.state.playerSeat).toBe('W');
    expect(s.state.control).toEqual({ B: 'AI', W: 'HUMAN' });

    s.switchSeat('seat+control');
    expect(s.state.playerSeat).toBe('B');
    expect(s.state.control).toEqual({ B: 'HUMAN', W: 'AI' });
  });

  it('双人/双 AI 模式切换阵营不改变 control', () => {
    const s = GameSession.create({ boardSize: 9 });
    s.switchSeat();
    expect(s.state.control).toEqual({ B: 'HUMAN', W: 'HUMAN' });

    s.setControl('B', 'AI');
    s.setControl('W', 'AI');
    s.switchSeat();
    expect(s.state.control).toEqual({ B: 'AI', W: 'AI' });
  });

  it('view-only 只换身份，不改控制权与视角', () => {
    const s = GameSession.create({ boardSize: 9 });
    s.setControl('W', 'AI');
    s.switchSeat('view-only');
    expect(s.state.playerSeat).toBe('W');
    expect(s.state.viewpoint).toBe('B');
    expect(s.state.control).toEqual({ B: 'HUMAN', W: 'AI' });
  });

  it('翻转视角只影响显示，不改变对局状态与在途任务世代', () => {
    const s = GameSession.create({ boardSize: 9 });
    s.play('B', 4, 4);
    const rev = s.state.revision;
    const epoch = s.state.epoch;
    const hash = boardHash(s.state.stones);
    s.toggleViewpoint();
    expect(s.state.viewpoint).toBe('W');
    s.toggleViewpoint();
    expect(s.state.viewpoint).toBe('B');
    s.setViewpoint('W');
    expect(s.state.viewpoint).toBe('W');
    expect(s.state.revision).toBe(rev);
    expect(s.state.epoch).toBe(epoch);
    expect(boardHash(s.state.stones)).toBe(hash);
    expect(s.state.playerSeat).toBe('B');
  });

  it('控制权切换记录审计事件并作废在途任务（epoch 递增）', () => {
    const s = GameSession.create({ boardSize: 9 });
    s.play('B', 4, 4);
    const e = s.state.epoch;
    s.setControl('W', 'AI');
    expect(s.state.epoch).toBe(e + 1);
    expect(s.state.control.W).toBe('AI');
    expect(s.state.controlEvents.at(-1)).toMatchObject({
      side: 'W',
      from: 'HUMAN',
      to: 'AI',
      reason: 'RELEASE',
    });
    // 重复设置同一控制者不产生变更
    const rev = s.state.revision;
    s.setControl('W', 'AI');
    expect(s.state.revision).toBe(rev);
  });

  it('悔棋：撤销后棋盘、手数与轮走方回到历史状态', () => {
    const s = GameSession.create({ boardSize: 9 });
    playSequence(s, [
      ['B', 4, 4],
      ['W', 4, 5],
      ['B', 5, 5],
    ]);
    const hashAfter1 = s.state.positionHashes[1];
    const r = s.undo(2);
    expect(r.ok).toBe(true);
    expect(s.state.moveNumber).toBe(1);
    expect(s.state.toMove).toBe('W');
    expect(boardHash(s.state.stones)).toBe(hashAfter1);
    expect(s.state.stones[5 * 9 + 5]).toBeNull();
    expect(s.state.phase).toBe('playing');
  });

  it('悔棋可撤销终局回到对局中', () => {
    const s = GameSession.create({ boardSize: 9 });
    s.play('B', 4, 4);
    s.pass('W');
    s.pass('B');
    expect(s.state.phase).toBe('scoring');
    s.undo(1);
    expect(s.state.phase).toBe('playing');
    expect(s.state.status).toBe('active');
    expect(s.state.toMove).toBe('B');
  });

  it('简单劫：不能立即回提还原局面', () => {
    const s = GameSession.create({ boardSize: 9 });
    // (8,8) 为无关黑子，用于凑手数；(1,1) 白子与周围构成标准劫形
    playSequence(s, [
      ['B', 8, 8],
      ['W', 2, 0],
      ['B', 1, 0],
      ['W', 3, 1],
      ['B', 0, 1],
      ['W', 2, 2],
      ['B', 1, 2],
      ['W', 1, 1],
      ['B', 2, 1], // 提白 (1,1)
    ]);
    expect(s.state.stones[1 * 9 + 1]).toBeNull();
    // 白立即回提 (1,1) → 简单劫禁着
    const r = s.play('W', 1, 1);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('KO');
    // 别处落子后可以回提
    expect(s.play('W', 7, 7).ok).toBe(true);
    expect(s.play('B', 6, 6).ok).toBe(true);
    expect(s.play('W', 1, 1).ok).toBe(true);
  });

  it('位置超级劫（chinese-ogs）：全局同形禁着', () => {
    const s = GameSession.create({ boardSize: 9, rulesPreset: 'chinese-ogs' });
    playSequence(s, [
      ['B', 8, 8],
      ['W', 2, 0],
      ['B', 1, 0],
      ['W', 3, 1],
      ['B', 0, 1],
      ['W', 2, 2],
      ['B', 1, 2],
      ['W', 1, 1],
      ['B', 2, 1],
    ]);
    const r = s.play('W', 1, 1);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('SUPERKO');
  });

  it('双虚手进入终局确认，确认后冻结，可续弈', () => {
    const s = GameSession.create({ boardSize: 9 });
    s.play('B', 4, 4);
    s.pass('W');
    expect(s.state.phase).toBe('playing');
    s.pass('B');
    expect(s.state.phase).toBe('scoring');
    expect(s.state.score).not.toBeNull();
    expect(s.state.result).toBeTruthy();
    // scoring 阶段不可落子
    expect(s.play('B', 5, 5).error).toBe('NOT_PLAYING');
    // 确认终局
    expect(s.confirmScore().ok).toBe(true);
    expect(s.state.phase).toBe('ended');
    expect(s.state.status).toBe('ended');
    expect(s.play('B', 5, 5).error).toBe('GAME_OVER');
    // 续弈：双虚手后轮走方回到白方
    expect(s.resume().ok).toBe(true);
    expect(s.state.phase).toBe('playing');
    expect(s.state.status).toBe('active');
    expect(s.state.toMove).toBe('W');
    expect(s.play('W', 5, 5).ok).toBe(true);
  });

  it('终局确认阶段可标记死子并重算', () => {
    const s = GameSession.create({ boardSize: 9 });
    s.play('B', 0, 1);
    s.play('W', 0, 0); // 白角子，气 (0,0) 邻 (0,1)B,(1,0)空 → 仍有气
    s.pass('B');
    s.pass('W');
    expect(s.state.phase).toBe('scoring');
    const before = s.state.score?.white ?? 0;
    expect(s.toggleDeadStone(0, 0).ok).toBe(true);
    expect(s.state.deadStones).toHaveLength(1);
    expect(s.state.score?.white).toBe(before - 1);
    // 空点不可标记
    expect(s.toggleDeadStone(5, 5).error).toBe('EMPTY_POINT');
  });

  it('认输立即终局', () => {
    const s = GameSession.create({ boardSize: 9 });
    s.play('B', 4, 4);
    expect(s.resign('B').ok).toBe(true);
    expect(s.state.status).toBe('ended');
    expect(s.state.result).toBe('W+Resign');
  });

  it('SGF 导出导入往返一致', () => {
    const s = GameSession.create({ boardSize: 9, komi: 6.5 });
    playSequence(s, [
      ['B', 4, 4],
      ['W', 4, 5],
      ['B', 5, 5],
    ]);
    s.setControl('W', 'AI');
    const sgf = s.toSgf();
    expect(sgf).toContain('SZ[9]');
    expect(sgf).toContain('KM[6.5]');
    expect(sgf).toContain('XU_CTRL[B=HUMAN;W=AI]');
    expect(sgf).toContain('B[ee]');
    expect(sgf).toContain('W[ef]');

    const s2 = GameSession.create({ boardSize: 9 });
    expect(s2.loadSgf(sgf).ok).toBe(true);
    expect(s2.state.boardSize).toBe(9);
    expect(s2.state.komi).toBe(6.5);
    expect(s2.state.moveHistory.length).toBe(3);
    expect(boardHash(s2.state.stones)).toBe(boardHash(s.state.stones));
    expect(s2.state.toMove).toBe(s.state.toMove);
    expect(s2.state.control).toEqual({ B: 'HUMAN', W: 'AI' });
  });

  it('序列化与反序列化保持状态一致', () => {
    const s = GameSession.create({ boardSize: 9 });
    playSequence(s, [
      ['B', 4, 4],
      ['W', 4, 5],
    ]);
    s.switchSeat();
    const restored = GameSession.deserialize(s.serialize());
    expect(restored).not.toBeNull();
    expect(restored!.state.gameId).toBe(s.state.gameId);
    expect(restored!.state.playerSeat).toBe('W');
    expect(boardHash(restored!.state.stones)).toBe(boardHash(s.state.stones));
    expect(restored!.state.moveHistory.length).toBe(2);
    expect(GameSession.deserialize('not-json')).toBeNull();
  });

  it('重开新局：epoch 保持单调，避免旧任务落新盘', () => {
    const s = GameSession.create({ boardSize: 9 });
    s.play('B', 4, 4);
    const oldEpoch = s.state.epoch;
    const oldGameId = s.state.gameId;
    s.reset({ boardSize: 13 });
    expect(s.state.gameId).not.toBe(oldGameId);
    expect(s.state.epoch).toBe(oldEpoch + 1);
    expect(s.state.boardSize).toBe(13);
    expect(s.state.moveNumber).toBe(0);
    expect(s.state.stones.every((x) => x === null)).toBe(true);
  });

  it('设置控制权为 AI 后清空 AI 运行时元数据', () => {
    const s = GameSession.create({ boardSize: 9 });
    s.play('B', 4, 4);
    s.setControl('W', 'AI');
    s.setAiRuntime({ activeAiTaskId: 'task-1', aiTaskEpoch: s.state.epoch, thinkingSince: 123 });
    expect(s.state.activeAiTaskId).toBe('task-1');
    s.setControl('W', 'HUMAN');
    expect(s.state.activeAiTaskId).toBeNull();
    expect(s.state.thinkingSince).toBeNull();
  });

  it('9 路与 13 路棋盘：落子、坐标、SGF 与导入往返正确', () => {
    for (const size of [9, 13] as const) {
      const s = GameSession.create({ boardSize: size, komi: 5.5 });
      expect(s.state.stones.length).toBe(size * size);
      // 两个角星落子（9 路 2,2 / 13 路 3,3）
      const star = size === 9 ? 2 : 3;
      expect(s.play('B', star, star).ok).toBe(true);
      expect(s.play('W', size - 1 - star, size - 1 - star).ok).toBe(true);
      expect(s.state.moveNumber).toBe(2);
      expect(s.state.toMove).toBe('B');

      const sgf = s.toSgf();
      expect(sgf).toContain(`SZ[${size}]`);
      expect(sgf).toContain('KM[5.5]');

      const s2 = GameSession.create({ boardSize: 19 });
      expect(s2.loadSgf(sgf).ok).toBe(true);
      expect(s2.state.boardSize).toBe(size);
      expect(s2.state.moveHistory.length).toBe(2);
      expect(boardHash(s2.state.stones)).toBe(boardHash(s.state.stones));

      // 越界落子被拒绝（13 路第 14 列）
      expect(s.play('B', size, 0).error).toBe('OUT_OF_BOUNDS');
    }
  });

  it('9 路终局计分按棋盘尺寸计算', () => {
    const s = GameSession.create({ boardSize: 9, komi: 0 });
    s.play('B', 0, 1);
    s.play('W', 0, 0);
    s.pass('B');
    s.pass('W');
    expect(s.state.phase).toBe('scoring');
    expect(s.state.score).not.toBeNull();
    // 空盘剩余区域同时邻接黑白 → 中立；黑 1 子，白 1 子
    expect(s.state.score!.black).toBe(1);
    expect(s.state.score!.white).toBe(1);
    expect(s.state.score!.result).toBe('0');
  });
});
