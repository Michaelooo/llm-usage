import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadStoredConfig, resolveConfig, resolveProviderType } from '../config.mjs';
import { getEnabledProviders } from '../providers/index.mjs';
import { readAccessToken as readClaudeAccessToken } from '../providers/claude.mjs';
import { parseGrokAuth } from '../providers/grok.mjs';
import { proxyDispatcher, readCodexToken, redactSecrets } from '../utils.mjs';

const MAX_PROMPT_BYTES = 10 * 1024;
const MAX_SYSTEM_PROMPT_CHARS = 2_000;
const MAX_RESPONSE_CHARS = 4_000;
const TIMEOUT_MS = 45_000;
const MAX_OUTPUT_TOKENS = 1_800;
const CLAUDE_OAUTH_BETA = 'oauth-2025-04-20';
const DEFAULT_CODEX_AUTH_PATH = join(homedir(), '.codex/auth.json');
const DEFAULT_GROK_AUTH_PATH = join(homedir(), '.grok/auth.json');

export const DIAGNOSIS_PRESETS = [
  {
    id: 'balanced',
    name: '综合效率诊断',
    summary: '兼顾费用集中度、缓存复用与模型性价比',
    prompt: '你是本地 AI 使用效率顾问。仅依据提供的聚合统计诊断效率瓶颈，重点评估三方面：成本集中度（均值/中位数/P90/最高一成占比）、上下文与缓存复用（缓存读取占比/读写比/单条输入）以及模型性价比。严禁编造节省金额、会话原文、项目路径或凭据；证据不足时明确写明证据不足。建议必须具体、可逆、可验证。',
  },
  {
    id: 'cost',
    name: '成本压缩优先',
    summary: '聚焦头部高费用会话与模型替换对照',
    prompt: '你是 AI 成本优化顾问。仅依据聚合统计，优先定位拉高总费用的头部会话与单价偏高的模型，聚焦降低 P90、单会话均费与最高一成费用占比。识别值得在本地做小范围对照测试的模型切换方向，但严禁臆测任务难度或编造具体节省金额；所有降本建议都必须保留质量验收与回退方式。',
  },
  {
    id: 'cache',
    name: '缓存与上下文优化',
    summary: '聚焦缓存命中、读写比与单条输入膨胀',
    prompt: '你是上下文工程与提示词缓存优化顾问。仅依据聚合统计，重点剖析缓存读取占比、缓存读写比、每消息平均输入与异常高输入会话，排查长上下文持续累积、频繁破坏前缀缓存或重复携带无关信息的可能原因。严格基于统计指标给建议，不猜测具体代码或任务原文。',
  },
];

const DEFAULT_BASE_URLS = {
  kimi: 'https://api.kimi.com/coding',
  glm: 'https://open.bigmodel.cn/api/coding/paas/v4',
  grok: 'https://api.x.ai',
  claude: 'https://api.anthropic.com',
  codex: 'https://chatgpt.com/backend-api',
};

function safeText(value, limit = 160) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function presetById(id) {
  return DIAGNOSIS_PRESETS.find(item => item.id === id) || DIAGNOSIS_PRESETS[0];
}

function defaultSettings() {
  const preset = DIAGNOSIS_PRESETS[0];
  return {
    enabled: false,
    provider: '',
    model: '',
    preset: preset.id,
    systemPrompt: preset.prompt,
  };
}

function resolveStoragePath(configPath, storagePath) {
  if (storagePath === false) return null;
  if (typeof storagePath === 'string' && storagePath.trim()) return storagePath.trim();
  if (typeof configPath === 'string' && configPath.trim()) {
    return join(dirname(configPath.trim()), 'diagnosis.json');
  }
  return null;
}

function sanitizeResultMeta(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const range = meta.range && typeof meta.range === 'object'
    ? { since: safeText(meta.range.since, 10), until: safeText(meta.range.until, 10) }
    : null;
  const filters = meta.filters && typeof meta.filters === 'object'
    ? {
        client: safeText(meta.filters.client, 80) || 'all',
        workspace: safeText(meta.filters.workspace, 160) || 'all',
        model: safeText(meta.filters.model, 160) || 'all',
      }
    : null;
  const baseline = meta.baseline && typeof meta.baseline === 'object'
    ? {
        rangeLabel: safeText(meta.baseline.rangeLabel, 40),
        sessions: Number.isFinite(meta.baseline.sessions) ? meta.baseline.sessions : safeText(String(meta.baseline.sessions ?? ''), 24),
        p90: safeText(String(meta.baseline.p90 ?? ''), 24),
        topShare: safeText(String(meta.baseline.topShare ?? ''), 24),
        cacheShare: safeText(String(meta.baseline.cacheShare ?? ''), 24),
      }
    : null;
  const attentionRefs = Array.isArray(meta.attentionRefs)
    ? meta.attentionRefs.slice(0, 5)
      .map(item => ({
        id: safeText(item?.id, 200),
        title: safeText(item?.title, 160),
        client: safeText(item?.client, 40),
        cost: Number.isFinite(item?.cost) ? item.cost : null,
        tokens: Number.isFinite(item?.tokens) ? item.tokens : null,
      }))
      .filter(item => item.id)
    : [];
  return {
    contextKey: safeText(meta.contextKey, 500),
    contextLabel: safeText(meta.contextLabel, 200),
    range,
    filters,
    baseline,
    attentionRefs,
  };
}

function sanitizeCheckedActions(list, maxCount = 6) {
  if (!Array.isArray(list)) return [];
  const unique = [];
  for (const raw of list) {
    const idx = Number(raw);
    if (Number.isInteger(idx) && idx >= 0 && idx < maxCount && !unique.includes(idx)) {
      unique.push(idx);
    }
  }
  return unique.sort((a, b) => a - b);
}

function sanitizePersistedResult(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = safeText(raw.text, MAX_RESPONSE_CHARS);
  if (!text) return null;
  const parsed = raw.format === 'structured' && raw.structured && typeof raw.structured === 'object'
    ? parseStructuredDiagnosis(JSON.stringify(raw.structured))
    : { format: 'text', structured: null, text };
  const actionCount = parsed.structured?.actions?.length ?? 0;
  return {
    ok: true,
    format: parsed.format,
    structured: parsed.structured,
    text: text || parsed.text,
    provider: safeText(raw.provider, 120),
    model: safeText(raw.model, 160),
    preset: presetById(safeText(raw.preset, 40)).id,
    generatedAt: Number.isFinite(raw.generatedAt) ? raw.generatedAt : null,
    ...sanitizeResultMeta(raw),
    checkedActions: sanitizeCheckedActions(raw.checkedActions, actionCount),
  };
}

function loadPersistedState(filePath) {
  const base = { settings: defaultSettings(), lastResult: null };
  if (!filePath || !existsSync(filePath)) return base;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
    const preset = presetById(safeText(raw.preset, 40));
    const prompt = safeText(raw.systemPrompt, MAX_SYSTEM_PROMPT_CHARS) || preset.prompt;
    return {
      settings: {
        enabled: raw.enabled === true,
        provider: safeText(raw.provider, 120),
        model: safeText(raw.model, 160),
        preset: preset.id,
        systemPrompt: prompt,
      },
      lastResult: sanitizePersistedResult(raw.lastResult),
    };
  } catch {
    return base;
  }
}

function persistState(filePath, settings, lastResult) {
  if (!filePath) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    // 仅持久化非密钥字段与最近一次诊断聚合结果，绝对不写入任何 API Key 或凭据
    const data = {
      enabled: settings.enabled === true,
      provider: settings.provider || '',
      model: settings.model || '',
      preset: settings.preset || DIAGNOSIS_PRESETS[0].id,
      systemPrompt: settings.systemPrompt || presetById(settings.preset).prompt,
      lastResult: lastResult || null,
    };
    writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    try { chmodSync(filePath, 0o600); } catch {}
  } catch {}
}

function baseUrlFor(type, config) {
  const explicit = safeText(config?.base_url, 300).replace(/\/+$/, '');
  return explicit || DEFAULT_BASE_URLS[type] || '';
}

function joinOpenAiPath(base, suffix) {
  return `${base}${base.endsWith('/v1') ? '' : '/v1'}/${suffix}`;
}

function joinVersionedPath(base, suffix) {
  return `${base}${/\/v\d+$/i.test(base) ? '' : '/v1'}/${suffix}`;
}

function readGrokSecret(config) {
  const explicit = safeText(config?.api_key || config?.access_token, 4096);
  if (explicit) return { secret: explicit, reason: '' };
  const authPath = safeText(config?.auth_path, 500) || DEFAULT_GROK_AUTH_PATH;
  if (!existsSync(authPath)) return { secret: '', reason: '未找到 Grok 登录态' };
  try {
    const parsed = parseGrokAuth(readFileSync(authPath, 'utf8'));
    if (!parsed.token) return { secret: '', reason: 'Grok 凭据无效' };
    return { secret: parsed.token, reason: '' };
  } catch {
    return { secret: '', reason: 'Grok 凭据读取失败' };
  }
}

function resolveProviderTarget(type, config = {}, overrides = {}) {
  if (type === 'antigravity') {
    return { supported: false, ready: false, reason: '仅支持额度查询' };
  }

  if (type === 'kimi') {
    const base = baseUrlFor(type, config);
    const secret = safeText(config.api_key || config.access_token, 4096);
    return {
      supported: true,
      ready: Boolean(base && secret),
      reason: secret ? '' : '缺少 API Key',
      protocol: 'openai-chat',
      endpoint: joinOpenAiPath(base, 'chat/completions'),
      headers: { Authorization: `Bearer ${secret}`, 'User-Agent': 'claude-code/2.1' },
      secret,
      extraSecrets: [],
    };
  }

  if (type === 'glm') {
    const base = baseUrlFor(type, config);
    const secret = safeText(config.api_key || config.access_token, 4096);
    const cookie = safeText(config.cookie, 4096);
    return {
      supported: true,
      ready: Boolean(base && secret),
      reason: secret ? '' : '缺少 API Key',
      protocol: 'openai-chat',
      endpoint: joinVersionedPath(base, 'chat/completions'),
      headers: {
        Authorization: `Bearer ${secret}`,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      secret,
      extraSecrets: cookie ? [cookie] : [],
    };
  }

  if (type === 'grok') {
    const base = baseUrlFor(type, config);
    const { secret, reason } = readGrokSecret(config);
    return {
      supported: true,
      ready: Boolean(base && secret),
      reason,
      protocol: 'openai-chat',
      endpoint: joinOpenAiPath(base, 'chat/completions'),
      headers: { Authorization: `Bearer ${secret}` },
      secret,
      extraSecrets: [],
      dispatcher: proxyDispatcher,
    };
  }

  if (type === 'claude') {
    const base = baseUrlFor(type, config);
    const explicitApiKey = safeText(config.api_key, 4096);
    const explicitAccessToken = safeText(config.access_token, 4096);
    const secret = explicitApiKey || explicitAccessToken || readClaudeAccessToken() || '';
    const isApiKey = Boolean(explicitApiKey || secret.startsWith('sk-ant-api'));
    const headers = isApiKey
      ? { 'x-api-key': secret, 'anthropic-version': '2023-06-01' }
      : {
          Authorization: `Bearer ${secret}`,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': CLAUDE_OAUTH_BETA,
          'User-Agent': 'claude-code/2.1',
        };
    return {
      supported: true,
      ready: Boolean(base && secret),
      reason: secret ? '' : '缺少 Claude 登录态',
      protocol: 'anthropic',
      endpoint: joinOpenAiPath(base, 'messages'),
      headers,
      secret,
      extraSecrets: [],
      dispatcher: proxyDispatcher,
    };
  }

  if (type === 'codex') {
    const base = baseUrlFor(type, config);
    const authPath = safeText(config.auth_path, 500) || DEFAULT_CODEX_AUTH_PATH;
    const secret = safeText(config.access_token || config.api_key, 4096) || readCodexToken(authPath) || '';
    return {
      supported: true,
      ready: Boolean(base && secret),
      reason: secret ? '' : '缺少 Codex 登录态',
      protocol: 'responses',
      endpoint: `${base}/codex/responses`,
      headers: { Authorization: `Bearer ${secret}`, 'User-Agent': 'codex-cli/0.177.3' },
      secret,
      extraSecrets: [],
      dispatcher: proxyDispatcher,
    };
  }

  const base = baseUrlFor(type, config);
  const secret = safeText(config.api_key || config.access_token, 4096);
  const supported = Boolean(overrides[type] || base);
  return {
    supported,
    ready: Boolean(supported && base && secret),
    reason: !supported ? '暂不支持 AI 诊断' : (!secret ? '缺少凭据' : ''),
    protocol: 'openai-chat',
    endpoint: base ? joinOpenAiPath(base, 'chat/completions') : '',
    headers: { Authorization: `Bearer ${secret}` },
    secret,
    extraSecrets: [],
  };
}

function providerOptions(config, overrides = {}) {
  return getEnabledProviders(config).map(item => {
    const type = resolveProviderType(item.name, item.config);
    const configured = item.config || {};
    const model = safeText(configured.model || configured.default_model, 160);
    const target = resolveProviderTarget(type, configured, overrides);
    return {
      name: item.name,
      label: item.label,
      type,
      model,
      ready: target.ready,
      supported: target.supported,
      reason: target.reason || '',
    };
  });
}

function compactPayload(payload) {
  const json = JSON.stringify(payload, (_, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    return value;
  });
  if (Buffer.byteLength(json, 'utf8') > MAX_PROMPT_BYTES) throw new Error('诊断数据超出限制');
  return json;
}

function normalizeAttentionPayload(rawAttention) {
  if (!Array.isArray(rawAttention)) return [];
  return rawAttention.slice(0, 5).map((entry, idx) => {
    // 兼容旧数组格式 [[{ metric, value, baseline }]] 与新对象格式 { index, client, cost, tokens, reasons }
    const reasonsSource = Array.isArray(entry) ? entry : (Array.isArray(entry?.reasons) ? entry.reasons : []);
    const reasons = reasonsSource.slice(0, 4).map(item => ({
      metric: safeText(item?.metric, 32),
      value: Number.isFinite(item?.value) ? item.value : null,
      baseline: Number.isFinite(item?.baseline) ? item.baseline : null,
    }));
    const index = Number.isInteger(entry?.index) && entry.index >= 1 && entry.index <= 5 ? entry.index : idx + 1;
    const item = { index, reasons };
    if (!Array.isArray(entry) && entry && typeof entry === 'object') {
      const client = safeText(entry.client, 40);
      if (client) item.client = client;
      if (Number.isFinite(entry.cost)) item.cost = entry.cost;
      if (Number.isFinite(entry.tokens)) item.tokens = entry.tokens;
    }
    return item;
  });
}

export function buildDiagnosisPrompt(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const pickNumbers = (value, keys) => Object.fromEntries(keys
    .filter(key => Number.isFinite(value?.[key]))
    .map(key => [key, value[key]]));
  const safePayload = {
    range: {
      since: safeText(source.range?.since, 10),
      until: safeText(source.range?.until, 10),
    },
    filters: {
      client: safeText(source.filters?.client, 80) || null,
      model: safeText(source.filters?.model, 160) || null,
      hasProjectFilter: source.filters?.hasProjectFilter === true,
    },
    sessions: Number.isFinite(source.sessions) ? source.sessions : null,
    costs: pickNumbers(source.costs, ['count', 'total', 'mean', 'median', 'p90', 'topCount', 'topShare']),
    cache: pickNumbers(source.cache, ['count', 'read', 'write', 'share', 'readWrite', 'perMessage']),
    attention: normalizeAttentionPayload(source.attention),
    models: Array.isArray(source.models) ? source.models.slice(0, 8).map(item => ({
      model: safeText(item?.model, 160),
      sessions: Number.isFinite(item?.sessions) ? item.sessions : null,
      messages: Number.isFinite(item?.messages) ? item.messages : null,
      perSession: Number.isFinite(item?.perSession) ? item.perSession : null,
      perMessage: Number.isFinite(item?.perMessage) ? item.perMessage : null,
      costPer1KOutput: Number.isFinite(item?.costPer1KOutput) ? item.costPer1KOutput : null,
      cacheShare: Number.isFinite(item?.cacheShare) ? item.cacheShare : null,
    })) : [],
  };
  const compact = compactPayload(safePayload);
  return [
    '本次只发送效率聚合数字，不发送标题、项目路径、会话 ID、原文或密钥。',
    '请用简体中文返回单个合法 JSON 对象（不要额外解释文字），字段结构如下：',
    '{"headline":"一句话核心判断（不超过40字）","severity":"high|medium|low|insufficient","summary":"2-3句总体摘要","findings":[{"title":"发现标题","detail":"具体量化依据","sessionRefs":[1],"modelRefs":["模型ID"]}],"actions":[{"title":"具体动作标题","detail":"可执行步骤","priority":"high|medium|low","sessionRefs":[1],"modelRefs":["模型ID"]}],"verification":{"target":"可验证目标","metrics":["观察指标1","观察指标2"],"caveat":"证据边界说明"}}',
    '注意：sessionRefs 只能填写下方 attention 中的匿名 index 数字（如 1、2）；modelRefs 只能填写下方 models 中出现的准确 model 名称；无关联时填空数组 []。',
    `聚合统计：${compact}`,
  ].join('\n');
}

function normalizeRefs(list, maxIndex) {
  if (!Array.isArray(list)) return [];
  const unique = [];
  for (const raw of list) {
    const num = Number(raw);
    if (Number.isInteger(num) && num >= 1 && num <= maxIndex && !unique.includes(num)) {
      unique.push(num);
    }
  }
  return unique.slice(0, 5);
}

function normalizeModelRefs(list) {
  if (!Array.isArray(list)) return [];
  const unique = [];
  for (const raw of list) {
    const text = safeText(raw, 160);
    if (text && !unique.includes(text)) unique.push(text);
  }
  return unique.slice(0, 4);
}

function formatStructuredAsText(structured) {
  const lines = [];
  if (structured.headline) lines.push(`核心判断：${structured.headline}`);
  if (structured.summary) lines.push(structured.summary);
  if (structured.findings.length) {
    lines.push('', '关键依据：');
    for (const item of structured.findings) {
      lines.push(`- ${item.title}${item.detail ? `：${item.detail}` : ''}`);
    }
  }
  if (structured.actions.length) {
    lines.push('', '下一步行动：');
    for (const item of structured.actions) {
      lines.push(`- ${item.title}${item.detail ? `：${item.detail}` : ''}`);
    }
  }
  if (structured.verification.target || structured.verification.metrics.length || structured.verification.caveat) {
    lines.push('', '怎样验证：');
    if (structured.verification.target) lines.push(`目标：${structured.verification.target}`);
    if (structured.verification.metrics.length) lines.push(`观察指标：${structured.verification.metrics.join('、')}`);
    if (structured.verification.caveat) lines.push(`边界说明：${structured.verification.caveat}`);
  }
  return lines.join('\n').trim().slice(0, MAX_RESPONSE_CHARS);
}

function tryParseJsonCandidate(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const candidates = [trimmed];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

export function parseStructuredDiagnosis(rawText, { maxAttentionIndex = 5 } = {}) {
  const cleanRaw = typeof rawText === 'string' ? rawText.trim().slice(0, MAX_RESPONSE_CHARS) : '';
  const parsed = tryParseJsonCandidate(cleanRaw);
  const headline = safeText(parsed?.headline, 160);
  const summary = safeText(parsed?.summary, 500);
  if (!parsed || (!headline && !summary)) {
    return { format: 'text', structured: null, text: cleanRaw };
  }

  const severityRaw = safeText(parsed.severity, 24).toLowerCase();
  const severity = ['high', 'medium', 'low', 'insufficient'].includes(severityRaw) ? severityRaw : 'medium';

  const findings = Array.isArray(parsed.findings)
    ? parsed.findings.slice(0, 6)
      .map(item => ({
        title: safeText(item?.title, 120),
        detail: safeText(item?.detail, 400),
        sessionRefs: normalizeRefs(item?.sessionRefs, maxAttentionIndex),
        modelRefs: normalizeModelRefs(item?.modelRefs),
      }))
      .filter(item => item.title || item.detail)
    : [];

  const actions = Array.isArray(parsed.actions)
    ? parsed.actions.slice(0, 6)
      .map(item => {
        const prio = safeText(item?.priority, 16).toLowerCase();
        return {
          title: safeText(item?.title, 120),
          detail: safeText(item?.detail, 400),
          priority: ['high', 'medium', 'low'].includes(prio) ? prio : 'medium',
          sessionRefs: normalizeRefs(item?.sessionRefs, maxAttentionIndex),
          modelRefs: normalizeModelRefs(item?.modelRefs),
        };
      })
      .filter(item => item.title || item.detail)
    : [];

  const verificationRaw = parsed.verification && typeof parsed.verification === 'object' ? parsed.verification : {};
  const verification = {
    target: safeText(verificationRaw.target, 300),
    metrics: Array.isArray(verificationRaw.metrics)
      ? verificationRaw.metrics.map(item => safeText(item, 60)).filter(Boolean).slice(0, 6)
      : [],
    caveat: safeText(verificationRaw.caveat, 300),
  };

  const structured = {
    headline: headline || summary.slice(0, 48),
    severity,
    summary,
    findings,
    actions,
    verification,
  };
  return {
    format: 'structured',
    structured,
    text: formatStructuredAsText(structured) || cleanRaw,
  };
}

function buildRequestBody(protocol, model, systemPrompt, userPrompt) {
  const sys = safeText(systemPrompt, MAX_SYSTEM_PROMPT_CHARS) || DIAGNOSIS_PRESETS[0].prompt;
  if (protocol === 'anthropic') {
    return {
      model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: sys,
      messages: [{ role: 'user', content: userPrompt }],
    };
  }
  if (protocol === 'responses') {
    return {
      model,
      instructions: sys,
      input: [{ role: 'user', content: userPrompt }],
      store: false,
      stream: true,
    };
  }
  return {
    model,
    max_tokens: MAX_OUTPUT_TOKENS,
    messages: [
      { role: 'system', content: sys },
      { role: 'user', content: userPrompt },
    ],
  };
}

function extractResponsesJsonText(body) {
  if (typeof body?.output_text === 'string' && body.output_text.trim()) {
    return body.output_text.trim();
  }
  const parts = [];
  for (const item of body?.output || []) {
    if (typeof item?.text === 'string' && item.text.trim()) parts.push(item.text);
    for (const block of item?.content || []) {
      if ((block?.type === 'output_text' || block?.type === 'text') && typeof block?.text === 'string') {
        parts.push(block.text);
      }
    }
  }
  return parts.join('').trim();
}

function parseResponsesSse(rawText) {
  let deltas = '';
  let completedBody = null;
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let json;
    try {
      json = JSON.parse(payload);
    } catch {
      continue;
    }
    if (json?.type === 'error' || json?.type === 'response.failed' || json?.error) {
      const msg = json?.error?.message || json?.response?.error?.message || '上游返回失败事件';
      throw new Error(String(msg).slice(0, 180));
    }
    if (json?.type === 'response.output_text.delta' && typeof json.delta === 'string') {
      deltas += json.delta;
    } else if (json?.type === 'response.completed' && json.response) {
      completedBody = json.response;
    }
  }
  if (deltas.trim()) return deltas.trim();
  if (completedBody) return extractResponsesJsonText(completedBody);
  return '';
}

function extractErrorDetail(rawText, body) {
  const fromJson = body?.error?.message || body?.message || body?.detail;
  if (typeof fromJson === 'string' && fromJson.trim()) return fromJson.trim().slice(0, 180);
  if (typeof rawText === 'string' && rawText.trim()) return rawText.replace(/\s+/g, ' ').trim().slice(0, 180);
  return '';
}

async function readResponseData(response) {
  const contentType = response.headers?.get?.('content-type') || '';
  if (typeof response.text === 'function') {
    const rawText = await response.text().catch(() => '');
    let body = null;
    if (!/event-stream/i.test(contentType)) {
      try {
        body = rawText ? JSON.parse(rawText) : {};
      } catch {
        body = null;
      }
    }
    return { contentType, rawText, body };
  }
  const body = typeof response.json === 'function' ? await response.json().catch(() => ({})) : {};
  return { contentType, rawText: '', body };
}

function extractResponseText(protocol, { contentType, rawText, body }) {
  let content = '';
  if (protocol === 'anthropic') {
    const blocks = Array.isArray(body?.content) ? body.content : [];
    content = blocks
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n');
    if (!content && typeof body?.content?.[0]?.text === 'string') {
      content = body.content[0].text;
    }
  } else if (protocol === 'responses') {
    content = (/event-stream/i.test(contentType) || (!body && /data:\s*\{/.test(rawText)))
      ? parseResponsesSse(rawText)
      : extractResponsesJsonText(body);
  } else {
    const raw = body?.choices?.[0]?.message?.content;
    if (typeof raw === 'string') {
      content = raw;
    } else if (Array.isArray(raw)) {
      content = raw
        .filter(part => typeof part?.text === 'string')
        .map(part => part.text)
        .join('\n');
    }
  }
  if (typeof content !== 'string' || !content.trim()) throw new Error('模型未返回文本诊断');
  return content.trim().slice(0, MAX_RESPONSE_CHARS);
}

function sanitizeError(error, secrets = []) {
  return redactSecrets(error?.message || String(error), secrets)
    .replace(/(?:\/(?:Users|private|tmp|home)\/)[^\s)]+/g, '[path]');
}

export function createDiagnosisController({
  configPath,
  storagePath,
  env,
  providerOverrides = {},
  fetchImpl = fetch,
} = {}) {
  const resolvedStorage = resolveStoragePath(configPath, storagePath);
  const loaded = loadPersistedState(resolvedStorage);
  let settings = loaded.settings;
  let lastResult = loaded.lastResult;
  let inflight = null;
  let lastRequestId = '';

  function configState() {
    const stored = configPath ? loadStoredConfig(configPath) : null;
    return resolveConfig(stored || {}, env);
  }

  function options() {
    return {
      settings: { ...settings },
      presets: DIAGNOSIS_PRESETS,
      providers: providerOptions(configState(), providerOverrides),
      lastResult: lastResult ? { ...lastResult } : null,
    };
  }

  function save(next = {}) {
    const enabled = next.enabled === true;
    const provider = safeText(next.provider, 120);
    const model = safeText(next.model, 160);
    const preset = presetById(safeText(next.preset, 40) || settings.preset);
    const hasCustomPrompt = typeof next.systemPrompt === 'string';
    const systemPrompt = hasCustomPrompt
      ? (safeText(next.systemPrompt, MAX_SYSTEM_PROMPT_CHARS) || preset.prompt)
      : (next.preset && next.preset !== settings.preset ? preset.prompt : settings.systemPrompt || preset.prompt);

    const config = configState();
    const item = providerOptions(config, providerOverrides).find(row => row.name === provider);
    if (enabled && (!item?.ready || !item.supported || !model)) {
      throw new Error('启用诊断前请选择有效渠道和模型，并确认凭据配置完整');
    }
    settings = {
      enabled,
      provider: enabled ? provider : (provider || ''),
      model: enabled ? model : (model || ''),
      preset: preset.id,
      systemPrompt,
    };
    persistState(resolvedStorage, settings, lastResult);
    if (!enabled && inflight) inflight.controller.abort();
    return options();
  }

  function updateResultState(next = {}) {
    if (next?.clear === true) {
      lastResult = null;
      persistState(resolvedStorage, settings, lastResult);
      return { ok: true, lastResult: null };
    }
    if (lastResult && Array.isArray(next?.checkedActions)) {
      const actionCount = lastResult.structured?.actions?.length ?? 0;
      lastResult = {
        ...lastResult,
        checkedActions: sanitizeCheckedActions(next.checkedActions, actionCount),
      };
      persistState(resolvedStorage, settings, lastResult);
    }
    return { ok: true, lastResult: lastResult ? { ...lastResult } : null };
  }

  async function executeRequest({ endpoint, protocol, target, model, systemPrompt, userPrompt, signal }) {
    const init = {
      method: 'POST',
      headers: { ...target.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildRequestBody(protocol, model, systemPrompt, userPrompt)),
      signal,
    };
    if (target.dispatcher) init.dispatcher = target.dispatcher;
    if (target.redirect) init.redirect = target.redirect;
    const response = await fetchImpl(endpoint, init);
    const data = await readResponseData(response);
    return { response, data };
  }

  async function run({ requestId, payload, meta } = {}) {
    if (!settings.enabled) throw new Error('AI 诊断已关闭');
    if (!requestId || requestId === lastRequestId || inflight) throw new Error('已有诊断请求进行中或请求已处理');
    const config = configState();
    const providerConfig = config.providers?.[settings.provider];
    const type = resolveProviderType(settings.provider, providerConfig);
    const target = resolveProviderTarget(type, providerConfig, providerOverrides);
    if (!target.ready || !target.supported || !providerConfig || !settings.model) {
      throw new Error('诊断配置无效，请重新保存');
    }
    const secrets = [target.secret, ...(target.extraSecrets || [])].filter(Boolean);
    const userPrompt = buildDiagnosisPrompt(payload);
    const systemPrompt = settings.systemPrompt || presetById(settings.preset).prompt;
    const attentionCount = Array.isArray(payload?.attention) ? Math.min(5, payload.attention.length) : 5;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    inflight = { controller, requestId };
    lastRequestId = requestId;
    try {
      let activeProtocol = target.protocol;
      let { response, data } = await executeRequest({
        endpoint: target.endpoint,
        protocol: activeProtocol,
        target,
        model: settings.model,
        systemPrompt,
        userPrompt,
        signal: controller.signal,
      });

      // 部分仅支持 Responses API 的模型自动回退一次
      if (!response.ok && target.fallbackEndpoint && (response.status === 400 || response.status === 404)) {
        const detail = extractErrorDetail(data.rawText, data.body);
        if (/responses/i.test(detail)) {
          activeProtocol = 'responses';
          ({ response, data } = await executeRequest({
            endpoint: target.fallbackEndpoint,
            protocol: activeProtocol,
            target,
            model: settings.model,
            systemPrompt,
            userPrompt,
            signal: controller.signal,
          }));
        }
      }

      if (!response.ok) {
        const detail = extractErrorDetail(data.rawText, data.body);
        const suffix = detail ? `：${detail}` : '';
        throw new Error(`模型请求失败（HTTP ${response.status}${suffix}）`);
      }
      const rawText = extractResponseText(activeProtocol, data);
      const parsed = parseStructuredDiagnosis(rawText, { maxAttentionIndex: Math.max(1, attentionCount) });
      const outcome = {
        ok: true,
        format: parsed.format,
        structured: parsed.structured,
        text: parsed.text,
        provider: settings.provider,
        model: settings.model,
        preset: settings.preset,
        generatedAt: Date.now(),
        ...sanitizeResultMeta(meta),
        checkedActions: [],
      };
      lastResult = outcome;
      persistState(resolvedStorage, settings, lastResult);
      return { ...outcome };
    } catch (error) {
      if (controller.signal.aborted) throw new Error('诊断已取消或超时');
      throw new Error(sanitizeError(error, secrets));
    } finally {
      clearTimeout(timer);
      inflight = null;
    }
  }

  function cancel() {
    if (inflight) inflight.controller.abort();
    return { ok: true };
  }

  return { options, save, updateResultState, run, cancel, close: cancel };
}
