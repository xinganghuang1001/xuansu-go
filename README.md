# 玄素弈 · XuanSu Go

> 黑白互换、自由控盘的人机围棋对弈。GitHub Pages 瘦客户端 + 免费云函数代理 + 免费远程 KataGo，全链路 0 元。

在线版：`https://xinganghuang1001.github.io/xuansu-go/`

**优先级**：`免费 = 不本地部署 > 稳定 > 最强`。玩家设备不安装引擎、不下载权重、不做浏览器端 WASM/WebGPU 推理；AI 引擎与推理全部位于第三方免费远程云端。

---

## 功能

- **随时切换执黑/执白**：局面、手数、贴目、提子、劫历史、计时全部保留；贴目始终归白方。
- **9 / 13 / 19 路棋盘**：星位、坐标标注、SGF、GTP 坐标与 KataGo 请求参数全部按棋盘尺寸自适应。
- **手机端适配**：响应式单列布局、触控落子（`touch-action: manipulation`）、底部固定快捷栏（悔棋 / 虚手 / 切换阵营 / 设置）、横屏双列布局、44px 触控目标。
- **随时接管/释放任一方控制权**：黑、白各自独立设置为「玩家 / AI」，支持人机、机人、双人自由控盘、AI 自对弈四种组合。
- **AI 在途任务版本控制**：任何状态变更 `epoch` 递增，旧任务作废；迟到结果、非法着法一律丢弃，零脏写。
- **完整规则**：提子、禁入点、禁止自杀、简单劫（中国规则）与位置超级劫（OGS / Tromp-Taylor）、双虚手终局、死子标记、数子/数目计分、认输、悔棋、续弈。
- **SGF 导入导出**：含贴目、规则、控制权扩展属性 `XU_CTRL` / `XU_SRC`。
- **AI 远程代理**（Cloudflare Workers Free）：保管 Read19 等 Token、CORS 白名单、限流、并发闸、结果缓存、额度计量、主源失败自动切备援、预算保护（用满 80% 自动降 `maxVisits`）。
- **L1→L4 降级**：Read19 主源 → 备援公共测试 API → 降预算 → 双人自由控盘（始终可用，对局不中断；绝不回退本地推理、绝不自动付费）。
- **如实披露**：界面展示当前服务来源、模型版本（未知标「由服务方维护」）、剩余免费额度与 `maxVisits`。

## 架构

```
浏览器（GitHub Pages 静态瘦客户端）
  │  规则引擎 GoCore + 对局状态机 GameSession + Canvas 棋盘 + 控制器调度器
  │  HTTPS REST（仅调用本项目代理，不接触任何第三方 Token）
  ▼
Cloudflare Workers Free（workers/ai-proxy）
  │  鉴权 / CORS / 限流 / 缓存 / 额度计量 / 源切换
  ├─► Read19 云端 KataGo（主源，标准 KataGo Analysis JSON）
  └─► 公共测试型 KataGo API（备援，可选）
```

- 对局状态保存在浏览器 localStorage（纯静态站点无对局后端），刷新可恢复。
- 代理层为无状态转发：取消语义由客户端 `epoch` 作废保证，过期结果一律丢弃。

## 目录结构

```
src/core/            规则引擎、计分、SGF、状态机、AI 调度器（纯 TS，无依赖，可单测）
  board.ts           棋盘、气与提子、禁入点/自杀
  rules.ts           规则预设（与 KataGo rules 参数对应）
  scoring.ts         数子 / 数目、死子
  sgf.ts             SGF 导出导入（XU_CTRL / XU_SRC 扩展属性）
  session.ts         GameSession 单一事实源（revision / epoch / control / seat / undo）
  ai.ts              AiClient + AiScheduler（取消、丢弃迟到结果、重试、L4 兜底）
src/web/             前端（Vite + 原生 TS + Canvas）
workers/ai-proxy/    Cloudflare Workers 代理层（wrangler 配置与部署说明见其 README）
tests/               vitest 测试（规则、状态机、调度器、代理层）
public/about.html    「关于与许可」页面
```

## 本地开发

要求 Node 22+。

```bash
npm install
npm run dev          # 前端 http://localhost:5173（/api 代理到 127.0.0.1:8787）
npm test             # 62 个单元测试
npm run typecheck    # 前端 + Worker 类型检查
npm run build        # 构建静态产物到 dist/（基础路径 /xuansu-go/）
```

本地联调 AI 代理：

```bash
# 终端 1：启动 Worker（默认 http://127.0.0.1:8787）
# 需先准备 workers/ai-proxy/.dev.vars（见下）
npm run worker:dev

# 终端 2：启动前端
npm run dev
```

`workers/ai-proxy/.dev.vars`（已 gitignore，仅本地使用）：

```
READ19_TOKEN=kg_live_你的密钥
```

## 部署（全部免费）

### 1. GitHub Pages（前端）

仓库已包含 `.github/workflows/pages.yml`：推送到 `main` 自动测试、构建并发布。

首次需在仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**（或运行下方命令设置）：

```bash
curl -X POST -H "Authorization: Bearer <token>" -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/xinganghuang1001/xuansu-go/pages \
  -d '{"build_type":"workflow"}'
```

站点地址：`https://xinganghuang1001.github.io/xuansu-go/`（构建基础路径固定为 `/xuansu-go/`）。

### 2. Cloudflare Workers（AI 代理）

详见 [`workers/ai-proxy/README.md`](workers/ai-proxy/README.md)。**GitHub Pages 只能托管静态文件，不能运行代理**；代理必须跑在免费云函数（Cloudflare Workers Free），但可以由 GitHub Actions 自动部署：

**方式 A（推荐）：GitHub Actions 自动部署**

在 GitHub 仓库 **Settings → Secrets and variables → Actions** 添加 3 个 Repository secrets：

| Secret | 获取方式 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | <https://dash.cloudflare.com/profile/api-tokens> → Create Token → 模板 **Edit Cloudflare Workers** |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 控制台 Workers & Pages 页面（或地址栏 `dash.cloudflare.com/<account-id>/...`） |
| `READ19_TOKEN` | Read19 分析密钥 `kg_live_...`（<https://read19.com/developers> 注册创建，**需先完成邮箱验证**） |

配置完成后推送任意 `workers/ai-proxy/**` 改动，或在 **Actions → Deploy AI Proxy Worker → Run workflow** 手动触发；缺少 Secrets 时该工作流自动跳过、不报错。部署输出里可看到 Worker 地址 `https://xuansu-go-ai-proxy.<子域>.workers.dev`。

**方式 B：本机部署**

```bash
npx wrangler login
npx wrangler secret put READ19_TOKEN --config workers/ai-proxy/wrangler.toml   # 粘贴 Read19 密钥
npm run worker:deploy                                                           # 部署代理
```

部署后把 Worker 地址填入网页 **设置 → AI 代理地址** 即可启用 AI。

> Read19 账号需先完成**邮箱验证**，否则分析接口返回 `403 EMAIL_NOT_VERIFIED`（代理会原样透传该提示）。

### 3. 获取第三方免费凭据（本项目不包含任何密钥）

| 凭据 | 获取方式 | 配置位置 |
| --- | --- | --- |
| Read19 分析密钥 `kg_live_...` | 访问 <https://read19.com/developers> 或 <https://go.malu.moe/> 注册（无需绑卡，**需完成邮箱验证**），创建分析 Token | GitHub Secrets `READ19_TOKEN` 或 `wrangler secret put READ19_TOKEN` |
| Cloudflare 账号 | 注册 <https://dash.cloudflare.com/sign-up>（免费计划），创建 API Token（模板 Edit Cloudflare Workers）或 `npx wrangler login` | GitHub Secrets 或本机 wrangler 登录态 |
| 备援公共测试 API（可选） | 按服务方说明申请 Key | `wrangler secret put BACKUP_API_KEY` + `[vars] BACKUP_API_URL` |

> **密钥红线**：`READ19_TOKEN`、Cloudflare Token 等任何密钥都不得写入仓库文件、前端代码或 Pages 产物（仓库是公开的）。只允许放在 GitHub Secrets（由 Actions 注入 Worker）或 Cloudflare Worker 的 Secret 环境变量。

> 智子围棋共享算力使用 `ikatago` 协议，与 HTTP JSON 不同，当前代理未内置适配，需自行扩展。

### 4. 仓库 Pages 设置

- 仓库为 Public（GitHub Free 仅 Public 仓库可用 Pages）。
- 推送 `main` 后等待 **Actions → Deploy to GitHub Pages** 完成。
- 首次打开网页后展开 **设置 → AI 代理地址** 填入 Worker 地址并保存；未配置时仍可双人自由控盘。

## 验收对照（文档 11.6 摘要）

- 子路径 `/xuansu-go/` 下静态资源全部可加载；`about.html` 可达。
- 阵营切换、四种控制权组合、思考中接管/切换/悔棋、悔棋全部有单测覆盖，不变项断言零违规。
- 代理层：Token 不出 Worker；CORS 白名单；限流 60 次/分/IP；并发闸 3；缓存 5 分钟；月度额度 100,000 分析单位；80% 自动降 `maxVisits` 至 300；额度耗尽返回 429 不付费；主源失败自动切备援；全部失败返回 502/504 不伪造着法。
- 客户端零权重下载、零本地引擎进程、零 WASM/WebGPU 推理（构建产物仅 ~41 KB JS）。

## 已知边界

- Read19 REST 已实测确认：`POST https://go.malu.moe/v1/analyze`，Bearer 鉴权，请求体为 `{"query": {标准 KataGo Analysis 请求}}`，响应为 `{ results: [{ moveInfos, rootInfo, turnNumber }], usage }`；胜率/目差固定黑方视角（`reportAnalysisWinratesAs` 参数被忽略，不影响统一黑方视角约定）。Read19 账号需完成邮箱验证，否则返回 `403 EMAIL_NOT_VERIFIED`（代理会透传提示）。`/v1/usage` 端点响应不稳定，代理以本地计量为准。
- 智子 `ikatago` 协议未适配（Workers 不支持该 TCP 协议）。
- 让子棋字段保留但未提供 UI；死子标记为手动点选。
- 对局状态在浏览器本地维护（无服务端对局库），多设备不同步。

## 许可

- 本项目：MIT（见 `LICENSE`）。
- KataGo 代码 MIT；官方网络权重遵循 KataGo Neural Network License（本项目不分发权重与引擎）。
- 第三方免费远程服务按其各自条款使用，详见 `NOTICE.md` 与站内「关于与许可」页。
