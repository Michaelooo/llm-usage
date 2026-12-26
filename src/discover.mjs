// 本机官方 Provider 凭据自动扫描与并发验活引擎。
// 严格仅扫描各家官方 CLI、官方工具文档定义的标准配置及标准环境变量，
// 不依赖原生插件，不复制原生 OAuth 密钥，也不把环境变量密钥落盘。
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDefaultConfig,
  CONFIG_PATH,
  DEFAULT_PROVIDERS,
  ENV_CONFIG,
  loadStoredConfig,
  resolveProviderType,
} from './config.mjs';
import { readAccessTokenWithSource } from './providers/claude.mjs';
import { parseGrokAuth } from './providers/grok.mjs';
import { resolveAgyBinary } from './providers/antigravity.mjs';
import { PROVIDERS } from './providers/index.mjs';
import { fmtNumber, fmtUsd, oneLine, readCodexToken, redactSecrets } from './utils.mjs';
import { maskSecret } from './web/schema.mjs';

const DEFAULT_VERIFY_TIMEOUT_MS = 8_000;
const DEFAULT_VERIFY_CONCURRENCY = 6;
const UNSAFE_YAML_VALUE = /[#\n\r\0]/;
const UNRESOLVED_PLACEHOLDER = /^(\{env:[^}]+\}|\$\{[^}]+\})$/i;

const OFFICIAL_DOMAINS = {
  'api.kimi.com': 'kimi',
  'open.bigmodel.cn': 'glm',
};

const OPENCODE_PROVIDER_IDS = {
  'zhipuai-coding-plan': 'glm',
  zhipuai: 'glm',
  'kimi-for-coding': 'kimi',
};

const VENDOR_ENVS = [
  ['KIMI_API_KEY', 'kimi'],
  ['ZHIPU_API_KEY', 'glm'],
  ['ZHIPUAI_API_KEY', 'glm'],
  ['GLM_API_KEY', 'glm'],
];

const NATIVE_PROVIDER_TYPES = new Set(['claude', 'codex', 'grok', 'antigravity']);

const MISSING_HINTS = {
  claude: '登录 Claude Code 后自动识别 macOS Keychain / ~/.claude/.credentials.json',
  codex: '运行 codex 登录生成 ~/.codex/auth.json 后可自动发现',
  grok: '运行 grok login 生成 ~/.grok/auth.json 后可自动发现',
  kimi: '配置 Kimi CLI（~/.kimi/config.toml）、OpenCode 或手动填写 API Key',
  glm: '在 Claude Code / OpenCode 配置 BigModel Coding Plan 或手动填写 API Key',
  antigravity: '安装并登录 Antigravity CLI（运行 agy login）后可自动发现',
};

// ── 轻量纯 JS 解析器（JSONC / 简单 TOML）────────────────────────

// 剥离引号外的 //、/* */ 注释及尾逗号，用于读取官方 opencode.jsonc
export function parseJsonc(text) {
  const input = String(text ?? '');
  let cleaned = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];

    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    cleaned += ch;
    i += 1;
  }

  let out = '';
  inString = false;
  escaped = false;
  for (let j = 0; j < cleaned.length; j += 1) {
    const ch = cleaned[j];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < cleaned.length && /\s/.test(cleaned[k])) k += 1;
      if (cleaned[k] === '}' || cleaned[k] === ']') continue;
    }
    out += ch;
  }

  return JSON.parse(out);
}

function stripTomlComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseTomlHeaderPath(rawHeader) {
  const parts = [];
  let i = 0;
  const s = rawHeader.trim();
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '.')) i += 1;
    if (i >= s.length) break;
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let token = '';
      let escaped = false;
      while (i < s.length) {
        const c = s[i];
        i += 1;
        if (quote === '"' && escaped) {
          token += c;
          escaped = false;
          continue;
        }
        if (quote === '"' && c === '\\') {
          escaped = true;
          continue;
        }
        if (c === quote) break;
        token += c;
      }
      parts.push(token);
    } else {
      let token = '';
      while (i < s.length && s[i] !== '.') {
        token += s[i];
        i += 1;
      }
      if (token.trim()) parts.push(token.trim());
    }
  }
  return parts;
}

function parseTomlStringValue(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return null;
}

// 仅解析官方 CLI 配置所需的 [table] 表头与单行 string 键值；复杂/非法行静默忽略
export function parseSimpleToml(text) {
  const root = {};
  const sections = [];
  let current = root;

  for (const rawLine of String(text ?? '').split('\n')) {
    const line = stripTomlComment(rawLine.replace(/\r$/, '')).trim();
    if (!line) continue;

    if (line.startsWith('[') && !line.startsWith('[[') && line.endsWith(']')) {
      const path = parseTomlHeaderPath(line.slice(1, -1));
      if (path.length > 0) {
        const values = {};
        sections.push({ path, values });
        current = values;
      }
      continue;
    }

    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const rawKey = line.slice(0, eq).trim();
    const key = (rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"))
      ? rawKey.slice(1, -1)
      : rawKey;
    if (!key) continue;
    const value = parseTomlStringValue(line.slice(eq + 1));
    if (value !== null) current[key] = value;
  }

  return { root, sections };
}

// ── 路径与凭据净化工具 ──────────────────────────────────────────

export function formatDisplayPath(filePath, home = homedir()) {
  if (!filePath || typeof filePath !== 'string') return '';
  const cleanHome = String(home || '').replace(/\/$/, '');
  if (cleanHome && (filePath === cleanHome || filePath.startsWith(`${cleanHome}/`))) {
    return `~${filePath.slice(cleanHome.length)}`;
  }
  return filePath;
}

export function redactDiscoveryMessage(message, secrets = [], home = homedir()) {
  let out = redactSecrets(oneLine(message ?? ''), secrets);
  const cleanHome = String(home || '').replace(/\/$/, '');
  if (cleanHome) {
    out = out.split(cleanHome).join('~');
  }
  return out.replace(/\/(?:Users|home)\/[A-Za-z0-9._-]+/g, '~');
}

function cleanSecretValue(raw, env = {}) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (!value) return null;

  // 支持 OpenCode 官方 {env:VAR_NAME} 语法
  const envMatch = value.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (envMatch) {
    const resolved = env[envMatch[1]];
    if (typeof resolved !== 'string' || !resolved.trim()) return null;
    value = resolved.trim();
  }

  if (UNRESOLVED_PLACEHOLDER.test(value)) return null;
  value = value.replace(/^Bearer\s+/i, '').trim();
  if (!value || UNSAFE_YAML_VALUE.test(value)) return null;
  return value;
}

function matchOfficialDomain(rawUrl, providers) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  const type = OFFICIAL_DOMAINS[host] || null;
  return type && Object.hasOwn(providers, type) ? type : null;
}

function safeReadJson(filePath, { jsonc = false } = {}) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const text = readFileSync(filePath, 'utf8');
    return jsonc ? parseJsonc(text) : JSON.parse(text);
  } catch {
    return null;
  }
}

function safeReadToml(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return parseSimpleToml(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function normalizePathForCompare(p, home) {
  if (!p) return '';
  const expanded = String(p).startsWith('~/') ? join(home, String(p).slice(2)) : String(p);
  return resolve(expanded);
}

// ── 额度预览格式化 ──────────────────────────────────────────────

function formatLinePreview(line) {
  if (!line || typeof line !== 'object') return '';
  const label = line.label || '';
  if (line.unit === 'USD' && Number.isFinite(line.remaining) && Number.isFinite(line.limit)) {
    return `${label} 剩余 ${fmtUsd(line.remaining)} / ${fmtUsd(line.limit)}`.trim();
  }
  if (Number.isFinite(line.used) && Number.isFinite(line.limit) && line.limit > 0) {
    const unit = line.unit ? (line.unit === 'USD' ? '' : `${line.unit === '次' ? '次' : ` ${line.unit}`}`) : '';
    const usedText = line.unit === 'USD' ? fmtUsd(line.used) : fmtNumber(line.used);
    const limitText = line.unit === 'USD' ? fmtUsd(line.limit) : fmtNumber(line.limit);
    return `${label} ${usedText}/${limitText}${unit}`.trim();
  }
  if (Number.isFinite(line.percent)) {
    return `${label} ${Math.round(line.percent)}%`.trim();
  }
  return label;
}

export function formatQuotaPreview(result) {
  const lines = Array.isArray(result?.lines) ? result.lines : [];
  const parts = lines.slice(0, 2).map(formatLinePreview).filter(Boolean);
  if (parts.length > 0) return parts.join(' · ');
  if (typeof result?.meta === 'string' && result.meta.trim()) return result.meta.trim();
  return '连接正常';
}

// ── Stage 1：本地官方凭据收集 ────────────────────────────────────

function collectLocalCandidates({ home, env, providers, readClaudeToken }) {
  const raw = [];
  const add = candidate => {
    if (!candidate || !Object.hasOwn(providers, candidate.type)) return;
    raw.push(candidate);
  };

  // 1) LLM_USAGE_* 环境变量（最高优先级，已运行时生效，绝不落盘密钥）
  for (const [type, fields] of Object.entries(ENV_CONFIG)) {
    if (!Object.hasOwn(providers, type)) continue;
    for (const [fieldKey, def] of Object.entries(fields)) {
      if (!def.enablesProvider || !def.sensitive) continue;
      const value = cleanSecretValue(env[def.name], env);
      if (!value) continue;
      const verifyConfig = { ...DEFAULT_PROVIDERS[type], [fieldKey]: value };
      if (type === 'glm' && env.LLM_USAGE_GLM_COOKIE?.trim()) {
        verifyConfig.cookie = env.LLM_USAGE_GLM_COOKIE.trim();
      }
      add({
        priority: 10,
        type,
        source: `环境变量 ${def.name}`,
        sourceKind: 'env',
        secretMode: 'env',
        maskedCredential: maskSecret(value),
        dedupKey: `${type}:secret:${value}`,
        verifyConfig,
        configPatch: null,
        rawSecrets: [value, ...(verifyConfig.cookie ? [verifyConfig.cookie] : [])],
      });
    }
  }

  // 2) 原生本机凭据源（不复制密钥到 config.yaml）
  if (Object.hasOwn(providers, 'claude')) {
    const hit = readClaudeToken();
    if (hit?.token) {
      const source = hit.source === 'keychain'
        ? 'macOS Keychain (Claude Code)'
        : formatDisplayPath(hit.path || join(home, '.claude/.credentials.json'), home);
      add({
        priority: 20,
        type: 'claude',
        source,
        sourceKind: 'native',
        secretMode: 'native',
        maskedCredential: '本地 OAuth 凭据',
        dedupKey: 'claude:native:default',
        verifyConfig: { access_token: hit.token },
        configPatch: {},
        rawSecrets: [hit.token],
      });
    }
  }

  if (Object.hasOwn(providers, 'codex')) {
    const codexHome = env.CODEX_HOME?.trim() || join(home, '.codex');
    const authPath = env.LLM_USAGE_CODEX_AUTH_PATH?.trim() || join(codexHome, 'auth.json');
    let token = null;
    try {
      if (existsSync(authPath)) token = readCodexToken(authPath);
    } catch {}
    if (typeof token === 'string' && token.trim()) {
      const envOverride = Boolean(env.LLM_USAGE_CODEX_AUTH_PATH?.trim());
      add({
        priority: 20,
        type: 'codex',
        source: envOverride ? `${formatDisplayPath(authPath, home)} (LLM_USAGE_CODEX_AUTH_PATH)` : formatDisplayPath(authPath, home),
        sourceKind: 'native',
        secretMode: envOverride ? 'env' : 'native',
        maskedCredential: '本地 OAuth 凭据',
        dedupKey: `codex:native:${normalizePathForCompare(authPath, home)}`,
        verifyConfig: { auth_path: authPath },
        configPatch: envOverride ? null : { auth_path: authPath },
        rawSecrets: [token.trim()],
      });
    }
  }

  if (Object.hasOwn(providers, 'grok')) {
    const authPath = env.LLM_USAGE_GROK_AUTH_PATH?.trim() || join(home, '.grok/auth.json');
    if (existsSync(authPath)) {
      try {
        const parsed = parseGrokAuth(readFileSync(authPath, 'utf8'));
        if (parsed.token && (parsed.status === 'valid' || parsed.status === 'expired')) {
          const envOverride = Boolean(env.LLM_USAGE_GROK_AUTH_PATH?.trim());
          add({
            priority: 20,
            type: 'grok',
            source: envOverride ? `${formatDisplayPath(authPath, home)} (LLM_USAGE_GROK_AUTH_PATH)` : formatDisplayPath(authPath, home),
            sourceKind: 'native',
            secretMode: envOverride ? 'env' : 'native',
            maskedCredential: '本地 OAuth 凭据',
            dedupKey: `grok:native:${normalizePathForCompare(authPath, home)}`,
            verifyConfig: { auth_path: authPath },
            configPatch: envOverride ? null : { auth_path: authPath },
            localWarning: parsed.status === 'expired' ? parsed.message : null,
            rawSecrets: [parsed.token],
          });
        }
      } catch {}
    }
  }

  if (Object.hasOwn(providers, 'antigravity')) {
    const envOverride = Boolean(env.LLM_USAGE_ANTIGRAVITY_CLI_PATH?.trim());
    const cliPath = env.LLM_USAGE_ANTIGRAVITY_CLI_PATH?.trim() || 'agy';
    const resolved = resolveAgyBinary(cliPath, { home, env });
    if (resolved) {
      add({
        priority: 20,
        type: 'antigravity',
        source: envOverride ? `${formatDisplayPath(resolved, home)} (LLM_USAGE_ANTIGRAVITY_CLI_PATH)` : formatDisplayPath(resolved, home),
        sourceKind: 'native',
        secretMode: envOverride ? 'env' : 'native',
        maskedCredential: '官方 agy CLI',
        dedupKey: `antigravity:native:${normalizePathForCompare(resolved, home)}`,
        verifyConfig: { cli_path: resolved, min_interval_sec: 300 },
        configPatch: envOverride ? null : { cli_path: cliPath, min_interval_sec: 300 },
        rawSecrets: [],
      });
    }
  }

  // 3) 官方 AI 编程工具配置文件（纯 JS 只读解析）
  // 3a. Claude Code settings.json & settings.local.json
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  for (const filename of ['settings.json', 'settings.local.json']) {
    const filePath = join(claudeDir, filename);
    const data = safeReadJson(filePath);
    const settingsEnv = data?.env && typeof data.env === 'object' ? data.env : null;
    if (!settingsEnv) continue;
    const type = matchOfficialDomain(settingsEnv.ANTHROPIC_BASE_URL, providers);
    const key = cleanSecretValue(settingsEnv.ANTHROPIC_AUTH_TOKEN || settingsEnv.ANTHROPIC_API_KEY, env);
    if (type && key) {
      add({
        priority: 30,
        type,
        source: formatDisplayPath(filePath, home),
        sourceKind: 'tool_config',
        secretMode: 'key',
        maskedCredential: maskSecret(key),
        dedupKey: `${type}:secret:${key}`,
        verifyConfig: { ...DEFAULT_PROVIDERS[type], api_key: key },
        configPatch: { api_key: key },
        labelHint: 'Claude Code',
        rawSecrets: [key],
      });
    }
  }

  // 3b. Kimi CLI (~/.kimi/config.toml)
  if (Object.hasOwn(providers, 'kimi')) {
    const kimiDir = env.KIMI_SHARE_DIR?.trim() || join(home, '.kimi');
    const kimiTomlPath = join(kimiDir, 'config.toml');
    const toml = safeReadToml(kimiTomlPath);
    if (toml) {
      for (const section of toml.sections) {
        if (section.path[0] !== 'providers' || section.path.length < 2) continue;
        const key = cleanSecretValue(section.values.api_key, env);
        if (!key) continue;
        const domainType = matchOfficialDomain(section.values.base_url, providers);
        const typeField = String(section.values.type || '').toLowerCase();
        const isKimiType = typeField === 'kimi' || typeField === 'kimi_coding' || typeField === 'kimi-coding';
        if (domainType === 'kimi' || (!section.values.base_url && isKimiType)) {
          const sectionName = section.path.slice(1).join('.');
          add({
            priority: 30,
            type: 'kimi',
            source: `${formatDisplayPath(kimiTomlPath, home)} (${sectionName})`,
            sourceKind: 'tool_config',
            secretMode: 'key',
            maskedCredential: maskSecret(key),
            dedupKey: `kimi:secret:${key}`,
            verifyConfig: { api_key: key },
            configPatch: { api_key: key },
            labelHint: 'Kimi CLI',
            rawSecrets: [key],
          });
        }
      }
    }
  }

  // 3c. OpenCode (~/.config/opencode/opencode.json[c] & ~/.local/share/opencode/auth.json)
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, '.local/share');
  for (const [filename, jsonc] of [['opencode.json', false], ['opencode.jsonc', true]]) {
    const filePath = join(xdgConfig, 'opencode', filename);
    const data = safeReadJson(filePath, { jsonc });
    const providerMap = data?.provider && typeof data.provider === 'object' ? data.provider : null;
    if (!providerMap) continue;
    for (const [providerId, def] of Object.entries(providerMap)) {
      const options = def?.options && typeof def.options === 'object' ? def.options : null;
      if (!options) continue;
      const type = matchOfficialDomain(options.baseURL, providers)
        || (Object.hasOwn(OPENCODE_PROVIDER_IDS, providerId) && Object.hasOwn(providers, OPENCODE_PROVIDER_IDS[providerId])
          ? OPENCODE_PROVIDER_IDS[providerId]
          : null);
      if (!type) continue;
      const key = cleanSecretValue(options.apiKey, env);
      if (!key) continue;
      add({
        priority: 30,
        type,
        source: `${formatDisplayPath(filePath, home)} (${providerId})`,
        sourceKind: 'tool_config',
        secretMode: 'key',
        maskedCredential: maskSecret(key),
        dedupKey: `${type}:secret:${key}`,
        verifyConfig: { ...DEFAULT_PROVIDERS[type], api_key: key },
        configPatch: { api_key: key },
        labelHint: 'OpenCode',
        rawSecrets: [key],
      });
    }
  }

  const openCodeAuthPath = join(xdgData, 'opencode', 'auth.json');
  const openCodeAuth = safeReadJson(openCodeAuthPath);
  if (openCodeAuth && typeof openCodeAuth === 'object' && !Array.isArray(openCodeAuth)) {
    for (const [providerId, entry] of Object.entries(openCodeAuth)) {
      if (!Object.hasOwn(OPENCODE_PROVIDER_IDS, providerId)) continue;
      const type = OPENCODE_PROVIDER_IDS[providerId];
      if (!Object.hasOwn(providers, type)) continue;
      if (entry?.type !== 'api') continue;
      const key = cleanSecretValue(entry.key, env);
      if (!key) continue;
      add({
        priority: 30,
        type,
        source: `${formatDisplayPath(openCodeAuthPath, home)} (${providerId})`,
        sourceKind: 'tool_config',
        secretMode: 'key',
        maskedCredential: maskSecret(key),
        dedupKey: `${type}:secret:${key}`,
        verifyConfig: { ...DEFAULT_PROVIDERS[type], api_key: key },
        configPatch: { api_key: key },
        labelHint: 'OpenCode',
        rawSecrets: [key],
      });
    }
  }

  // 3d. Codex CLI (~/.codex/config.toml)
  const codexDir = env.CODEX_HOME?.trim() || join(home, '.codex');
  const codexTomlPath = join(codexDir, 'config.toml');
  const codexToml = safeReadToml(codexTomlPath);
  if (codexToml) {
    for (const section of codexToml.sections) {
      if (section.path[0] !== 'model_providers' || section.path.length < 2) continue;
      const type = matchOfficialDomain(section.values.base_url, providers);
      if (!type) continue;
      const envKeyName = section.values.env_key?.trim();
      const rawKey = (envKeyName && env[envKeyName]) || section.values.api_key || '';
      const key = cleanSecretValue(rawKey, env);
      if (!key) continue;
      const sectionName = section.path.slice(1).join('.');
      add({
        priority: 30,
        type,
        source: `${formatDisplayPath(codexTomlPath, home)} (${sectionName})`,
        sourceKind: 'tool_config',
        secretMode: 'key',
        maskedCredential: maskSecret(key),
        dedupKey: `${type}:secret:${key}`,
        verifyConfig: { ...DEFAULT_PROVIDERS[type], api_key: key },
        configPatch: { api_key: key },
        labelHint: 'Codex CLI',
        rawSecrets: [key],
      });
    }
  }

  // 4) 标准非 LLM_USAGE_* 环境变量
  const anthropicType = matchOfficialDomain(env.ANTHROPIC_BASE_URL, providers);
  const anthropicKey = cleanSecretValue(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY, env);
  if (anthropicType && anthropicKey) {
    const varName = env.ANTHROPIC_AUTH_TOKEN ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY';
    add({
      priority: 40,
      type: anthropicType,
      source: `环境变量 ${varName} + ANTHROPIC_BASE_URL`,
      sourceKind: 'env',
      secretMode: 'key',
      maskedCredential: maskSecret(anthropicKey),
      dedupKey: `${anthropicType}:secret:${anthropicKey}`,
      verifyConfig: { ...DEFAULT_PROVIDERS[anthropicType], api_key: anthropicKey },
      configPatch: { api_key: anthropicKey },
      labelHint: 'Env',
      rawSecrets: [anthropicKey],
    });
  }

  const openaiType = matchOfficialDomain(env.OPENAI_BASE_URL, providers);
  const openaiKey = cleanSecretValue(env.OPENAI_API_KEY, env);
  if (openaiType && openaiKey) {
    add({
      priority: 40,
      type: openaiType,
      source: '环境变量 OPENAI_API_KEY + OPENAI_BASE_URL',
      sourceKind: 'env',
      secretMode: 'key',
      maskedCredential: maskSecret(openaiKey),
      dedupKey: `${openaiType}:secret:${openaiKey}`,
      verifyConfig: { ...DEFAULT_PROVIDERS[openaiType], api_key: openaiKey },
      configPatch: { api_key: openaiKey },
      labelHint: 'Env',
      rawSecrets: [openaiKey],
    });
  }

  for (const [varName, type] of VENDOR_ENVS) {
    if (!Object.hasOwn(providers, type)) continue;
    const key = cleanSecretValue(env[varName], env);
    if (!key) continue;
    add({
      priority: 40,
      type,
      source: `环境变量 ${varName}`,
      sourceKind: 'env',
      secretMode: 'key',
      maskedCredential: maskSecret(key),
      dedupKey: `${type}:secret:${key}`,
      verifyConfig: { ...DEFAULT_PROVIDERS[type], api_key: key },
      configPatch: { api_key: key },
      labelHint: varName,
      rawSecrets: [key],
    });
  }

  return raw;
}

// ── 去重与既有配置比对 ──────────────────────────────────────────

function deduplicateCandidates(rawCandidates) {
  const sorted = [...rawCandidates].sort((a, b) => a.priority - b.priority);
  const seen = new Set();
  const envOverriddenNativeTypes = new Set();
  const deduped = [];

  for (const item of sorted) {
    if (seen.has(item.dedupKey)) continue;
    if (item.secretMode === 'env' && NATIVE_PROVIDER_TYPES.has(item.type)) {
      envOverriddenNativeTypes.add(item.type);
    } else if (item.secretMode === 'native' && envOverriddenNativeTypes.has(item.type)) {
      continue;
    }
    seen.add(item.dedupKey);
    deduped.push(item);
  }
  return deduped;
}

function nextInstanceName(existingNames, type) {
  let suffix = 2;
  while (existingNames.has(`${type}-${suffix}`)) suffix += 1;
  return `${type}-${suffix}`;
}

function matchesNativeEntry(type, candidate, entry, home) {
  if (type === 'codex' || type === 'grok') {
    const defaultPath = type === 'codex' ? join(home, '.codex/auth.json') : join(home, '.grok/auth.json');
    const a = normalizePathForCompare(candidate.verifyConfig?.auth_path || defaultPath, home);
    const b = normalizePathForCompare(entry.auth_path || defaultPath, home);
    return a === b;
  }
  if (type === 'antigravity') {
    const a = normalizePathForCompare(candidate.verifyConfig?.cli_path || 'agy', home);
    const bRaw = (entry.cli_path || 'agy').trim();
    if (bRaw === 'agy') return a.endsWith('/agy') || a === 'agy';
    return a === normalizePathForCompare(bRaw, home);
  }
  return true;
}

function annotateWithExistingConfig(candidates, stored, providers, home) {
  const storedProviders = stored?.providers || {};
  const takenNames = new Set(Object.keys(storedProviders));
  const builtinKeysInUse = new Set();

  for (const [name, entry] of Object.entries(storedProviders)) {
    const type = resolveProviderType(name, entry);
    if (name === type && typeof entry?.api_key === 'string' && entry.api_key.trim()) {
      builtinKeysInUse.add(type);
    }
  }

  return candidates.map((candidate, index) => {
    const type = candidate.type;
    const typeName = providers[type]?.name || type;

    if (candidate.secretMode === 'env') {
      return {
        ...candidate,
        id: `cand-${index + 1}`,
        typeName,
        alreadyConfigured: true,
        alreadyEnabled: true,
        configuredName: type,
        suggestedName: type,
        willCreateNewInstance: false,
      };
    }

    if (candidate.secretMode === 'native') {
      let matchedEnabledName = null;
      for (const [name, entry] of Object.entries(storedProviders)) {
        if (resolveProviderType(name, entry) !== type) continue;
        if (entry?.enabled === true && matchesNativeEntry(type, candidate, entry, home)) {
          matchedEnabledName = name;
          break;
        }
      }
      return {
        ...candidate,
        id: `cand-${index + 1}`,
        typeName,
        alreadyConfigured: Boolean(matchedEnabledName),
        alreadyEnabled: Boolean(matchedEnabledName),
        configuredName: matchedEnabledName,
        suggestedName: matchedEnabledName || type,
        willCreateNewInstance: false,
      };
    }

    const key = candidate.configPatch?.api_key || '';
    let matchedName = null;
    let matchedEnabled = false;
    for (const [name, entry] of Object.entries(storedProviders)) {
      if (resolveProviderType(name, entry) !== type) continue;
      if (entry?.api_key === key) {
        matchedName = name;
        matchedEnabled = entry.enabled === true;
        if (matchedEnabled) break;
      }
    }

    if (matchedName) {
      return {
        ...candidate,
        id: `cand-${index + 1}`,
        typeName,
        alreadyConfigured: true,
        alreadyEnabled: matchedEnabled,
        configuredName: matchedName,
        suggestedName: matchedName,
        willCreateNewInstance: false,
      };
    }

    const willCreateNewInstance = builtinKeysInUse.has(type);
    const suggestedName = willCreateNewInstance ? nextInstanceName(takenNames, type) : type;
    if (willCreateNewInstance) takenNames.add(suggestedName);
    else builtinKeysInUse.add(type);

    return {
      ...candidate,
      id: `cand-${index + 1}`,
      typeName,
      alreadyConfigured: false,
      alreadyEnabled: false,
      configuredName: null,
      suggestedName,
      willCreateNewInstance,
    };
  });
}

// ── Stage 2：并发短超时联网验活 ──────────────────────────────────

function validateQuotaResult(type, result) {
  const lines = Array.isArray(result?.lines) ? result.lines : [];
  if (lines.length === 0) {
    throw new Error('接口未返回可用额度窗口（该凭据可能未开通对应套餐）');
  }
  if (type === 'kimi' && !lines.some(line => Number(line?.limit) > 0)) {
    throw new Error('接口未返回可用额度窗口（该 Key 可能未开通 Kimi Coding 套餐）');
  }
}

function runWithTimeoutAndAbort(fn, timeoutMs, signal) {
  if (signal?.aborted) {
    const err = new Error('扫描已取消');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (cb, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      cb(value);
    };
    const onAbort = () => {
      const err = new Error('扫描已取消');
      err.name = 'AbortError';
      finish(rejectPromise, err);
    };
    const timer = setTimeout(() => {
      finish(rejectPromise, new Error(`请求超时（${timeoutMs}ms）`));
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    Promise.resolve()
      .then(fn)
      .then(val => finish(resolvePromise, val), err => finish(rejectPromise, err));
  });
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  };
  const count = Math.min(Math.max(1, concurrency), Math.max(1, items.length));
  await Promise.all(Array.from({ length: count }, runWorker));
  return results;
}

// ── 公开 API ────────────────────────────────────────────────────

export function toPublicCandidate(candidate) {
  return {
    id: candidate.id,
    type: candidate.type,
    typeName: candidate.typeName,
    source: candidate.source,
    sourceKind: candidate.sourceKind,
    secretMode: candidate.secretMode,
    maskedCredential: candidate.maskedCredential,
    status: candidate.status,
    alreadyConfigured: candidate.alreadyConfigured,
    alreadyEnabled: candidate.alreadyEnabled,
    configuredName: candidate.configuredName,
    suggestedName: candidate.suggestedName,
    willCreateNewInstance: candidate.willCreateNewInstance,
    preview: candidate.preview || '',
    error: candidate.error || null,
    elapsedMs: candidate.elapsedMs ?? null,
  };
}

export async function discoverProviders({
  home = homedir(),
  env = process.env,
  configPath = CONFIG_PATH,
  stored = undefined,
  providers = PROVIDERS,
  readClaudeToken = () => readAccessTokenWithSource(undefined, undefined, join(home, '.claude/.credentials.json')),
  verify = true,
  verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  concurrency = DEFAULT_VERIFY_CONCURRENCY,
  signal = null,
} = {}) {
  const startedAt = Date.now();
  const effectiveStored = stored === undefined ? loadStoredConfig(configPath) : stored;

  const rawCandidates = collectLocalCandidates({ home, env, providers, readClaudeToken });
  const annotated = annotateWithExistingConfig(
    deduplicateCandidates(rawCandidates),
    effectiveStored,
    providers,
    home,
  );

  const allSecrets = [
    ...annotated.flatMap(item => item.rawSecrets || []),
    ...Object.values(effectiveStored?.providers || {}).flatMap(p =>
      [p?.api_key, p?.access_token, p?.cookie].filter(v => typeof v === 'string' && v.length > 0),
    ),
  ];

  let verifiedCandidates;
  if (!verify) {
    verifiedCandidates = annotated.map(item => ({
      ...item,
      status: 'unverified',
      preview: '',
      error: item.localWarning ? redactDiscoveryMessage(item.localWarning, allSecrets, home) : null,
      elapsedMs: null,
    }));
  } else {
    verifiedCandidates = await mapWithConcurrency(annotated, concurrency, async item => {
      const t0 = Date.now();
      const provider = providers[item.type];
      try {
        const result = await runWithTimeoutAndAbort(
          () => provider.fetch(item.verifyConfig),
          verifyTimeoutMs,
          signal,
        );
        validateQuotaResult(item.type, result);
        return {
          ...item,
          status: 'ready',
          preview: formatQuotaPreview(result),
          error: null,
          elapsedMs: Date.now() - t0,
        };
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        return {
          ...item,
          status: 'failed',
          preview: '',
          error: redactDiscoveryMessage(error?.message || String(error), allSecrets, home),
          elapsedMs: Date.now() - t0,
        };
      }
    });
  }

  const matchedConfiguredNames = new Set(
    verifiedCandidates.filter(c => c.alreadyEnabled && c.configuredName).map(c => c.configuredName),
  );
  const discoveredTypes = new Set(verifiedCandidates.map(c => c.type));
  const enabledTypesInConfig = new Set();
  const configuredOnly = [];

  for (const [name, entry] of Object.entries(effectiveStored?.providers || {})) {
    if (entry?.enabled !== true) continue;
    const type = resolveProviderType(name, entry);
    if (!Object.hasOwn(providers, type)) continue;
    enabledTypesInConfig.add(type);
    if (!matchedConfiguredNames.has(name)) {
      configuredOnly.push({
        name,
        type,
        typeName: entry.label || providers[type]?.name || type,
      });
    }
  }

  const missing = Object.keys(providers)
    .filter(type => !discoveredTypes.has(type) && !enabledTypesInConfig.has(type))
    .map(type => ({
      type,
      typeName: providers[type]?.name || type,
      hint: MISSING_HINTS[type] || '可在下方卡片手动配置',
    }));

  const publicCandidates = verifiedCandidates.map(toPublicCandidate);
  return {
    scannedAt: Date.now(),
    verified: Boolean(verify),
    durationMs: Date.now() - startedAt,
    candidates: verifiedCandidates,
    publicCandidates,
    configuredOnly,
    missing,
  };
}

export function applyDiscoveredCandidates(stored, selectedCandidates = []) {
  const base = stored
    ? {
        ...stored,
        providers: Object.fromEntries(
          Object.entries(stored.providers || {}).map(([name, cfg]) => [name, { ...cfg }]),
        ),
      }
    : buildDefaultConfig();

  const nextProviders = base.providers;
  const takenNames = new Set(Object.keys(nextProviders));
  const applied = [];
  const skippedEnv = [];

  for (const candidate of selectedCandidates) {
    if (!candidate) continue;
    if (candidate.secretMode === 'env') {
      skippedEnv.push({
        id: candidate.id,
        type: candidate.type,
        typeName: candidate.typeName,
        source: candidate.source,
      });
      continue;
    }

    const type = candidate.type;
    const defaultTemplate = DEFAULT_PROVIDERS[type] ? { ...DEFAULT_PROVIDERS[type] } : {};

    if (candidate.secretMode === 'native') {
      const targetName = candidate.configuredName && nextProviders[candidate.configuredName]
        ? candidate.configuredName
        : type;
      const existing = nextProviders[targetName] || defaultTemplate;
      nextProviders[targetName] = {
        ...defaultTemplate,
        ...existing,
        ...(candidate.configPatch || {}),
        enabled: true,
      };
      applied.push({
        id: candidate.id,
        name: targetName,
        type,
        typeName: candidate.typeName,
        createdInstance: false,
        source: candidate.source,
      });
      continue;
    }

    const key = candidate.configPatch?.api_key;
    if (!key) continue;

    let sameKeyName = null;
    for (const [name, entry] of Object.entries(nextProviders)) {
      if (resolveProviderType(name, entry) === type && entry?.api_key === key) {
        sameKeyName = name;
        break;
      }
    }

    if (sameKeyName) {
      nextProviders[sameKeyName] = {
        ...defaultTemplate,
        ...nextProviders[sameKeyName],
        enabled: true,
        api_key: key,
      };
      applied.push({
        id: candidate.id,
        name: sameKeyName,
        type,
        typeName: candidate.typeName,
        createdInstance: false,
        source: candidate.source,
      });
      continue;
    }

    const builtinEntry = nextProviders[type];
    const builtinHasDifferentKey = typeof builtinEntry?.api_key === 'string' && builtinEntry.api_key.trim() !== '';

    if (!builtinHasDifferentKey) {
      nextProviders[type] = {
        ...defaultTemplate,
        ...(builtinEntry || {}),
        enabled: true,
        api_key: key,
      };
      takenNames.add(type);
      applied.push({
        id: candidate.id,
        name: type,
        type,
        typeName: candidate.typeName,
        createdInstance: false,
        source: candidate.source,
      });
      continue;
    }

    const instanceName = nextInstanceName(takenNames, type);
    takenNames.add(instanceName);
    const extraEntry = {
      ...defaultTemplate,
      type,
      enabled: true,
      api_key: key,
    };
    if (candidate.labelHint) {
      extraEntry.label = `${candidate.typeName} (${candidate.labelHint})`;
    }
    nextProviders[instanceName] = extraEntry;
    applied.push({
      id: candidate.id,
      name: instanceName,
      type,
      typeName: candidate.typeName,
      createdInstance: true,
      source: candidate.source,
    });
  }

  return { nextStored: base, applied, skippedEnv };
}
