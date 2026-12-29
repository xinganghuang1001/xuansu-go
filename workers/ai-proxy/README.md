# xuansu-go-ai-proxy

玄素弈的免费云端 AI 代理层（Cloudflare Workers Free）。职责：保管第三方 Token、CORS 白名单、限流、并发闸、结果缓存、额度计量、免费远程源切换。**不含任何本地推理，不自动付费。**

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/v1/bestmove` | 请求 AI 着法。请求体：`{gameId, epoch, revision, boardSize, rules, komi, moves:[{color,move}], maxVisits, backendId?}`；响应：`{move, winrate, scoreLead, visits, backend, backendName, modelVersion, cached?}`（胜率/目差为黑方视角） |
| GET | `/v1/status` | 各后端状态（ready / cold-start / degraded / exhausted / unavailable）、模型版本、剩余额度 |
| GET | `/v1/usage` | 本地用量 + 透传 Read19 用量（若已配置 Token） |
| POST | `/v1/cancel` | 无状态确认；取消语义由客户端 `epoch` 作废保证 |
| OPTIONS | `*` | CORS 预检 |

错误码：`BAD_REQUEST`(400)、`FORBIDDEN_ORIGIN`(403)、`RATE_LIMITED` / `CONCURRENCY_LIMIT` / `EXHAUSTED`(429)、`NO_BACKEND`(503)、`UPSTREAM`(502)、`COLD_START`(504)。

## 部署

> 为什么不能放 GitHub Pages：Pages 只托管静态文件，无法运行代理、无法保管密钥；代理运行在 Cloudflare Workers Free（免费），但可以由 GitHub Actions 自动部署。

### 方式 A：GitHub Actions 自动部署（推荐）

仓库 **Settings → Secrets and variables → Actions** 添加：

| Secret | 获取方式 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | <https://dash.cloudflare.com/profile/api-tokens> → Create Token → 模板 **Edit Cloudflare Workers** |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 控制台 Workers & Pages 页面（或地址栏 `dash.cloudflare.com/<account-id>/...`） |
| `READ19_TOKEN` | Read19 分析密钥 `kg_live_...`（<https://read19.com/developers>，需先完成邮箱验证） |

推送 `workers/ai-proxy/**` 改动，或 **Actions → Deploy AI Proxy Worker → Run workflow** 手动触发。工作流 `.github/workflows/deploy-worker.yml` 在缺少 Secrets 时自动跳过、不报错；部署日志会打印 Worker 地址。

### 方式 B：本机 wrangler

```bash
# 1. 登录 Cloudflare（免费账号即可）
npx wrangler login

# 2. 设置 Read19 分析密钥（从 https://read19.com/developers 或 https://go.malu.moe/ 注册获取，kg_live_ 开头）
npx wrangler secret put READ19_TOKEN --config workers/ai-proxy/wrangler.toml

# 3. 部署（在仓库根目录执行）
npm run worker:deploy
```

部署成功后会输出 `https://xuansu-go-ai-proxy.<你的 workers.dev 子域>.workers.dev`，把它填入网页 **设置 → AI 代理地址**。

> 首次使用 workers.dev 子域时，wrangler 会提示在 Cloudflare 控制台确认注册子域；按提示操作即可，免费。
>
> Read19 账号需先完成**邮箱验证**，否则 `/v1/analyze` 返回 `403 EMAIL_NOT_VERIFIED`（代理会透传该提示到前端）。

## 配置（wrangler.toml `[vars]`）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ALLOWED_ORIGINS` | `https://xinganghuang1001.github.io,http://localhost:5173,http://127.0.0.1:5173` | CORS 白名单，逗号分隔 |
| `READ19_ANALYZE_URL` | `https://go.malu.moe/v1/analyze` | Read19 REST 分析端点 |
| `READ19_USAGE_URL` | `https://go.malu.moe/v1/usage` | Read19 用量端点 |
| `READ19_MODEL_VERSION` | 空（显示「由服务方维护」） | 如服务方公开了模型版本可填此值 |
| `MONTHLY_UNIT_BUDGET` | `100000` | 月度免费分析单位预算 |
| `MAX_VISITS_LIMIT` | `1000` | 单局面搜索预算上限（免费档 ≤ 1000） |
| `UPSTREAM_TIMEOUT_MS` | `140000` | 冷启动/首次请求上游超时 |
| `REGULAR_TIMEOUT_MS` | `30000` | 近期成功过的源，常规超时 |

### 可选 Secret / 变量

| 名称 | 说明 |
| --- | --- |
| `BACKUP_API_URL` | 备援公共测试 KataGo API 的地址（`[vars]`），未配置则跳过备援 |
| `BACKUP_API_KEY` | 备援 API Key（Secret） |
| `BACKUP_MODEL_VERSION` | 备援模型版本显示 |

### 可选 KV（跨 isolate 缓存与额度计量）

免费计划提供 KV 免费额度。不绑定 KV 时代理仍可工作（额度与缓存按 isolate 内存计，重启归零）。绑定方法：

```bash
npx wrangler kv namespace create AI_CACHE --config workers/ai-proxy/wrangler.toml
# 把输出的 id 填入 wrangler.toml 的 [[kv_namespaces]] 并取消注释
```

## 保护机制

- 限流：每 IP 60 次/分钟（内存滑动窗口）。
- 并发闸：全局在途请求 ≤ 3，超出返回 429 `CONCURRENCY_LIMIT`。
- 缓存：相同局面指纹（含规则、贴目、手序、预算）5 分钟内复用，节省分析单位。
- 预算保护：月度用量 ≥ 80% 时自动把 `maxVisits` 降到 ≤ 300；≥ 100% 返回 429 `EXHAUSTED`，不自动付费。
- 源切换：主源异常/超时/429 时按顺序尝试备援源；全部失败返回 502/504，不伪造着法。
- 冷启动：首次请求上游超时放宽至 140 s（前端总超时 150 s）；若超时返回 504 `COLD_START`，前端自动重试一次。
- 密钥：只从 `env.READ19_TOKEN` 读取，不写日志、不进响应体、不进前端。

## 本地开发

```bash
# workers/ai-proxy/.dev.vars（已 gitignore）
# READ19_TOKEN=kg_live_xxx
npm run worker:dev     # http://127.0.0.1:8787，前端 dev 的 /api 已代理到这里
```

## 适配说明

- Read19 REST 已实测确认：请求体为 `{"query": {标准 KataGo Analysis 请求}}`（`index.ts` → `makeBackends()`），响应为 `{ results: [{ moveInfos, rootInfo, turnNumber }], usage }`；`lib.ts` → `normalizeKataGoResponse` 自动解包 `results[0]`、`data` 或直接 `moveInfos`，取 `order` 最小候选。Read19 固定返回黑方视角（`reportAnalysisWinratesAs` 被忽略），与前端「统一黑方视角」约定一致。Read19 账号需先完成邮箱验证，否则返回 `403 EMAIL_NOT_VERIFIED`（代理会透传该提示）。`/v1/usage` 端点响应不稳定（可能超时），代理以本地计量为准。
- 智子围棋共享算力（`ikatago` 协议）不是 HTTP JSON，Workers 无法直接适配，故未内置；如需接入可增加一个自定义 BackendDef。
