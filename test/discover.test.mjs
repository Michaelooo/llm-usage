import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildDefaultConfig, resolveConfig } from '../src/config.mjs';
import { readAccessToken, readAccessTokenWithSource } from '../src/providers/claude.mjs';
import {
  applyDiscoveredCandidates,
  discoverProviders,
  formatDisplayPath,
  formatQuotaPreview,
  parseJsonc,
  parseSimpleToml,
  redactDiscoveryMessage,
  toPublicCandidate,
} from '../src/discover.mjs';

function makeTempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'llm-usage-discover-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function writeFile(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
  return full;
}

function makeMockProviders(overrides = {}) {
  const base = {
    kimi: {
      name: 'Kimi Coding',
      async fetch() {
        return {
          lines: [{ label: '周限额', used: 12, limit: 100, unit: '次', percent: 12, remaining: 88 }],
        };
      },
    },
    glm: {
      name: 'GLM Coding Pro',
      async fetch() {
        return {
          lines: [{ label: '5小时Token', percent: 8 }, { label: '月度 MCP', used: 5, limit: 4000, unit: '次', percent: 0.1 }],
        };
      },
    },
    codex: {
      name: 'Codex',
      async fetch() {
        return {
          meta: '重置券 0',
          lines: [{ label: '5小时', percent: 12 }, { label: '周限额', percent: 34 }],
        };
      },
    },
    claude: {
      name: 'Claude Code',
      async fetch() {
        return { lines: [{ label: '5小时', percent: 25 }] };
      },
    },
    grok: {
      name: 'Grok',
      async fetch() {
        return { lines: [{ label: '周额度', unit: '%', percent: 40, remaining: 60 }] };
      },
    },
    antigravity: {
      name: 'Antigravity',
      async fetch() {
        return { meta: 'agy CLI', lines: [{ label: 'Gemini 5小时', unit: '%', percent: 20, remaining: 80 }] };
      },
    },
  };
  return { ...base, ...overrides };
}

test('claude readAccessTokenWithSource: 优先返回 Keychain 来源，失败时回退到 .credentials.json', t => {
  const dir = makeTempHome(t);
  const credFile = join(dir, '.credentials.json');
  writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat-file-token' } }));

  const keychainHit = readAccessTokenWithSource(
    () => JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat-keychain-token' } }),
    'tester',
    credFile,
  );
  assert.deepEqual(keychainHit, { token: 'sk-ant-oat-keychain-token', source: 'keychain' });

  const fileFallback = readAccessTokenWithSource(
    () => { throw new Error('not in keychain'); },
    'tester',
    credFile,
  );
  assert.deepEqual(fileFallback, { token: 'sk-ant-oat-file-token', source: 'file', path: credFile });

  const missing = readAccessTokenWithSource(
    () => { throw new Error('not in keychain'); },
    'tester',
    join(dir, 'nonexistent.json'),
  );
  assert.equal(missing, null);

  assert.equal(
    readAccessToken(() => JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat-compat' } }), 'tester'),
    'sk-ant-oat-compat',
  );
});

test('parseJsonc: 支持单行/块注释与尾逗号，不破坏字符串里的 URL 和引号转义', () => {
  const parsed = parseJsonc(`{
    // OpenCode 配置
    "provider": {
      "zhipuai-coding-plan": {
        /* 块注释 */
        "options": {
          "baseURL": "https://open.bigmodel.cn/api/coding/paas/v4", // 行尾注释
          "apiKey": "key-with-\\"quote\\"-and-//slash",
        },
      },
    },
  }`);
  assert.equal(parsed.provider['zhipuai-coding-plan'].options.baseURL, 'https://open.bigmodel.cn/api/coding/paas/v4');
  assert.equal(parsed.provider['zhipuai-coding-plan'].options.apiKey, 'key-with-"quote"-and-//slash');
});

test('parseSimpleToml: 解析标准表头与单双引号字符串，保留引号内的 # 号', () => {
  const parsed = parseSimpleToml(`
# 顶层注释
model_provider = "glm"

[providers.kimi]
type = "kimi"
base_url = "https://api.kimi.com/coding/v1" # 注释
api_key = 'sk-kimi-single-quote'

[model_providers."glm-prod"]
base_url = "https://open.bigmodel.cn/api/coding/paas/v4"
env_key = "MY_GLM_KEY"
note = "keep # hash inside quotes"
`);
  assert.equal(parsed.root.model_provider, 'glm');
  assert.equal(parsed.sections.length, 2);
  assert.deepEqual(parsed.sections[0].path, ['providers', 'kimi']);
  assert.equal(parsed.sections[0].values.api_key, 'sk-kimi-single-quote');
  assert.deepEqual(parsed.sections[1].path, ['model_providers', 'glm-prod']);
  assert.equal(parsed.sections[1].values.env_key, 'MY_GLM_KEY');
  assert.equal(parsed.sections[1].values.note, 'keep # hash inside quotes');
});

test('扫描 3 类公网原生凭据源：不复制密钥且脱敏 DTO 零泄露', async t => {
  const home = makeTempHome(t);
  writeFile(home, '.codex/auth.json', JSON.stringify({ tokens: { access_token: 'codex-native-jwt-123456' } }));
  writeFile(home, '.grok/auth.json', JSON.stringify({
    'https://auth.x.ai::super': { key: 'grok-native-token-123456', expires_at: new Date(Date.now() + 3600_000).toISOString() },
  }));
  writeFile(home, '.local/bin/agy', '#!/bin/sh\n');

  const result = await discoverProviders({
    home,
    env: {},
    stored: buildDefaultConfig(),
    providers: makeMockProviders(),
    readClaudeToken: () => ({ token: 'sk-ant-oat-keychain-999999', source: 'keychain' }),
    verify: true,
  });

  const byType = Object.fromEntries(result.publicCandidates.map(item => [item.type, item]));
  assert.equal(byType.claude.status, 'ready');
  assert.equal(byType.claude.secretMode, 'native');
  assert.equal(byType.claude.alreadyEnabled, false);
  assert.equal(byType.codex.status, 'ready');
  assert.equal(byType.codex.source, '~/.codex/auth.json');
  assert.equal(byType.codex.preview, '5小时 12% · 周限额 34%');
  assert.equal(byType.grok.status, 'ready');

  assert.equal(byType.antigravity.status, 'ready');
  assert.equal(byType.antigravity.secretMode, 'native');
  assert.equal(byType.antigravity.source, '~/.local/bin/agy');

  const serialized = JSON.stringify(result.publicCandidates);
  assert.equal(serialized.includes('codex-native-jwt-123456'), false);
  assert.equal(serialized.includes('grok-native-token-123456'), false);
  assert.equal(serialized.includes('sk-ant-oat-keychain-999999'), false);
  assert.equal(serialized.includes(home), false);
});

test('扫描官方 AI 编程工具配置与环境变量：精确域名匹配、解析 {env:VAR}、排除不兼容及国际版 Z.AI', async t => {
  const home = makeTempHome(t);

  writeFile(home, '.claude/settings.json', JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'Bearer glm-from-claude-settings',
    },
  }));
  writeFile(home, '.claude/settings.local.json', JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      ANTHROPIC_API_KEY: 'sk-ant-api03-should-ignore',
    },
  }));
  writeFile(home, '.kimi/config.toml', `
[providers.kimi-for-coding]
type = "kimi"
base_url = "https://api.kimi.com/coding/v1"
api_key = "sk-kimi-from-toml-1234"
`);
  writeFile(home, '.config/opencode/opencode.jsonc', `{
    // official OpenCode config
    "provider": {
      "zhipuai-coding-plan": {
        "options": { "apiKey": "{env:MY_OPENCODE_GLM_KEY}" },
      },
      "zai-coding-plan": {
        "options": { "apiKey": "zai-intl-must-ignore", "baseURL": "https://api.z.ai/api/coding/paas/v4" },
      },
      "kimi-for-coding": {
        "options": { "apiKey": "{env:MISSING_KIMI_VAR}" },
      },
    },
  }`);
  writeFile(home, '.codex/config.toml', `
[model_providers.glm-codex]
base_url = "https://open.bigmodel.cn/api/coding/paas/v4"
env_key = "CODEX_GLM_ENV"
`);

  const result = await discoverProviders({
    home,
    env: {
      MY_OPENCODE_GLM_KEY: 'glm-opencode-secret-9999',
      CODEX_GLM_ENV: 'glm-codex-secret-8888',
      Z_AI_API_KEY: 'zai-env-must-ignore',
      OPENAI_BASE_URL: 'https://proxy.example.com/v1',
      OPENAI_API_KEY: 'sk-unknown-proxy-ignore',
    },
    stored: null,
    providers: makeMockProviders(),
    readClaudeToken: () => null,
    verify: false,
  });

  const keys = result.candidates.map(c => ({ type: c.type, source: c.source, key: c.configPatch?.api_key }));
  assert.equal(keys.length, 4);
  assert.ok(keys.some(k => k.type === 'glm' && k.key === 'glm-from-claude-settings' && k.source === '~/.claude/settings.json'));
  assert.ok(keys.some(k => k.type === 'kimi' && k.key === 'sk-kimi-from-toml-1234'));
  assert.ok(keys.some(k => k.type === 'glm' && k.key === 'glm-opencode-secret-9999'));
  assert.ok(keys.some(k => k.type === 'glm' && k.key === 'glm-codex-secret-8888'));
  assert.equal(keys.some(k => String(k.key).includes('zai') || String(k.key).includes('should-ignore')), false);
});

test('跳过含 YAML 不安全字符和损坏文件，去重优先级与冲突实例分配及 configuredOnly / missing 正确', async t => {
  const home = makeTempHome(t);
  writeFile(home, '.claude/settings.json', '{ broken json');
  writeFile(home, '.local/share/opencode/auth.json', JSON.stringify({
    'zhipuai-coding-plan': { type: 'api', key: 'bad#key-with-hash' },
    'kimi-for-coding': { type: 'api', key: 'kimi-same-key-env-dup' },
  }));
  writeFile(home, '.config/opencode/opencode.json', JSON.stringify({
    provider: { 'zhipuai-coding-plan': { options: { apiKey: 'glm-new-different-key' } } },
  }));

  const stored = {
    providers: {
      glm: { enabled: true, api_key: 'glm-existing-key', label: '主 GLM' },
      'glm-2': { type: 'glm', enabled: false, api_key: 'glm-second-existing' },
      grok: { enabled: true, auth_path: '/custom/grok.json' },
    },
  };

  const result = await discoverProviders({
    home,
    env: {
      LLM_USAGE_KIMI_API_KEY: 'kimi-same-key-env-dup',
      GLM_API_KEY: 'glm-existing-key',
      ZHIPU_API_KEY: 'bad\nkey-newline',
    },
    stored,
    providers: makeMockProviders(),
    readClaudeToken: () => null,
    verify: false,
  });

  const kimiCandidates = result.publicCandidates.filter(c => c.type === 'kimi');
  assert.equal(kimiCandidates.length, 1);
  assert.equal(kimiCandidates[0].secretMode, 'env');
  assert.equal(kimiCandidates[0].alreadyEnabled, true);

  const glmNew = result.publicCandidates.find(c => c.type === 'glm' && !c.alreadyEnabled);
  assert.equal(glmNew.willCreateNewInstance, true);
  assert.equal(glmNew.suggestedName, 'glm-3');

  assert.deepEqual(result.configuredOnly, [{ name: 'grok', type: 'grok', typeName: 'Grok' }]);
  assert.equal(result.missing.some(m => m.type === 'grok'), false);
  assert.equal(result.missing.some(m => m.type === 'claude'), true);
});

test('联网验活：拒绝空窗口误判、单点超时不阻塞其余渠道、AbortSignal 中止及错误脱敏', async t => {
  const home = makeTempHome(t);
  writeFile(home, '.codex/auth.json', JSON.stringify({ tokens: { access_token: 'codex-jwt-ok' } }));
  writeFile(home, '.grok/auth.json', JSON.stringify({ 'https://auth.x.ai::super': { key: 'grok-slow-token' } }));

  const providers = makeMockProviders({
    glm: { name: 'GLM Coding Pro', async fetch() { return { lines: [] }; } },
    kimi: { name: 'Kimi Coding', async fetch() { return { lines: [{ label: '周限额', used: 0, limit: 0, unit: '次', percent: 0 }] }; } },
    codex: {
      name: 'Codex',
      async fetch() {
        await new Promise(resolve => setTimeout(resolve, 10));
        return { lines: [{ label: '5小时', percent: 5 }] };
      },
    },
    grok: {
      name: 'Grok',
      async fetch() {
        await new Promise(resolve => setTimeout(resolve, 400));
        return { lines: [{ label: '周额度', unit: '%', percent: 1 }] };
      },
    },
  });

  const result = await discoverProviders({
    home,
    env: { ZHIPU_API_KEY: 'glm-no-plan-9999', KIMI_API_KEY: 'kimi-zero-8888' },
    stored: null,
    providers,
    readClaudeToken: () => null,
    verify: true,
    verifyTimeoutMs: 80,
  });

  const byType = Object.fromEntries(result.publicCandidates.map(c => [c.type, c]));
  assert.equal(byType.codex.status, 'ready');
  assert.equal(byType.glm.status, 'failed');
  assert.equal(byType.kimi.status, 'failed');
  assert.equal(byType.grok.status, 'failed');
  assert.match(byType.grok.error, /超时/);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 25);
  await assert.rejects(
    () => discoverProviders({
      home,
      env: {},
      stored: null,
      providers,
      readClaudeToken: () => null,
      verify: true,
      signal: controller.signal,
    }),
    err => err.name === 'AbortError',
  );
});

test('applyDiscoveredCandidates: 原生类不写密钥、LLM_USAGE_* 不落盘、Key 类保护原配置并生成合法结构', async t => {
  const home = makeTempHome(t);
  writeFile(home, '.codex/auth.json', JSON.stringify({ tokens: { access_token: 'codex-jwt-no-copy' } }));
  writeFile(home, '.config/opencode/opencode.json', JSON.stringify({
    provider: { 'zhipuai-coding-plan': { options: { apiKey: 'glm-second-key-abcd' } } },
  }));

  const stored = {
    providers: {
      glm: { enabled: true, api_key: 'glm-primary-key-1234', label: '主力 GLM' },
      'kimi-custom': { type: 'kimi', enabled: true, api_key: 'kimi-custom-keep' },
    },
    watch: { quota_interval_sec: 30, token_interval_sec: 600 },
    update: { auto: true },
  };

  const result = await discoverProviders({
    home,
    env: { LLM_USAGE_KIMI_API_KEY: 'kimi-env-do-not-persist' },
    stored,
    providers: makeMockProviders(),
    readClaudeToken: () => ({ token: 'claude-oauth-no-copy', source: 'keychain' }),
    verify: false,
  });

  const { nextStored, applied, skippedEnv } = applyDiscoveredCandidates(stored, result.candidates);
  assert.equal(nextStored.providers.glm.api_key, 'glm-primary-key-1234');
  assert.equal(nextStored.providers['kimi-custom'].api_key, 'kimi-custom-keep');
  assert.equal(nextStored.providers.claude.enabled, true);
  assert.equal(nextStored.providers.claude.access_token || '', '');
  assert.equal(nextStored.providers.codex.enabled, true);
  assert.equal(nextStored.providers.codex.access_token || '', '');
  assert.equal(nextStored.providers['glm-2'].type, 'glm');
  assert.equal(nextStored.providers['glm-2'].api_key, 'glm-second-key-abcd');
  assert.ok(applied.some(a => a.name === 'glm-2' && a.createdInstance === true));
  assert.equal(skippedEnv.length, 1);
  assert.equal(skippedEnv[0].type, 'kimi');
  assert.doesNotThrow(() => resolveConfig(nextStored, {}));
});

test('辅助格式化与脱敏工具行为正确', () => {
  assert.equal(formatQuotaPreview({ lines: [{ label: '5小时', percent: 12.4 }] }), '5小时 12%');
  assert.equal(formatDisplayPath('/Users/alice/.codex/auth.json', '/Users/alice'), '~/.codex/auth.json');
  assert.equal(redactDiscoveryMessage('err /Users/alice/foo sk-secret123456', ['sk-secret123456'], '/Users/alice'), 'err ~/foo ***');
  assert.equal(toPublicCandidate({
    id: 'c1', type: 'glm', typeName: 'GLM', source: 'x', sourceKind: 'env', secretMode: 'key',
    maskedCredential: '1234••••••5678', status: 'ready', alreadyConfigured: false, alreadyEnabled: false,
    configuredName: null, suggestedName: 'glm', willCreateNewInstance: false, preview: 'ok',
    error: null, elapsedMs: 10, configPatch: { api_key: 'raw-secret' }, rawSecrets: ['raw-secret'],
  }).configPatch, undefined);
});
