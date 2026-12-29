import './styles.css';
import { AiClient, AiScheduler, type BackendStatusInfo, type StatusResponse } from '../core/ai';
import { toGtp } from '../core/coords';
import { RULE_SPECS, RULES_PRESETS } from '../core/rules';
import { GameSession } from '../core/session';
import type { Color, Controller, GameState, MoveRecord, RulesPreset } from '../core/types';
import { BoardView } from './boardView';
import { loadSettings, saveSettings, type AppSettings } from './settings';

const GAME_KEY = 'xuansu-go:game:v1';

let settings: AppSettings = loadSettings();
let session: GameSession = restoreSession();
let aiClient: AiClient = new AiClient(settings.proxyBase);
let scheduler: AiScheduler = createScheduler();
let backendStatus: StatusResponse | null = null;
let statusError: string | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function restoreSession(): GameSession {
  try {
    const raw = localStorage.getItem(GAME_KEY);
    if (raw) {
      const s = GameSession.deserialize(raw);
      if (s) {
        // 刷新后不可能有在途 AI 任务
        s.setAiRuntime({ activeAiTaskId: null, aiTaskEpoch: null, thinkingSince: null });
        return s;
      }
    }
  } catch {
    /* ignore */
  }
  return GameSession.create();
}

function createScheduler(): AiScheduler {
  return new AiScheduler(session, aiClient, {
    timeoutMs: 150_000,
    // 最多 3 次尝试（首次 + 2 次延迟重试），抗间歇性网络重置
    retries: 2,
    retryDelayMs: 500,
    rateLimitDelayMs: 1500,
    onFallback: (side, message) => {
      persist();
      render();
      showToast(
        `AI（${sideName(side)}方）暂不可用：${message}。已转为双人自由控盘，可随时重新释放给 AI。`,
        'error',
      );
    },
    onThinkingChange: () => {
      persist();
      render();
    },
  });
}

// ---------- DOM 骨架 ----------

const app = document.getElementById('app');
if (!app) throw new Error('#app 不存在');
app.innerHTML = `
  <header class="topbar">
    <div class="brand">
      <div class="logo">弈</div>
      <div>
        <h1>玄素弈 <span>XuanSu Go</span></h1>
        <p>黑白互换 · 自由控盘 · 免费远程 KataGo</p>
      </div>
    </div>
    <div class="top-status" id="top-status"></div>
  </header>
  <main class="layout">
    <section class="board-panel">
      <div class="board-host" id="board-host"></div>
      <div class="board-caption" id="board-caption"></div>
    </section>
    <aside class="sidebar">
      <div id="sidebar-main"></div>
      <div id="settings-panel"></div>
    </aside>
  </main>
  <nav class="mobile-bar" id="mobile-bar" aria-label="快捷操作"></nav>
  <footer class="footer">
    <span>玄素弈 v0.1 · 瘦客户端：不下载模型、不启动本地引擎、不做浏览器端推理；AI 全部来自免费远程 KataGo。 <a href="./about.html" target="_blank" rel="noopener">关于与许可</a></span>
    <span>KataGo 代码 MIT 许可 · 官方网络权重遵循 KataGo Neural Network License · 第三方云服务无 SLA，界面如实标注服务来源与模型版本。</span>
  </footer>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>
`;

const sidebarMain = document.getElementById('sidebar-main') as HTMLElement;
const settingsPanelHost = document.getElementById('settings-panel') as HTMLElement;
const mobileBar = document.getElementById('mobile-bar') as HTMLElement;
const boardHost = document.getElementById('board-host') as HTMLElement;
const boardView = new BoardView(boardHost, { onPoint: onBoardPoint });
settingsPanelHost.appendChild(buildSettingsPanel());

// ---------- 事件 ----------

sidebarMain.addEventListener('click', onActionClick);
mobileBar.addEventListener('click', onActionClick);

function onActionClick(ev: MouseEvent): void {
  const target = (ev.target as HTMLElement).closest('[data-action]') as HTMLElement | null;
  if (target) handleAction(target);
}

function handleAction(target: HTMLElement): void {
  const action = target.dataset.action;
  const s = session.state;

  switch (action) {
    case 'control': {
      session.setControl(target.dataset.side as Color, target.dataset.controller as Controller);
      commit();
      break;
    }
    case 'preset': {
      applyPreset(target.dataset.mode ?? '');
      break;
    }
    case 'switch-seat': {
      session.switchSeat();
      commit();
      showToast(
        `已切换为执${sideName(session.state.playerSeat)}；局面、手数、贴目、提子与劫历史全部保留`,
        'success',
      );
      break;
    }
    case 'toggle-view': {
      session.toggleViewpoint();
      commit();
      showToast(`视角已切换：${sideName(session.state.viewpoint)}方在下`, 'info');
      break;
    }
    case 'undo': {
      const r = session.undo(1);
      if (!r.ok) showToast('没有可悔的棋', 'info');
      else commit();
      break;
    }
    case 'pass': {
      if (s.control[s.toMove] === 'AI') {
        showToast('轮到 AI 行棋，可先接管再虚手', 'info');
        break;
      }
      if (s.status !== 'active' || s.phase !== 'playing') {
        showToast('当前不在对局阶段', 'info');
        break;
      }
      session.pass(s.toMove, 'HUMAN');
      commit();
      break;
    }
    case 'resign': {
      if (s.status !== 'active' || s.phase !== 'playing') {
        showToast('对局已结束', 'info');
        break;
      }
      session.resign(s.playerSeat);
      commit();
      showToast(`玩家（执${sideName(s.playerSeat)}）认输`, 'info');
      break;
    }
    case 'new-game': {
      session.reset();
      commit();
      fillSettingsForm();
      showToast('已开始新局', 'success');
      break;
    }
    case 'export-sgf': {
      downloadSgf();
      break;
    }
    case 'confirm-score': {
      session.confirmScore();
      commit();
      break;
    }
    case 'resume': {
      session.resume();
      commit();
      break;
    }
    case 'refresh-status': {
      void refreshStatus();
      break;
    }
    case 'retry-ai': {
      scheduler.retryNow();
      render();
      break;
    }
    case 'open-settings': {
      const details = document.querySelector('details.settings') as HTMLDetailsElement | null;
      if (details) {
        details.open = true;
        details.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      break;
    }
    default:
      break;
  }
}

sidebarMain.addEventListener('change', (ev) => {
  const target = ev.target as HTMLInputElement | null;
  if (!target || target.dataset.action !== 'import-sgf') return;
  const file = target.files && target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const r = session.loadSgf(String(reader.result ?? ''));
    if (!r.ok) {
      showToast('SGF 解析失败：文件内容不是有效棋谱', 'error');
      return;
    }
    commit();
    fillSettingsForm();
    showToast(`已导入棋谱（${session.state.moveHistory.length} 手）`, 'success');
  };
  reader.readAsText(file);
  target.value = '';
});

// ---------- 棋盘交互 ----------

function onBoardPoint(x: number, y: number): void {
  const s = session.state;

  if (s.phase === 'scoring') {
    const r = session.toggleDeadStone(x, y);
    if (!r.ok) {
      showToast(r.error === 'EMPTY_POINT' ? '空点不能标记为死子' : '无法标记死子', 'info');
      return;
    }
    commit();
    return;
  }

  if (s.status !== 'active' || s.phase !== 'playing') {
    showToast('对局已结束，可点击「续弈」继续', 'info');
    return;
  }
  if (s.control[s.toMove] === 'AI') {
    showToast(`轮到 ${sideName(s.toMove)}方 AI 思考，可随时接管后落子`, 'info');
    return;
  }

  const r = session.play(s.toMove, x, y, 'HUMAN');
  if (!r.ok) {
    showToast(errorText(r.error ?? ''), 'error');
    return;
  }
  commit();
}

function errorText(code: string): string {
  switch (code) {
    case 'OCCUPIED':
      return '该点已有棋子';
    case 'SUICIDE':
      return '禁着点：不能自杀落子';
    case 'KO':
      return '劫争禁着：不能立即回提还原局面';
    case 'SUPERKO':
      return '全局同形禁着（超级劫）';
    case 'NOT_YOUR_TURN':
      return '还没轮到这一方落子';
    case 'OUT_OF_BOUNDS':
      return '落点超出棋盘';
    default:
      return `无法落子：${code}`;
  }
}

function applyPreset(mode: string): void {
  const s = session.state;
  if (mode === 'human-black') {
    session.setControl('W', 'AI');
    session.setControl('B', 'HUMAN');
    if (s.playerSeat !== 'B') session.switchSeat('view-only');
    session.setViewpoint('B');
  } else if (mode === 'human-white') {
    session.setControl('B', 'AI');
    session.setControl('W', 'HUMAN');
    if (s.playerSeat !== 'W') session.switchSeat('view-only');
    session.setViewpoint('W');
  } else if (mode === 'double') {
    session.setControl('B', 'HUMAN');
    session.setControl('W', 'HUMAN');
  } else if (mode === 'selfplay') {
    session.setControl('B', 'AI');
    session.setControl('W', 'AI');
  }
  commit();
}

// ---------- 设置面板（只构建一次，避免重绘丢失输入） ----------

function buildSettingsPanel(): HTMLElement {
  const details = document.createElement('details');
  details.className = 'card settings';
  const rulesOptions = RULES_PRESETS.map(
    (p) => `<option value="${p}">${esc(RULE_SPECS[p].label)}</option>`,
  ).join('');
  details.innerHTML = `
    <summary>设置 · AI 代理 · 新局</summary>
    <form id="settings-form" class="form" autocomplete="off">
      <label>AI 代理地址（Cloudflare Worker）
        <input name="proxyBase" type="url" placeholder="https://xuansu-go-ai-proxy.xxx.workers.dev" />
      </label>
      <label>AI 后端
        <select name="backendId">
          <option value="">自动（主源优先，失败切备援）</option>
          <option value="read19">仅 Read19 主源</option>
          <option value="backup">仅公共测试备援</option>
        </select>
      </label>
      <div class="form-grid">
        <label>棋盘大小
          <select name="boardSize">
            <option value="19">19 路</option>
            <option value="13">13 路</option>
            <option value="9">9 路</option>
          </select>
        </label>
        <label>贴目
          <input name="komi" type="number" step="0.5" min="-20" max="50" />
        </label>
        <label>每手搜索预算 maxVisits
          <input name="maxVisits" type="number" step="50" min="50" max="1000" />
        </label>
        <label>切换阵营范围
          <select name="switchScope">
            <option value="seat+control">身份 + 控制权迁移（默认）</option>
            <option value="view-only">只换身份与视角</option>
          </select>
        </label>
      </div>
      <label>规则
        <select name="rulesPreset">${rulesOptions}</select>
      </label>
      <div class="row">
        <button class="btn" type="button" data-settings-action="save">保存设置</button>
        <button class="btn primary" type="button" data-settings-action="new-game">保存并开新局</button>
      </div>
      <div class="muted small">棋盘/规则/贴目修改后需「保存并开新局」生效；代理地址、预算与切换范围保存后立即生效。</div>
    </form>
  `;
  details.addEventListener('click', (ev) => {
    const t = (ev.target as HTMLElement).closest('[data-settings-action]') as HTMLElement | null;
    if (!t) return;
    applySettingsFromForm(t.dataset.settingsAction === 'new-game');
  });
  return details;
}

function fillSettingsForm(): void {
  const form = document.getElementById('settings-form') as HTMLFormElement | null;
  if (!form) return;
  const s = session.state;
  const set = (name: string, value: string) => {
    const el = form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | null;
    if (el) el.value = value;
  };
  set('proxyBase', settings.proxyBase);
  set('backendId', settings.backendId);
  set('boardSize', String(s.boardSize));
  set('rulesPreset', s.rulesPreset);
  set('komi', String(s.komi));
  set('maxVisits', String(s.maxVisits));
  set('switchScope', s.switchScope);
}

function applySettingsFromForm(newGame: boolean): void {
  const form = document.getElementById('settings-form') as HTMLFormElement | null;
  if (!form) return;
  const data = new FormData(form);
  const nextProxy = String(data.get('proxyBase') ?? '')
    .trim()
    .replace(/\/+$/, '');
  const nextBackend = String(data.get('backendId') ?? '');
  const boardSize = Number(data.get('boardSize'));
  const rulesPreset = String(data.get('rulesPreset') ?? 'chinese') as RulesPreset;
  const komi = Number(data.get('komi'));
  const maxVisits = Math.min(1000, Math.max(50, Math.round(Number(data.get('maxVisits')) || 500)));
  const switchScope = String(data.get('switchScope')) === 'view-only' ? 'view-only' : 'seat+control';

  const proxyChanged = nextProxy !== settings.proxyBase || nextBackend !== settings.backendId;
  settings = { proxyBase: nextProxy, backendId: nextBackend };
  saveSettings(settings);
  if (proxyChanged) rebuildClient();

  if (newGame) {
    session.reset({
      boardSize: boardSize === 9 || boardSize === 13 ? boardSize : 19,
      rulesPreset: rulesPreset in RULE_SPECS ? rulesPreset : 'chinese',
      komi: Number.isFinite(komi) ? komi : 7.5,
      maxVisits,
      switchScope,
    });
    backendStatus = null;
    showToast('已按新设置开始新局', 'success');
  } else {
    session.state.maxVisits = maxVisits;
    session.state.switchScope = switchScope;
    const cfgChanged =
      session.state.boardSize !== boardSize ||
      session.state.rulesPreset !== rulesPreset ||
      session.state.komi !== komi;
    showToast(
      cfgChanged ? '已保存；棋盘/规则/贴目需点「保存并开新局」生效' : '设置已保存',
      'info',
    );
  }
  commit();
  if (proxyChanged && aiClient.configured) void refreshStatus();
}

function rebuildClient(): void {
  scheduler.dispose();
  aiClient = new AiClient(settings.proxyBase);
  scheduler = createScheduler();
  backendStatus = null;
  statusError = null;
}

// ---------- AI 状态 ----------

async function refreshStatus(): Promise<void> {
  if (!aiClient.configured) {
    backendStatus = null;
    statusError = '未配置 AI 代理地址';
    render();
    return;
  }
  statusError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      backendStatus = await aiClient.getStatus();
      statusError = null;
      render();
      return;
    } catch (err) {
      statusError = err instanceof Error ? err.message : String(err);
      backendStatus = null;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 600));
    }
  }
  render();
}

// ---------- 渲染 ----------

function persist(): void {
  try {
    localStorage.setItem(GAME_KEY, session.serialize());
  } catch {
    /* ignore */
  }
}

function commit(): void {
  persist();
  render();
  scheduler.tick();
  render();
}

function render(): void {
  const s = session.state;
  boardView.render(s);
  renderTopStatus(s);
  renderCaption(s);
  renderMobileBar(s);
  sidebarMain.innerHTML = renderSidebarHtml(s);
}

/** 移动端底部快捷栏（≤960px 显示）：悔棋 / 虚手 / 切换阵营 / 设置 */
function renderMobileBar(s: GameState): void {
  const isPlaying = s.status === 'active' && s.phase === 'playing';
  const humanTurn = isPlaying && s.control[s.toMove] === 'HUMAN';
  const nextSeat = s.playerSeat === 'B' ? 'W' : 'B';
  mobileBar.innerHTML = `
    <button class="btn" data-action="undo">悔棋</button>
    <button class="btn" data-action="pass" ${humanTurn ? '' : 'disabled'}>虚手</button>
    <button class="btn primary" data-action="switch-seat">⇄ 执${sideName(nextSeat)}</button>
    <button class="btn ghost" data-action="open-settings">设置</button>
  `;
}

function renderTopStatus(s: GameState): void {
  const el = document.getElementById('top-status');
  if (!el) return;
  const configured = aiClient.configured;
  const phaseChip =
    s.status === 'ended'
      ? '<span class="chip chip-dim">已终局</span>'
      : s.phase === 'scoring'
        ? '<span class="chip chip-warn">终局确认中</span>'
        : `<span class="chip chip-live">第 ${s.moveNumber} 手</span>`;
  el.innerHTML = `
    ${phaseChip}
    <span class="chip">${esc(modeLabel(s))}</span>
    <span class="chip ${configured ? 'chip-ok' : 'chip-warn'}">${configured ? 'AI 代理已配置' : 'AI 代理未配置'}</span>
  `;
}

function renderCaption(s: GameState): void {
  const el = document.getElementById('board-caption');
  if (!el) return;
  const turn = `${sideName(s.toMove)}方 · ${s.control[s.toMove] === 'AI' ? 'AI' : '玩家'}`;
  let extra = '';
  if (s.phase === 'scoring') extra = ' · 双虚手终局确认：点击棋子标记死子，然后确认终局或续弈';
  else if (s.phase === 'ended') extra = ` · 对局结束：${s.result ?? ''}`;
  el.textContent = `轮到 ${turn} · 贴目 ${s.komi} · 玩家执${sideName(s.playerSeat)}${extra}`;
}

function renderSidebarHtml(s: GameState): string {
  const isPlaying = s.status === 'active' && s.phase === 'playing';
  const humanTurn = isPlaying && s.control[s.toMove] === 'HUMAN';
  const rule = RULE_SPECS[s.rulesPreset];
  const lastMove =
    s.moveHistory.length > 0
      ? moveText(s.moveHistory[s.moveHistory.length - 1], s.boardSize)
      : '—';
  const scoreText = s.score
    ? `${s.score.result}（黑 ${s.score.black} · 白 ${s.score.white} · ${s.score.method === 'area' ? '数子' : '数目'}）`
    : '';

  const scoringBlock =
    s.phase === 'scoring'
      ? `<div class="banner warn">双虚手，进入终局确认：点击棋子标记死子。当前：${esc(scoreText)}</div>
         <div class="row">
           <button class="btn primary" data-action="confirm-score">确认终局</button>
           <button class="btn ghost" data-action="resume">续弈</button>
         </div>`
      : '';

  const endedBlock =
    s.phase === 'ended'
      ? `<div class="banner">对局结束：<b>${esc(s.result ?? '')}</b>${scoreText ? ` · ${esc(scoreText)}` : ''}</div>
         <div class="row">
           <button class="btn" data-action="resume">续弈</button>
           <button class="btn ghost" data-action="new-game">新局</button>
         </div>`
      : '';

  return `
    <div class="card">
      <div class="card-title">对局 <span class="muted small">${esc(rule.label)}</span></div>
      <div class="kv-grid">
        <div><span class="muted">模式</span><b>${esc(modeLabel(s))}</b></div>
        <div><span class="muted">轮走</span><b>${sideName(s.toMove)}方 · ${s.control[s.toMove] === 'AI' ? 'AI' : '玩家'}</b></div>
        <div><span class="muted">手数</span><b>${s.moveNumber}</b></div>
        <div><span class="muted">贴目</span><b>${s.komi}</b></div>
        <div><span class="muted">提子</span><b>黑 ${s.capturedByBlack} · 白 ${s.capturedByWhite}</b></div>
        <div><span class="muted">最后一手</span><b>${esc(lastMove)}</b></div>
      </div>
      ${scoringBlock}
      ${endedBlock}
    </div>

    <div class="card">
      <div class="card-title">阵营与视角</div>
      <div class="row between">
        <div>玩家当前执 <b class="seat-${s.playerSeat}">${sideName(s.playerSeat)}</b>（${sideName(s.viewpoint)}方在下）</div>
        <div class="row" style="margin-top:0">
          <button class="btn" data-action="toggle-view">⟲ 翻转视角</button>
          <button class="btn" data-action="switch-seat">⇄ 切换阵营</button>
        </div>
      </div>
      <div class="muted small">切换阵营只改身份与控制权，棋盘与棋子位置保持不动；贴目始终归白方。需要换视角点「翻转视角」。</div>
    </div>

    <div class="card">
      <div class="card-title">控制权</div>
      <div class="control-row">
        <span class="side-tag">黑</span>
        <div class="seg">
          <button class="${s.control.B === 'HUMAN' ? 'on' : ''}" data-action="control" data-side="B" data-controller="HUMAN">玩家</button>
          <button class="${s.control.B === 'AI' ? 'on' : ''}" data-action="control" data-side="B" data-controller="AI">AI</button>
        </div>
      </div>
      <div class="control-row">
        <span class="side-tag">白</span>
        <div class="seg">
          <button class="${s.control.W === 'HUMAN' ? 'on' : ''}" data-action="control" data-side="W" data-controller="HUMAN">玩家</button>
          <button class="${s.control.W === 'AI' ? 'on' : ''}" data-action="control" data-side="W" data-controller="AI">AI</button>
        </div>
      </div>
      <div class="quick-modes">
        <button class="btn ghost sm" data-action="preset" data-mode="human-black">我执黑 vs AI</button>
        <button class="btn ghost sm" data-action="preset" data-mode="human-white">我执白 vs AI</button>
        <button class="btn ghost sm" data-action="preset" data-mode="double">双人控盘</button>
        <button class="btn ghost sm" data-action="preset" data-mode="selfplay">AI 自对弈</button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">操作</div>
      <div class="btn-grid">
        <button class="btn" data-action="undo">悔棋</button>
        <button class="btn" data-action="pass" ${humanTurn ? '' : 'disabled'}>虚手</button>
        <button class="btn danger" data-action="resign" ${isPlaying ? '' : 'disabled'}>认输</button>
        <button class="btn" data-action="new-game">新局</button>
        <button class="btn ghost" data-action="export-sgf">导出 SGF</button>
        <label class="btn ghost file-btn">导入 SGF<input type="file" accept=".sgf,text/plain" data-action="import-sgf" hidden /></label>
      </div>
    </div>

    <div class="card">
      <div class="card-title">AI 远程引擎 <span class="muted small">纯远程 · 免费额度</span></div>
      ${renderAiPanel(s)}
    </div>
  `;
}

function renderAiPanel(s: GameState): string {
  if (!aiClient.configured) {
    return `<div class="ai-box"><div class="muted">未配置 AI 代理：展开下方「设置」，填写已部署的 Cloudflare Worker 地址后即可启用远程 KataGo。未配置时仍可双人自由控盘。</div></div>`;
  }

  const thinkingHtml =
    s.thinkingSince !== null && s.phase === 'playing' && s.control[s.toMove] === 'AI'
      ? `<div class="thinking"><span class="spinner"></span> AI 思考中（${sideName(s.toMove)}方）… <span id="thinking-timer">${((Date.now() - s.thinkingSince) / 1000).toFixed(1)}s</span></div>`
      : '';

  const errHtml = s.lastAiError
    ? `<div class="error-text">上次 AI 错误：${esc(s.lastAiError)}</div>`
    : '';

  let statusHtml = '<div class="muted">尚未获取后端状态，点击「刷新状态」查看。</div>';
  if (statusError) {
    statusHtml = `<div class="error-text">状态获取失败：${esc(statusError)}</div>`;
  } else if (backendStatus) {
    const rows = backendStatus.backends.map((b) => backendRow(b)).join('');
    const usage =
      backendStatus.usedUnits != null && backendStatus.monthBudget != null
        ? `<div class="muted small">本月已用 ${backendStatus.usedUnits} / ${backendStatus.monthBudget} 分析单位（代理本地计量）</div>`
        : '';
    statusHtml = `${rows}${usage}`;
  }

  return `<div class="ai-box">
    ${thinkingHtml}
    ${errHtml}
    <div class="ai-actions">
      <button class="btn ghost sm" data-action="refresh-status">刷新状态</button>
      <button class="btn ghost sm" data-action="retry-ai">重试 AI</button>
    </div>
    ${statusHtml}
  </div>`;
}

function backendRow(b: BackendStatusInfo): string {
  const stateLabel: Record<string, string> = {
    ready: '就绪',
    'cold-start': '冷启动中',
    degraded: '降级',
    exhausted: '额度耗尽',
    unavailable: '未配置 / 不可用',
  };
  const remain = b.remainingUnits != null ? ` · 剩余约 ${b.remainingUnits} 单位` : '';
  return `<div class="backend-row">
    <span class="dot dot-${b.state}"></span>
    <div>
      <div class="backend-name">${esc(b.name)}<span class="role">${b.role === 'primary' ? '主源' : '备援'}</span></div>
      <div class="muted small">${stateLabel[b.state] ?? b.state} · 模型 ${esc(b.modelVersion)}${remain}</div>
    </div>
  </div>`;
}

// ---------- 工具函数 ----------

function sideName(c: Color): string {
  return c === 'B' ? '黑' : '白';
}

function modeLabel(s: GameState): string {
  const { B, W } = s.control;
  if (B === 'HUMAN' && W === 'HUMAN') return '双人自由控盘';
  if (B === 'AI' && W === 'AI') return 'AI 自对弈';
  if (B === 'HUMAN' && W === 'AI') return '玩家执黑 vs AI';
  return 'AI vs 玩家执白';
}

function moveText(m: MoveRecord, size: number): string {
  const pt = m.coord ? toGtp(size, m.coord) : '虚手';
  return `第 ${m.moveNumber} 手 · ${m.color === 'B' ? '黑' : '白'} ${pt}${m.source === 'AI' ? '（AI）' : ''}`;
}

function esc(v: string): string {
  return v.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function showToast(text: string, kind: 'info' | 'success' | 'error' = 'info'): void {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = text;
  el.className = `toast show toast-${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = 'toast';
  }, 4200);
}

function downloadSgf(): void {
  const sgf = session.toSgf();
  const blob = new Blob([sgf], { type: 'application/x-go-sgf;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `xuansu-go-${session.state.gameId.slice(0, 8)}.sgf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- 启动 ----------

fillSettingsForm();
render();
scheduler.tick();
render();
if (aiClient.configured) void refreshStatus();

setInterval(() => {
  const s = session.state;
  const el = document.getElementById('thinking-timer');
  if (!el || s.thinkingSince === null) return;
  el.textContent = `${((Date.now() - s.thinkingSince) / 1000).toFixed(1)}s`;
}, 200);
