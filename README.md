# llm-usage

终端里的 LLM 额度与本地 Token 用量看板：一次查看多个服务的额度、工作日进度、历史趋势、刷新倒计时和本地 Tokscale 资源分析工作台。

在线介绍页：[https://michaelooo.github.io/llm-usage/](https://michaelooo.github.io/llm-usage/)

> **关于数据来源**：本工具读取的是各家产品面向自身客户端的用量接口，这些接口未被官方文档化，随时可能变更或失效。GLM 还需要你自行提供 cookie。请自行判断是否符合你与各服务商的约定，使用风险自负。

## 特性

- **5 个公网 Provider**：支持 Kimi Coding、GLM Coding Pro、Codex（ChatGPT Plus）、Claude Code（Pro/Max）和 Grok（SuperGrok），按需启用
- **官方凭据自动扫描与一键添加（`llm-usage discover` / `--setup` / Web `/config`）**：仅读取各家官方 CLI 与常见 AI 工具标准路径（Claude Code Keychain / `settings.json`、Codex `auth.json` / `config.toml`、Grok `auth.json`、Kimi CLI `~/.kimi/config.toml`、OpenCode `opencode.json(c)` / `auth.json` 及官方环境变量），并发联网验活并展示实时额度预览；原生凭据不复制密钥、环境变量密钥不落盘、内置槽位已有不同 Key 时自动分配额外实例名，避免覆盖手工配置
- **顶部「工作日进度」**：周一零点到周五 24:00 已过时间占 5 个工作日的比例（周末固定 100%），前台提供 140ms 流光渐变动效；终端失焦且空闲时冻结流光并降频到每秒刷新一次，矮屏自动合并成一行
- **`--watch` 实时看板与历史趋势**：原地重绘、Emoji 刷新动画、相对上一轮的变化量（delta）、刷新期间保留旧数据；支持 `←/→` 或 `1-4` 切换「今日 / 近7天 / 本月 / 今年」按 Token 口径统计，`↑/↓` 逐日下钻
- **Tokscale 资源分析工作台、模型目录与配置面板（`llm-usage web`）**：
  - `/` 为本地离线 Tokscale 资源分析工作台：支持今日 / 7 天 / 30 天 / 自定义范围、客户端 / 项目 / 模型联动筛选、按真实消息日期与小时精确分桶（与终端今日汇总完全一致）、项目/模型排行折叠与排序、会话下钻与 CSV 导出；内置脱敏磁盘 SWR 缓存、启动预热与 gzip / ETag 响应，重启秒开
  - `/models?t=...` 为模型目录与连通性探测页：支持全部 5 个公网渠道实时拉取可用模型（同渠道多账号按 `(type, base_url)` 自动去重、一键复制模型 ID），支持单个、多选与全量分批流式探测模型连通性（首包即断开、自动跳过图像/视频生成模型），并与近 7 天本机 Tokscale 会话日志中的实际调用模型对照
  - `/config?t=...` 为统一克制工程风的配置面板：顶部支持「扫描可用渠道」一键发现并勾选添加本机官方凭据（原始 Key 仅留服务端临时缓存，不返回浏览器）、顶部渠道快速跳转、未启用渠道默认折叠、密钥双向显隐、未保存修改提醒、清除/删除内联二次确认、单渠道实时测速与环境变量覆盖提示，三页共享明暗主题与响应式顶栏导航
- **配置热重载**：`config.yaml` 改动后，正在运行的 `--watch` 自动重载（监听配置目录，通常即时生效），无需重启
- **同 Provider 多账号实例**：通过 `type` 与 `label` 为同一个实现配置多个独立账号
- **版本检查与自更新（`--update`）**：交互模式下按天检查公共 npm 更新，支持 `--update` 原地安全升级（含内置 `@tokscale/cli` 依赖升级与冒烟校验，保留配置文件与本地历史数据）
- **隐私与安全**：API Key / Token / Cookie 默认脱敏，不传给 Tokscale 子进程；配置文件权限自动设为 `600`

## 安装

### 公共 npm 安装（推荐）

```bash
npm install -g @michaelooo/llm-usage
# 或
pnpm add -g @michaelooo/llm-usage
```

不想全局安装，也可以直接运行：

```bash
npx @michaelooo/llm-usage
```

### 本地克隆安装

```bash
git clone https://github.com/Michaelooo/llm-usage.git
cd llm-usage
pnpm install
pnpm start
# 如需安装到 ~/.local/share/llm-usage 并注册 llm-usage 命令：
node ./install.mjs
```

要求 Node.js >= 18。重装 `install.mjs` 时会自动保留运行期缓存（`.usage-history.json`、`.update-check.json`）与 `~/.config/llm-usage/config.yaml`。

## 配置

默认配置文件：`~/.config/llm-usage/config.yaml`。

第一次在交互终端运行时会自动进入配置向导；CI、`--json` 或管道等非交互环境不会弹出提示。后续也可以随时通过以下三种方式修改配置：

- `llm-usage web`（打开分析工作台，点击右上角「配置资源」）
- `llm-usage --setup`（终端交互向导）
- 直接编辑 `~/.config/llm-usage/config.yaml`

配置示例：

```yaml
providers:
  kimi:
    enabled: true
    api_key: "你的 Kimi Coding API Key"
  glm:
    enabled: false
    api_key: "你的 GLM Coding Pro API Key"
    cookie: "可选 cookie"
  codex:
    enabled: true
    # 留空则读取 ~/.codex/auth.json
    access_token: ""
    auth_path: "~/.codex/auth.json"
  claude:
    enabled: true
    # 留空则读取 macOS Keychain / ~/.claude/.credentials.json
    access_token: ""
  grok:
    enabled: false
    # 留空则读取 ~/.grok/auth.json（grok login 后零配置可用）
    auth_path: "~/.grok/auth.json"
watch:
  quota_interval_sec: 60
  token_interval_sec: 900
update:
  auto: false
```

每个 provider 的字段、环境变量和接口说明见 [`docs/providers.md`](docs/providers.md)。

### 网页资源分析工作台、模型目录与配置面板

一行命令启动本地 Web 服务并打开浏览器：

```bash
llm-usage web
```

只打印地址、不自动打开浏览器，或指定端口：

```bash
llm-usage web --no-open
llm-usage web --port 7788
```

服务仅绑定 `127.0.0.1` 回环地址，URL 中的令牌仅本次运行有效（终止命令即失效），顶栏可在「资源分析（`/`）」「模型目录（`/models`）」「资源配置（`/config`）」之间切换。分析快照在 `~/.cache/llm-usage/` 下使用 `600` 权限落盘脱敏 SWR 缓存（不含原始绝对路径），重启可秒开并后台静默刷新；模型目录支持实时拉取各渠道可用模型并单个或批量探测连通性；配置页默认只展示密钥掩码，点击「显示 / 隐藏」切换全文，保存前自动备份旧文件为 `config.yaml.bak-<时间戳>` 并触发运行中的 `--watch` 热重载。

### 配置热重载

`watch` 运行期间编辑 `~/.config/llm-usage/config.yaml`，会自动重载 provider、账号和刷新间隔，保留已拉取的数值与变化量基准。实现上监听配置目录并做 50ms 防抖，另有 30 秒兜底检查；目录监听不可用时退回每 2 秒轮询。

配置文件中若残留了当前版本不认识的 provider 键，程序会跳过它并在 `stderr` 温和提示，不会阻塞其他 provider，方便从其他配置迁移。

### 同一个 Provider 配置多个账号

配置实例名可以自定义，额外实例用 `type` 指向已有实现：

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

`label` 用来在看板上区分账号。环境变量只覆盖内置实例，不会覆盖额外账号，避免多个账号串号。

## 用法

```bash
# 查看工作日进度、所有启用 provider 的额度和今天的 Token 消耗
llm-usage

# 只查询指定 provider 或账号实例
llm-usage --provider kimi
llm-usage --provider kimi,kimi-2

# 定时刷新模式（←/→ 或 1-4 切换 今日/近7天/本月/今年，↑/↓ 选日，q 或 Ctrl-C 退出）
llm-usage --watch

# 自定义刷新间隔：额度 30 秒、Token 15 分钟
llm-usage --watch --interval 30 --token-interval 900

# 打开本地 Tokscale 资源分析工作台与配置面板
llm-usage web

# JSON 输出
llm-usage --json

# 检查并自更新到公共 npm 最新版（保留配置）
llm-usage --update

# 查看配置文件路径
llm-usage --config

# 交互式配置 provider（自动扫描本机官方凭据并验活，保留已填 Key）
llm-usage --setup

# 只读扫描本机官方 Provider 凭据并验证可用性（支持 --no-verify 离线快扫 / --json 脱敏输出）
llm-usage discover
llm-usage discover --no-verify --json

# 列出内置 provider
llm-usage --list-providers

# 只查看今天的 Token 消耗
llm-usage token

# Token 子命令的其余参数会原样交给 Tokscale
llm-usage token --help
llm-usage token monthly --light
llm-usage token tui

# 查看帮助
llm-usage --help
```

额度请求失败时，其他 provider 仍会继续显示；Token 统计失败时，额度看板也会照常渲染，并单独报告 Token 错误。

## 性能与功耗

常驻看板（`llm-usage --watch`）针对后台空闲、终端失焦和 Tokscale 子进程做了低功耗优化：

- 支持焦点上报（DECSET 1004）的终端在失焦且空闲时冻结流光、降频到每秒更新倒计时；重新获焦立即恢复 140ms 动画。
- macOS 上同日后续的 Tokscale 定时统计使用 `taskpolicy` 后台优先级与 `--offline` 离线价格缓存；前台交互查询与非 macOS 环境保持原调度。
- Web 分析预热限制 Tokscale 并发数；切换日期范围共享元数据与按天、按小时分桶结果；过期缓存采用后台静默刷新。

本机实测（Apple M4 Pro / macOS 26.1、7 个渠道实例，2026-12-15，对比优化前版本）：

| 观测项 | 优化前 | 优化后 | 变化 |
| --- | ---: | ---: | ---: |
| `watch` 后台空闲主进程平均功率 | 0.767 mW | **0.277 mW** | -63.9% |
| `watch` 后台空闲中断唤醒 | 16.25 次/秒 | **2.13 次/秒** | -86.9% |
| `watch` 后台空闲物理内存 | 69.39 MB | **41.05 MB** | -40.8% |
| 后台 `tokscale --today` 单次能耗 | 10.80–11.55 J | **2.14 J** | 约 -80% |
| `web` 无缓存预热进程树峰值内存 | 2,784.3 MB | **963.4 MB** | -65.4% |
| `web` 冷预热并发 Tokscale 子进程 | 8 | **2** | -75% |

功率仅计进程自身 CPU 能耗，不含终端绘制等系统开销；结果随本机会话量和缓存状态变化。`llm-usage --json` 每次仍会重新扫描本地会话，状态栏轮询建议保留较长间隔（例如 900 秒）。

## 环境变量覆盖

配置优先级：`环境变量 > config.yaml > 默认配置`。凭证类变量存在时会自动启用对应 provider，显式设置 `*_ENABLED=false` 可以关闭自动启用。

```bash
export LLM_USAGE_KIMI_API_KEY="..."
export LLM_USAGE_GLM_API_KEY="..."
export LLM_USAGE_GLM_COOKIE="..."
export LLM_USAGE_CODEX_ACCESS_TOKEN="..."
export LLM_USAGE_CODEX_AUTH_PATH="~/.codex/auth.json"
export LLM_USAGE_CLAUDE_ACCESS_TOKEN="..."
export LLM_USAGE_GROK_AUTH_PATH="~/.grok/auth.json"
export LLM_USAGE_WATCH_QUOTA_INTERVAL_SEC=60
export LLM_USAGE_WATCH_TOKEN_INTERVAL_SEC=900
export LLM_USAGE_NO_UPDATE_CHECK=1         # 关闭启动时的版本检查
export LLM_USAGE_REGISTRY="https://registry.npmjs.org"  # 自定义更新检查/升级源
```

## 开发

```bash
pnpm install
pnpm test
pnpm lint
pnpm pack
```

目录结构：

```text
bin/                  CLI 入口
src/providers/        5 个公网 provider 实现（kimi / glm / codex / claude / grok）
src/web/              Tokscale 资源分析工作台、模型目录与连通性探测、配置面板
src/                  配置、终端看板、watch、历史趋势、工作日进度、更新检查与 Token 统计
test/                 自动化测试与属性测试
```

### Git 钩子

仓库内置两个零依赖 Git 钩子：

- `pre-commit`：提交前运行 `pnpm lint`
- `pre-push`：推送前运行 `pnpm test` 全量测试

安装依赖时，`prepare` 脚本会自动设置 `core.hooksPath`。如果只执行了 `git clone` 还没有安装依赖，可以手动启用：

```bash
git config core.hooksPath .githooks
```

钩子默认不替代 CI；它只是尽早拦截本地明显错误。测试必须保持环境无关，避免某台机器能推送、另一台机器每次都被钩子拦住。

## 发布

采用 npm [Trusted Publishing](https://docs.npmjs.com/trusted-publishers)：推送 `v` 开头的 tag 触发 GitHub Actions，用 OIDC 临时凭证发布，不需要任何 npm token 或 secret。流程：校验 tag 与 `package.json` 版本一致 → lint → test → 发布到 npm（自动生成 provenance）→ 创建 GitHub Release。

### 日常发版

```bash
npm version patch   # 或 minor / major：更新 package.json 版本、提交并打 tag
git push --follow-tags
```

配置过程中的约束与踩坑记录见 [`docs/release.md`](docs/release.md)。

## License

[MIT](LICENSE)
