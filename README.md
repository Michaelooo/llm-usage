<div align="center">

<img src="docs/assets/icon.svg" width="64" height="64" alt="llm-usage">

<h1>llm-usage</h1>

<p>终端里的 LLM 额度与本地 Token 用量看板，纯本地运行、凭据零上传</p>

<p>
  <a href="https://michaelooo.github.io/llm-usage/"><img src="https://img.shields.io/badge/%E5%9C%A8%E7%BA%BF%E6%BC%94%E7%A4%BA-michaelooo.github.io-5e8000?style=flat-square&labelColor=0d120f" alt="在线演示"></a>
  <a href="https://www.npmjs.com/package/@michaelooo/llm-usage"><img src="https://img.shields.io/npm/v/@michaelooo/llm-usage?style=flat-square&label=npm&color=1e6e44&labelColor=0d120f" alt="npm version"></a>
  <a href="https://github.com/Michaelooo/llm-usage/actions/workflows/publish.yml"><img src="https://img.shields.io/github/actions/workflow/status/Michaelooo/llm-usage/publish.yml?style=flat-square&label=Publish%20CI&labelColor=0d120f" alt="Publish CI"></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D18-2c362e?style=flat-square&labelColor=0d120f" alt="Node >= 18">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2c362e?style=flat-square&labelColor=0d120f" alt="MIT License"></a>
</p>

<p>
  <a href="#核心能力">核心能力</a> ·
  <a href="#工程亮点">工程亮点</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#配置与命令">配置与命令</a> ·
  <a href="#项目结构与开发">项目结构与开发</a>
</p>

<p>
  <a href="https://michaelooo.github.io/llm-usage/">
    <img src="docs/preview.jpg" width="100%" alt="llm-usage 终端看板与在线交互式介绍页预览">
  </a>
</p>

</div>

> **数据来源说明**：本工具调用各服务商面向自身客户端的用量接口（非官方公开 API），接口可能随时变更或失效；GLM 部分账号需自行提供 `cookie`。请自行确认是否符合各服务商条款，使用风险自负。

## 核心能力

### 模块与入口

| 模块 | 命令 / 路由 | 说明 | 入口 |
| --- | --- | --- | --- |
| 终端概览与实时看板 | `llm-usage` / `--watch` | 工作日进度流光条、并发额度查询、变化量（delta）追踪、60% / 85% 阈值着色；支持 `←/→` 或 `1-4` 切换「今日 / 近 7 天 / 本月 / 今年」与 `↑/↓` 逐日下钻 | [在线模拟](https://michaelooo.github.io/llm-usage/#terminal-lab) |
| 凭据自动发现与验活 | `llm-usage discover` / `--setup` | 只读扫描各家官方 CLI（Claude Code、Codex、Grok、Kimi CLI）、OpenCode 配置与标准环境变量，并发联网验活并输出实时额度预览 | [扫描引擎](src/discover.mjs) |
| 本地资源分析工作台 | `llm-usage web`（`/`） | 离线 Tokscale 工作台：今日 / 7 天 / 30 天 / 自定义范围、客户端 / 项目 / 模型联动筛选、按真实消息时间日/小时精确分桶、会话下钻与 CSV 导出 | [工作台预览](https://michaelooo.github.io/llm-usage/#workbench) |
| 效率分析与 AI 智能诊断 | `llm-usage web`（`/efficiency`） | 成本集中度分位数、缓存复用构成、异常关注会话下钻与可选 AI 智能诊断（默认关闭、仅发匿名聚合指标、内置 3 套可编辑系统提示词预设、结构化报告持久化与会话/模型联动） | [诊断模块](src/web/diagnosis.mjs) |
| 模型目录与连通性探测 | `llm-usage web`（`/models`） | 实时拉取 5 大对话渠道可用模型（按 `(type, base_url)` 自动去重），支持单个、多选与全量分批流式探测（首包即断、跳过生图/视频模型）并与近 7 天本地调用对照 | [模型服务](src/web/models.mjs) |
| 统一 Web 配置面板 | `llm-usage web`（`/config`） | 顶部一键扫描并勾选添加本机凭据、未启用渠道折叠、密钥双向显隐、单渠道实时测速与环境变量覆盖提示，保存前自动备份并触发 `--watch` 热重载 | [Web 服务](src/web/server.mjs) |
| Tokscale 透传与自更新 | `llm-usage token` / `--update` | 默认查看今日 Token 消耗，其余参数原样透传给内置 `@tokscale/cli`；`--update` 原地安全升级主包与 `@tokscale/cli` 并保留本地配置与历史缓存 | [更新模块](src/update.mjs) |

### 内置公网 Provider

| Provider | 实例名 | 额度窗口 | 默认凭据来源 | 详细说明 |
| --- | --- | --- | --- | --- |
| Claude Code（Pro / Max） | `claude` | 5 小时 / 7 天窗口 | macOS Keychain / `~/.claude/.credentials.json` | [配置文档](docs/providers.md) |
| Codex（ChatGPT Plus） | `codex` | 5 小时 / 周限额 | `~/.codex/auth.json` | [配置文档](docs/providers.md) |
| Kimi Coding | `kimi` | 周限额 / 5 小时滑动窗口 | `api_key`（支持 Kimi CLI / OpenCode 自动发现） | [配置文档](docs/providers.md) |
| GLM Coding Pro | `glm` | 5 小时 Token / 月度 MCP 次数 | `api_key` + 可选 `cookie` | [配置文档](docs/providers.md) |
| Grok（SuperGrok） | `grok` | 会员周期额度与重置时间 | `~/.grok/auth.json`（`grok login` 后零配置） | [配置文档](docs/providers.md) |
| Antigravity | `antigravity` | 5 小时 / 周限额（Gemini & 三方分组） | 本机官方 `agy` CLI（零凭据读取、内置 5 分钟缓存） | [配置文档](docs/providers.md) |

所有内置 Provider 均支持同实现多账号实例（通过 `type` + `label` 区分）；除仅支持额度查询的 Antigravity 外，其余 5 个渠道均已接入 Web 模型目录、连通性探测与 AI 诊断。

## 工程亮点

- **低功耗驻留与并发收敛**：`--watch` 启用 DECSET 1004 焦点上报，终端失焦且空闲时冻结 140ms 流光并降频至每秒刷新一次；macOS 上同日后续 Tokscale 轮询通过 `taskpolicy -c background` 调度至能效核并附加 `--offline`；Web 冷预热将 Tokscale 并发锁在 2，跨日期范围共享脱敏元数据索引与精确分桶，配合磁盘 SWR 缓存、gzip 与 ETag 304 实现重启秒开。
- **本地纵深安全与零上传**：配置文件与 `~/.cache/llm-usage/` 磁盘缓存均以 `0600` 权限落盘，缓存内项目路径经 SHA-256 脱敏不存原始绝对路径；Web 服务仅绑定 `127.0.0.1`，强制校验回环 `Host`（防 DNS rebinding）、单次运行随机令牌、`Origin` 同源以及 `Referrer-Policy: no-referrer`；子进程启动前剥离全部 `LLM_USAGE_*` 环境变量，报错消息自动脱敏。
- **零依赖凭据扫描与无损写入**：`src/discover.mjs` 内置纯 JS JSONC / TOML 解析器，严格限定各家官方配置与环境变量，6 路并发 8 秒短超时验活；原生 OAuth 凭据不复制密钥、环境变量密钥不落盘、内置槽位冲突时自动分配独立实例名，Web 扫描的原始 Key 仅留服务端 10 分钟临时缓存不回传浏览器。
- **无重启配置热重载**：`--watch` 监听配置父目录（规避编辑器临时文件 rename 导致句柄失效）并做 50ms 防抖与 30 秒 stat 兜底，目录监听不可用时退回 2 秒轮询；配置改坏时保留旧配置继续运行并推送告警事件，单渠道或 Token 拉取失败不阻塞其余区块渲染。
- **本地钩子与 OIDC 无密钥发布**：仓库内置零依赖 `.githooks/`（`pre-commit` 跑 Biome lint、`pre-push` 跑全量单测）；发版通过 GitHub Actions + npm Trusted Publishing（OIDC）自动校验 tag 与 `package.json` 版本一致、运行 lint 与测试并携带 provenance 发布，无需配置任何长效 npm token。

<details>
<summary>查看本机功耗与内存实测数据（Apple M4 Pro / macOS 26.1，7 个渠道实例，2026-12-15）</summary>

| 观测项 | 优化前 | 优化后 | 变化 |
| --- | ---: | ---: | ---: |
| `watch` 后台空闲主进程平均功率 | 0.767 mW | **0.277 mW** | -63.9% |
| `watch` 后台空闲中断唤醒 | 16.25 次/秒 | **2.13 次/秒** | -86.9% |
| `watch` 后台空闲物理内存 | 69.39 MB | **41.05 MB** | -40.8% |
| 后台 `tokscale --today` 单次能耗 | 10.80–11.55 J | **2.14 J** | 约 -80% |
| `web` 无缓存预热进程树峰值内存 | 2,784.3 MB | **963.4 MB** | -65.4% |
| `web` 冷预热并发 Tokscale 子进程 | 8 | **2** | -75% |

> 功率仅计进程自身 CPU 能耗，不含终端绘制开销；`llm-usage --json` 每次均会扫描本地会话，状态栏轮询建议保留较长间隔（如 900 秒）。

</details>

## 快速开始

运行环境要求：**Node.js >= 18**。

```bash
# 全局安装（推荐）
npm install -g @michaelooo/llm-usage
# 或 pnpm add -g @michaelooo/llm-usage

# 免安装直接运行
npx @michaelooo/llm-usage
```

首次在交互终端运行 `llm-usage` 会自动引导扫描本机官方凭据并生成 `~/.config/llm-usage/config.yaml`（CI、`--json` 或管道等非交互环境不会阻塞提示）。常用入口：

```bash
llm-usage              # 一次性查看工作日进度、各渠道额度与今日 Token 消耗
llm-usage --watch      # 定时刷新看板（←/→ 或 1-4 切周期，↑/↓ 选日，q 退出）
llm-usage discover     # 只读扫描本机官方凭据并并发验活
llm-usage web          # 启动本地资源分析工作台、模型目录与配置面板
```

<details>
<summary>从源码本地克隆安装</summary>

```bash
git clone https://github.com/Michaelooo/llm-usage.git
cd llm-usage
pnpm install
pnpm start

# 安装到 ~/.local/share/llm-usage 并注册 ~/.local/bin/llm-usage
pnpm run install:local
```

重复执行 `install.mjs` 会自动保留运行期缓存（`.usage-history.json`、`.update-check.json`）与 `~/.config/llm-usage/config.yaml`。

</details>

## 配置与命令

### 最小配置示例

默认配置文件位于 `~/.config/llm-usage/config.yaml`（权限自动设为 `600`），可通过 `llm-usage web`、`llm-usage --setup` 或直接编辑维护：

```yaml
providers:
  claude:
    enabled: true
    access_token: ""                 # 留空自动读 Keychain / ~/.claude/.credentials.json
  codex:
    enabled: true
    auth_path: "~/.codex/auth.json"
  kimi:
    enabled: true
    api_key: "你的 Kimi Coding API Key"
watch:
  quota_interval_sec: 60             # 最小 10
  token_interval_sec: 900            # 最小 60
update:
  auto: false
```

各渠道完整字段、代理设置（`HTTPS_PROXY`）与新增自定义 Provider 约定见 [`docs/providers.md`](docs/providers.md)。

<details>
<summary>同 Provider 多账号配置与环境变量覆盖</summary>

**多账号实例**：用自定义键名配合 `type` 复用内置实现，`label` 区分显示名。环境变量仅作用于内置实例，避免多账号串号：

```yaml
providers:
  kimi:
    enabled: true
    api_key: "工作号 Key"
    label: "Kimi 工作号"
  kimi-2:
    type: kimi
    enabled: true
    api_key: "个人号 Key"
    label: "Kimi 个人号"
```

**环境变量覆盖**（优先级：`环境变量 > config.yaml > 默认值`；凭证类变量存在时自动启用对应渠道，显式设 `*_ENABLED=false` 可关闭）：

```bash
export LLM_USAGE_KIMI_API_KEY="..."
export LLM_USAGE_GLM_API_KEY="..."
export LLM_USAGE_GLM_COOKIE="..."
export LLM_USAGE_CODEX_ACCESS_TOKEN="..."
export LLM_USAGE_CODEX_AUTH_PATH="~/.codex/auth.json"
export LLM_USAGE_CLAUDE_ACCESS_TOKEN="..."
export LLM_USAGE_GROK_AUTH_PATH="~/.grok/auth.json"
export LLM_USAGE_ANTIGRAVITY_ENABLED=true
export LLM_USAGE_ANTIGRAVITY_CLI_PATH="agy"
export LLM_USAGE_ANTIGRAVITY_MIN_INTERVAL_SEC=300
export LLM_USAGE_WATCH_QUOTA_INTERVAL_SEC=60
export LLM_USAGE_WATCH_TOKEN_INTERVAL_SEC=900
export LLM_USAGE_NO_UPDATE_CHECK=1
export LLM_USAGE_REGISTRY="https://registry.npmjs.org"
```

</details>

### 命令速查

| 命令 | 作用 |
| --- | --- |
| `llm-usage` | 输出工作日进度、已启用渠道额度与今日 Token 汇总 |
| `llm-usage -p kimi,kimi-2` | 仅查询指定 Provider 或多账号实例 |
| `llm-usage -w --interval 30 --token-interval 900` | 启动常驻实时看板并自定义额度 / Token 刷新间隔（秒） |
| `llm-usage --json` | 输出结构化 JSON（额度与 Token 字段独立容错） |
| `llm-usage discover [--no-verify] [--json]` | 只读扫描本机官方凭据；支持离线快扫与脱敏 JSON 输出 |
| `llm-usage web [--port N] [--no-open]` | 启动本地 Web 服务（`/` 资源分析、`/efficiency` 效率与诊断、`/models` 目录、`/config` 配置） |
| `llm-usage token [args...]` | 查看今日 Token；带参数时原样透传给 Tokscale（如 `monthly --light`、`tui`） |
| `llm-usage --setup` / `--config` / `--list-providers` | 交互式配置向导 / 打印配置文件路径 / 列出内置 Provider |
| `llm-usage --update` | 检查并原地升级 `@michaelooo/llm-usage` 与内置 `@tokscale/cli` |

## 项目结构与开发

```text
bin/llm-usage.mjs      CLI 入口与子命令分发
src/providers/         6 个公网 Provider 实现与统一模型探测
src/web/               本地 Web 服务、Tokscale 分析与效率/诊断工作台、模型目录与配置页
src/discover.mjs       纯 JS 本机官方凭据扫描与并发验活引擎
src/                   配置热重载、终端看板、watch、历史趋势、Tokscale 与自更新
test/                  26 个测试文件 / 288 项自动化与属性测试
docs/                  在线交互式介绍页（GitHub Pages）与配置/发版文档
.github/workflows/     OIDC 自动发版与 GitHub Pages 部署流水线
```

开发环境要求：**Node.js >= 18**、**pnpm 8**（`packageManager: pnpm@8.15.9`），使用 Biome 进行静态检查、Node 原生 `node:test` 运行测试。

| 命令 | 说明 |
| --- | --- |
| `pnpm install` | 安装依赖并自动配置 `core.hooksPath` 启用 `.githooks/` |
| `pnpm lint` | 运行 Biome 静态检查（`pre-commit` 自动执行） |
| `pnpm test` | 运行全部 288 项单元测试与属性测试（`pre-push` 自动执行） |
| `pnpm build` | 执行 `pnpm pack` 检查 npm 发布包产物 |

<details>
<summary>发版与 Git 钩子维护说明</summary>

仅执行 `git clone` 尚未运行 `pnpm install` 时，可手动启用本地钩子：

```bash
git config core.hooksPath .githooks
```

日常发版通过 tag 触发 `.github/workflows/publish.yml`（OIDC Trusted Publishing）：

```bash
npm version patch   # 或 minor / major
git push --follow-tags
```

Trusted Publishing 约束与踩坑记录见 [`docs/release.md`](docs/release.md)。

</details>

## License

[MIT](LICENSE)
