# Provider 配置说明

本项目内置六个公网 provider：Kimi Coding、GLM Coding Pro、Codex、Claude Code、Grok（SuperGrok）和 Antigravity。
这些 provider 读取的是各家客户端使用的用量接口，接口可能变化或失效，使用前请自行确认服务商的规则。

## 通用配置项

每个 provider 都支持：

| 字段 | 说明 |
| --- | --- |
| `enabled` | 是否启用，`true` 或 `false` |
| `label` | 看板上的显示名；不填则使用 provider 默认名称 |
| `type` | 额外账号实例必填，指向要复用的内置 provider 实现名 |

顶层 `watch` 控制刷新节奏：

| 字段 | 默认值 | 最小值 | 说明 |
| --- | ---: | ---: | --- |
| `quota_interval_sec` | 60 | 10 | 额度 HTTP 请求的刷新间隔（环境变量 `LLM_USAGE_WATCH_QUOTA_INTERVAL_SEC`） |
| `token_interval_sec` | 900 | 60 | 本地 Token 统计的刷新间隔（环境变量 `LLM_USAGE_WATCH_TOKEN_INTERVAL_SEC`） |

顶层 `update` 控制自动更新：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `auto` | `false` | 设为 `true` 时，交互模式启动检测到新版本后在后台静默升级 |

---

## Kimi Coding

```yaml
providers:
  kimi:
    enabled: true
    api_key: "你的 API Key"
```

| 字段 | 必填 | 环境变量 | 说明 |
| --- | --- | --- | --- |
| `enabled` | 是 | `LLM_USAGE_KIMI_ENABLED` | 是否启用 |
| `api_key` | 是 | `LLM_USAGE_KIMI_API_KEY` | Kimi Coding API Key（设置后自动启用） |

接口返回周限额与 5 小时滑动窗口限额。

---

## GLM Coding Pro

```yaml
providers:
  glm:
    enabled: true
    api_key: "你的 API Key"
    cookie: "可选 cookie"
```

| 字段 | 必填 | 环境变量 | 说明 |
| --- | --- | --- | --- |
| `enabled` | 是 | `LLM_USAGE_GLM_ENABLED` | 是否启用 |
| `api_key` | 是 | `LLM_USAGE_GLM_API_KEY` | `Authorization` 头里的字符串（设置后自动启用） |
| `cookie` | 否 | `LLM_USAGE_GLM_COOKIE` | 部分账号需要的 `acw_tc` cookie，没有可留空 |

接口返回月度 MCP 调用次数（`TIME_LIMIT`）与 5 小时 Token 限额（`TOKENS_LIMIT`）。

---

## Codex（ChatGPT Plus）

```yaml
providers:
  codex:
    enabled: true
    access_token: ""
    auth_path: "~/.codex/auth.json"
```

| 字段 | 必填 | 环境变量 | 说明 |
| --- | --- | --- | --- |
| `enabled` | 是 | `LLM_USAGE_CODEX_ENABLED` | 是否启用 |
| `access_token` | 否 | `LLM_USAGE_CODEX_ACCESS_TOKEN` | OAuth access token；配置后不读取 `auth_path`（设置后自动启用） |
| `auth_path` | 否 | `LLM_USAGE_CODEX_AUTH_PATH` | 默认 `~/.codex/auth.json`（设置后自动启用） |

注意事项：
- 需要本机安装并登录过 [Codex CLI](https://github.com/openai/codex)
- 优先使用 `access_token`，留空时读取 `auth_path` 里的 `tokens.access_token`
- 需要代理时可通过 `HTTPS_PROXY` 环境变量转发请求

---

## Claude Code（Claude Pro/Max）

```yaml
providers:
  claude:
    enabled: true
    access_token: ""
```

| 字段 | 必填 | 环境变量 | 说明 |
| --- | --- | --- | --- |
| `enabled` | 是 | `LLM_USAGE_CLAUDE_ENABLED` | 是否启用 |
| `access_token` | 否 | `LLM_USAGE_CLAUDE_ACCESS_TOKEN` | OAuth access token；留空则读取本机 Claude Code 凭证（设置后自动启用） |

注意事项：
- 需要本机登录过 Claude Code 且订阅 Pro/Max
- 未显式配置 `access_token` 时，按当前系统用户名从 macOS Keychain（`Claude Code-credentials`）读取，老版本回退 `~/.claude/.credentials.json`
- 实时接口出现瞬时网络异常（`fetch failed`）会自动重试一次；接口失败时直接展示错误，不使用旧缓存冒充实时额度
- 返回 5 小时窗口与 7 天窗口的用量百分比，需要代理时走 `HTTPS_PROXY`

---

## Grok（SuperGrok 会员）

```yaml
providers:
  grok:
    enabled: true
    auth_path: "~/.grok/auth.json"
```

| 字段 | 必填 | 环境变量 | 说明 |
| --- | --- | --- | --- |
| `enabled` | 是 | `LLM_USAGE_GROK_ENABLED` | 是否启用 |
| `auth_path` | 否 | `LLM_USAGE_GROK_AUTH_PATH` | Grok CLI 凭证文件路径，默认 `~/.grok/auth.json`（设置后自动启用） |

注意事项：
- **零配置**：无需填写 API Key。安装 Grok CLI 并运行 `grok login` 后，本 provider 自动读取 `~/.grok/auth.json` 展示 SuperGrok 会员额度（百分比 + 重置时间）
- 访问令牌约 6 小时过期，由 Grok CLI 下次运行时自动刷新写回；本地过期但仍有 `refresh_token` 时，运行一次 `grok` 即可自动刷新，无需重新登录；没有 `refresh_token` 时重新执行 `grok login`
- 团队账号的用量接口暂未开放（接口返回 `no personal team`）
- 读取的是 `grok.com` 的 gRPC-web 端点 `GetGrokCreditsConfig`（非官方接口，响应按通用 protobuf 启发式解析），如服务端结构变更可能提示无法识别
- 需要代理时与 Codex / Claude 一致走 `HTTPS_PROXY`

---

## Antigravity

```yaml
providers:
  antigravity:
    enabled: true
    cli_path: "agy"
    min_interval_sec: 300
```

| 字段 | 必填 | 环境变量 | 说明 |
| --- | --- | --- | --- |
| `enabled` | 是 | `LLM_USAGE_ANTIGRAVITY_ENABLED` | 是否启用，默认 `false` |
| `cli_path` | 否 | `LLM_USAGE_ANTIGRAVITY_CLI_PATH` | 官方 `agy` 命令路径，默认 `agy`（PATH 未命中时自动回退 `~/.local/bin/agy`） |
| `min_interval_sec` | 否 | `LLM_USAGE_ANTIGRAVITY_MIN_INTERVAL_SEC` | 防高频请求的本地缓存间隔（秒），默认 `300`，最低 `60` |

合规与安全边界：
- **零凭据接触**：不读取、不提取、不转发任何 Antigravity OAuth token，也不直连 Google 后端；仅通过 `execFile` 调用未修改的官方 `agy usage --json` 子进程并剥离全部 `LLM_USAGE_*` 环境变量。
- **内置节流与退避**：`llm-usage -w` 默认 60 秒轮询时命中进程内 TTL 缓存，默认每 5 分钟（`300` 秒）才真正刷新一次；失败后应用冷却避免连续重试。
- **仅支持额度查询**：不接入模型目录、连通性探测或 AI 智能诊断，符合官方服务条款。
- **本地 Token 统计**：资源分析与效率分析的本地 Token 统计由 `@tokscale/cli` 纯离线扫描 `~/.gemini/antigravity-cli/conversations` 与 `~/.gemini/antigravity/conversations` 完成。

---

## 同一实现配置多个账号

内置 provider 的键名就是实现名。额外账号使用任意合法键名，并用 `type` 指向实现名：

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

环境变量只作用于内置实例，不会覆盖 `kimi-2` 的配置。也可通过 `llm-usage web` 的配置页直接增删改账号实例，并对每个账号做连通性测试。

---

## 添加新的 Provider

如果服务商的用量接口不是内置 provider，可以按下面的约定添加一个实现。当前项目是纯 ESM，文件放在 `src/providers/` 下，默认导出一个对象。

1. 在 `src/providers/` 下新建文件，例如 `myprovider.mjs`
2. 默认导出对象，包含 `name`、`color`、异步 `fetch(config)`；如需接入 Web「模型目录」与连通性探测，可按需补齐 `listModels(config, { signal })` 与 `probeModel(config, modelId, { signal })`（可复用 `src/providers/model-probe.mjs`）
3. 在 `src/providers/index.mjs` 中注册
4. 在 `src/config.mjs` 的 `DEFAULT_PROVIDERS` 和 `ENV_CONFIG` 中补默认值与环境变量名
5. 在 `src/web/schema.mjs` 的 `PROVIDER_FIELDS` 中补字段说明（中文名、类型、帮助文本），网页面板才会渲染它。默认值和环境变量名不要在这里重复定义，schema 会从 `config.mjs` 取

最小实现：

```js
export default {
  name: 'My Provider',
  color: '\x1b[32m',

  async fetch(config) {
    return {
      meta: 'plan pro',
      lines: [
        { label: '日限额', used: 10, limit: 100, unit: '次', percent: 10, remaining: 90 },
      ],
    };
  },
};
```

`fetch(config)` 返回 `{ meta, lines }`：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `meta` | 否 | 跟在 provider 名后面的一小段说明，比如套餐名 |
| `lines[].label` | 是 | 这一行额度的名字，比如「周限额」 |
| `lines[].percent` | 是 | 已用百分比，0-100；它是渲染进度条的必要字段 |
| `lines[].used` / `limit` | 否 | 有具体数字就填，会渲染成 `10 / 100` |
| `lines[].unit` | 否 | `used`/`limit` 的单位，比如 `次`、`USD`、`%` |
| `lines[].remaining` | 否 | 剩余量，渲染在行尾括号里 |
| `lines[].resetTime` | 否 | 额度重置时间，支持 ISO 字符串或毫秒时间戳 |
| `lines[].resetAfter` | 否 | 距离重置的秒数 |

只填 `label` + `percent` 就能工作，其余字段是补充展示信息。

`fetch` 里直接 `throw` 即可，看板会把这个 provider 标红并显示错误消息，其他 provider 不受影响。错误消息会经过脱敏，配置中的 Key 会被替换成 `***`。

缺少必填配置时，错误消息里请带上对应的环境变量名和配置路径，例如：

```text
缺少配置：LLM_USAGE_KIMI_API_KEY 或 providers.kimi.api_key
```

这样用户能直接知道应该设置哪个字段，也方便网页面板的「测试连接」显示可操作的提示。
