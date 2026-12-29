# 第三方许可与署名声明（NOTICE）

玄素弈（XuanSu Go）不分发任何围棋引擎二进制或神经网络权重文件。仓库仅包含前端代码、规则引擎、对局状态机与云端代理层配置。

## KataGo

- 项目：KataGo — https://github.com/lightvector/KataGo
- 代码许可：MIT License（Copyright (c) 2017-2024 David J. Wu）
- 官方网络权重：遵循 KataGo Neural Network License — https://katagotraining.org/network_license/
- 说明：本项目的 AI 推理全部由第三方免费远程服务提供；前端与仓库中不包含 KataGo 引擎、权重或推理代码，仅通过标准 KataGo Analysis Engine JSON 协议与远程服务通信。

## 免费远程 AI 服务

| 服务 | 地址 | 说明 |
| --- | --- | --- |
| Read19 云端 KataGo（主源） | https://go.malu.moe/ · https://read19.com/developers | 免费 Beta 额度，需注册创建 `kg_live_` 分析密钥；模型版本由服务方维护；无 SLA |
| 公共测试型 KataGo API（备援，可选） | 由部署者自行配置 `BACKUP_API_URL` | CPU 推理，需申请 Key；无 SLA |
| 智子围棋云算力（备援，可选） | http://www.zhizigo.cn/faq | 免费共享算力约 1 小时/天；`ikatago` 协议与 HTTP JSON 不同，当前 Worker 代理未内置适配，需自行扩展 |

- 以上第三方服务按其各自服务条款与免费额度规则使用；本项目不绕过其限流与额度机制。
- 第三方免费额度与条款可能变更；界面如实展示当前实际服务来源、模型版本（未知则标「由服务方维护」），不承诺 SLA，不将第三方服务宣称为「官方最新最强权重」。

## 运行平台

- GitHub Pages（静态前端托管）
- Cloudflare Workers Free（AI 代理层，免费额度内运行）

## 密钥

任何第三方 Token / API Key 仅存于 Cloudflare Worker 的 Secret 环境变量；本仓库不包含、前端构建产物不包含任何密钥。
