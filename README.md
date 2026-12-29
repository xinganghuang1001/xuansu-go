# 玄素弈 · XuanSu Go

> 被抖音围棋小游戏打败后，怒而开发的人机围棋对弈系统：黑白随时互换、双方自由控盘、AI 纯远程免费。

**在线体验**：<https://xinganghuang1001.github.io/xuansu-go/>

---

## 缘起

事情是这样的：某天在抖音刷到一个围棋小游戏，心想「我上我也行」，结果被里面的 AI 按在地上摩擦。

不服。

于是有了玄素弈——一个「打不过就换边」的围棋对弈系统：

- 被 AI 打爆？**一键换边**，让 AI 替我下对面；
- 想亲手报仇？随时把 AI 踢下线，**接管棋盘**；
- 想看 AI 互殴？双方都交给 AI，**自对弈**；
- 想安静手谈？双方都交给玩家，**自由控盘**。

人类可以输，但不能输得不明不白。棋盘得是我的，AI 也得听我的——这才是重点。

## 功能

- **随时切换执黑/执白**：局面、手数、贴目、提子、劫历史、计时全部保留；贴目始终归白方。
- **9 / 13 / 19 路棋盘**：星位、坐标标注、SGF、GTP 坐标与 KataGo 请求参数全部按棋盘尺寸自适应。
- **手机端适配**：响应式单列布局、触控落子（`touch-action: manipulation`）、底部固定快捷栏（悔棋 / 虚手 / 切换阵营 / 设置）、横屏双列布局、44px 触控目标。
- **随时接管/释放任一方控制权**：黑、白各自独立设置为「玩家 / AI」，支持人机、机人、双人自由控盘、AI 自对弈四种组合。
- **AI 在途任务版本控制**：任何状态变更 `epoch` 递增，旧任务作废；迟到结果、非法着法一律丢弃，零脏写。
- **完整规则**：提子、禁入点、禁止自杀、简单劫（中国规则）与位置超级劫（OGS / Tromp-Taylor）、双虚手终局、死子标记、数子/数目计分、认输、悔棋、续弈。
- **SGF 导入导出**：含贴目、规则、控制权扩展属性 `XU_CTRL` / `XU_SRC`。
- **AI 远程代理**（Cloudflare 免费）：保管 Read19 等 Token、CORS 白名单、限流、并发闸、结果缓存、额度计量、主源失败自动切备援、预算保护（用满 80% 自动降 `maxVisits`）。
- **L1→L4 降级**：Read19 主源 → 备援公共测试 API → 降预算 → 双人自由控盘（始终可用，对局不中断；绝不回退本地推理、绝不自动付费）。
- **如实披露**：界面展示当前服务来源、模型版本（未知标「由服务方维护」）、剩余免费额度与 `maxVisits`。

## 架构

```
浏览器（GitHub Pages 静态瘦客户端）
  │  规则引擎 GoCore + 对局状态机 GameSession + Canvas 棋盘 + 控制器调度器
  │  HTTPS REST（仅调用本项目代理，不接触任何第三方 Token）
  ▼
Cloudflare Pages Functions / Workers（免费，pages-proxy/ 与 workers/ai-proxy/ 同一份代理逻辑）
  │  鉴权 / CORS / 限流 / 缓存 / 额度计量 / 源切换
  ├─► Read19 云端 KataGo（主源，KataGo Analysis JSON）
  └─► 公共测试型 KataGo API（备援，可选）
```

- 对局状态保存在浏览器 localStorage（纯静态站点无对局后端），刷新可恢复。
- 代理层为无状态转发：取消语义由客户端 `epoch` 作废保证，过期结果一律丢弃。
- 全链路 0 元：Pages、Actions、Pages Functions/Workers、Read19 免费 Beta 额度内运行。

## 部署指南（全链路 0 元）

整体只有两块：**前端**放 GitHub Pages（静态），**AI 代理**放 Cloudflare（免费，保管密钥并把请求转发给 Read19 云端 KataGo）。两者都由 GitHub Actions 自动部署，你只需要在 GitHub 填 3 个 Secrets。

### 0. 前置条件

| 需要什么 | 用途 | 费用 |
| --- | --- | --- |
| GitHub 账号 | 代码托管 + Pages 前端 + Actions 部署 | 0 元（公开仓库） |
| Cloudflare 账号 | 免费云函数代理（Pages Functions / Workers） | 0 元 |
| Read19 账号 | 免费远程 KataGo 分析密钥 | 0 元（Beta 额度） |

### 1. 前端：GitHub Pages

1. Fork 本仓库（或把代码推到你自己的公开仓库；GitHub Free 只有 Public 仓库能开 Pages）。
2. 仓库 **Settings → Pages → Build and deployment → Source** 选 **GitHub Actions**。
3. 推送到 `main` 会自动跑 `.github/workflows/pages.yml`（测试 → 构建 → 发布）。
4. 站点地址：`https://<你的用户名>.github.io/<仓库名>/`。

> 仓库名不是 `xuansu-go` 时，把 `vite.config.ts` 里的 `base: '/xuansu-go/'` 改成 `'/<仓库名>/'`，否则子路径下静态资源会 404。

### 2. 申请 Read19 密钥

1. 打开 <https://read19.com/developers>（或 <https://go.malu.moe/>），注册（无需绑卡）。
2. **去邮箱点验证链接**——不验证的话分析接口会返回 `403 EMAIL_NOT_VERIFIED`。
3. 创建一个分析 Token（`kg_live_` 开头）。免费额度：每月 100,000 分析单位、单局面 ≤ 1,000、并发 3。

### 3. 准备 Cloudflare 的 Token 和 Account ID

1. 注册 <https://dash.cloudflare.com/sign-up>（免费），先进一次 **Workers & Pages** 页面（会自动创建 `workers.dev` 子域）。
2. 打开 <https://dash.cloudflare.com/profile/api-tokens> → **Create Token** → 模板 **Edit Cloudflare Workers** → 创建并复制 Token（只显示一次）。
3. **Account ID**：控制台地址栏 `dash.cloudflare.com/<32位ID>/...` 里的那串，或 Workers & Pages 页面右侧。

### 4. 在 GitHub 配置 Secrets

仓库 **Settings → Secrets and variables → Actions → New repository secret**，加 3 个：

| Secret | 值 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | 第 3 步的 Cloudflare API Token |
| `CLOUDFLARE_ACCOUNT_ID` | 第 3 步的 Account ID |
| `READ19_TOKEN` | 第 2 步的 `kg_live_...` 密钥 |

> **红线**：这些值只放 GitHub Secrets，不要写进任何文件、不要提交到仓库、不要贴进前端代码。公开仓库 + 公开 Pages 产物里出现密钥等于公开。

### 5. 部署 AI 代理

仓库有两个代理部署工作流，任选其一或都部署（同一份代理代码，任选一种域名入口）：

| 工作流 | 产物 | 地址 | 说明 |
| --- | --- | --- | --- |
| **Deploy AI Proxy (Pages Functions)**（推荐，默认） | Cloudflare Pages Functions | `https://xuansu-go-ai-proxy.pages.dev` | `*.pages.dev` 一般网络可达；本项目前端默认指向它 |
| Deploy AI Proxy Worker | Cloudflare Worker | `https://xuansu-go-ai-proxy.<子域>.workers.dev` | `*.workers.dev` 在部分网络被阻断，可作备用 |

- 触发方式：**Actions → 选工作流 → Run workflow**，或推送 `pages-proxy/**` / `workers/ai-proxy/**` 的改动自动触发。
- 缺少 Secrets 时工作流会自动跳过，不报错；部署日志里会打印最终访问地址。
- Pages Functions 首次部署会自动创建 Pages 项目并写入 `READ19_TOKEN` Secret；Worker 部署会自动写入同名 Secret。

### 6. 让前端指向你的代理

- 默认配置在 `src/web/settings.ts` 的 `defaultProxyBase()`：生产环境指向 `https://xuansu-go-ai-proxy.pages.dev`。用默认项目名部署就无需改动；如果项目名不同，改成你的地址后重新推送 `main`。
- 也可以不改代码：打开网页 → **设置 → AI 代理地址** 填你的代理地址并保存（存在浏览器本地）。
- 代理的 CORS 白名单在 `pages-proxy/wrangler.toml` 与 `workers/ai-proxy/wrangler.toml` 的 `ALLOWED_ORIGINS`，把你自己的 Pages 域名（`https://<用户名>.github.io`）加进去。

### 7. 验证上线

```bash
# 1) 代理状态：read19 应为 ready
curl https://xuansu-go-ai-proxy.pages.dev/v1/status

# 2) 请求一手 AI 着法（9 路示例）
curl -X POST https://xuansu-go-ai-proxy.pages.dev/v1/bestmove \
  -H "Origin: https://<你的用户名>.github.io" -H "Content-Type: application/json" \
  -d '{"gameId":"t","epoch":1,"revision":1,"boardSize":9,"rules":"chinese","komi":7.5,"moves":[{"color":"B","move":"E5"}],"maxVisits":30}'
```

3. 打开网页 → 点「我执黑 vs AI」→ 落子 → AI 应手，部署完成。

### 本机部署（可选，替代 GitHub Actions）

```bash
npm install
npx wrangler login
npx wrangler secret put READ19_TOKEN --config workers/ai-proxy/wrangler.toml   # 粘贴 Read19 密钥
npm run worker:deploy                                                           # 部署 Worker
# 或部署 Pages Functions：
cd pages-proxy && npx wrangler pages deploy public --project-name=xuansu-go-ai-proxy --branch=main
```

### 本地开发与联调

要求 Node 22+。

```bash
npm install
npm run dev          # 前端 http://localhost:5173（/api 代理到 127.0.0.1:8787）
npm test             # 68 个单元测试
npm run typecheck    # 前端 + Worker 类型检查
npm run build        # 构建静态产物到 dist/（基础路径 /xuansu-go/）
```

本地联调 AI 代理：

```bash
# 终端 1：启动 Worker 本地服务（默认 http://127.0.0.1:8787）
# 需先准备 workers/ai-proxy/.dev.vars（已 gitignore，仅本地使用）
#   READ19_TOKEN=kg_live_你的密钥
npm run worker:dev

# 终端 2：启动前端
npm run dev
```

## 目录结构

```
src/core/            规则引擎、计分、SGF、状态机、AI 调度器（纯 TS，无依赖，可单测）
  board.ts           棋盘、气与提子、禁入点/自杀
  rules.ts           规则预设（与 KataGo rules 参数对应）
  scoring.ts         数子 / 数目、死子
  sgf.ts             SGF 导出导入（XU_CTRL / XU_SRC 扩展属性）
  session.ts         GameSession 单一事实源（revision / epoch / control / seat / undo）
  ai.ts              AiClient + AiScheduler（取消、丢弃迟到结果、延迟重试、L4 兜底）
src/web/             前端（Vite + 原生 TS + Canvas，手机端适配）
pages-proxy/         Cloudflare Pages Functions 代理（默认入口，*.pages.dev）
workers/ai-proxy/    Cloudflare Workers 代理（备用入口，*.workers.dev）
tests/               vitest 测试（规则、状态机、调度器、代理层）
public/about.html    「关于与许可」页面
.github/workflows/   CI、Pages 部署、Worker 部署、Pages Functions 部署
```

## 测试与验收

- 68 个单元测试：规则引擎（提子/禁入点/自杀/简单劫/超级劫/数子/数目/死子）、状态机（阵营切换不变项、控制权迁移、悔棋、终局、SGF 往返）、调度器（在途取消、迟到结果丢弃、失败重试与降级）、代理层（校验、归一化、CORS、缓存、额度、并发闸、源切换）。
- 代理层保护：Token 不出代理；CORS 白名单；限流 60 次/分/IP；并发闸 3；缓存 5 分钟；月度额度 100,000 分析单位；80% 自动降 `maxVisits` 至 300；额度耗尽返回 429 不付费；主源失败自动切备援；全部失败返回 502/504 不伪造着法。
- 客户端零权重下载、零本地引擎进程、零 WASM/WebGPU 推理（构建产物约 42 KB JS）。

## 已知边界

- Read19 REST 已实测确认：`POST https://go.malu.moe/v1/analyze`，Bearer 鉴权，请求体为 `{"query": {标准 KataGo Analysis 请求}}`，响应为 `{ results: [{ moveInfos, rootInfo, turnNumber }], usage }`；胜率/目差固定黑方视角（`reportAnalysisWinratesAs` 参数被忽略，不影响统一黑方视角约定）。`/v1/usage` 端点响应不稳定，代理以本地计量为准。
- `*.workers.dev` 在部分网络被阻断，因此默认入口用 `*.pages.dev`（偶发连接重置由前端 3 次尝试重试覆盖）；有自有域名时可绑自定义域名最稳。
- 智子 `ikatago` 协议未适配（Workers 不支持该 TCP 协议）。
- 让子棋字段保留但未提供 UI；死子标记为手动点选。
- 对局状态在浏览器本地维护（无服务端对局库），多设备不同步。

## 许可

- 本项目：MIT（见 `LICENSE`）。
- KataGo 代码 MIT；官方网络权重遵循 KataGo Neural Network License（本项目不分发权重与引擎）。
- 第三方免费远程服务按其各自条款使用，详见 `NOTICE.md` 与站内「关于与许可」页。
