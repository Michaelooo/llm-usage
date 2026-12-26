import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadStoredConfig, saveStoredConfig } from '../src/config.mjs';
import { canRunInteractiveSetup } from '../src/runtime.mjs';
import { buildSetupChoices, configureProviders, mergeProviderConfig, retainUnmanagedProviders } from '../src/setup.mjs';
import { stripAnsi } from '../src/utils.mjs';

const CLI_PATH = new URL('../bin/llm-usage.mjs', import.meta.url).pathname;
const MOCK_CLI_PATH = new URL('../test-support/run-cli-with-mocks.mjs', import.meta.url).pathname;

test('JSON 模式独立禁止交互配置', () => {
  assert.equal(canRunInteractiveSetup({ json: true }, { env: {}, stdinIsTTY: true, stdoutIsTTY: true }), false);
});

test('CI 模式独立禁止交互配置', () => {
  assert.equal(canRunInteractiveSetup({ json: false }, { env: { CI: 'true' }, stdinIsTTY: true, stdoutIsTTY: true }), false);
});

test('输入或输出为管道时独立禁止交互配置', () => {
  assert.equal(canRunInteractiveSetup({ json: false }, { env: {}, stdinIsTTY: false, stdoutIsTTY: true }), false);
  assert.equal(canRunInteractiveSetup({ json: false }, { env: {}, stdinIsTTY: true, stdoutIsTTY: false }), false);
});

test('setup 写回时保留 Codex 和 Claude 已有 access token', () => {
  assert.deepEqual(
    mergeProviderConfig({ access_token: 'codex-secret', auth_path: '/tmp/auth.json' }, true),
    { enabled: true, access_token: 'codex-secret', auth_path: '/tmp/auth.json' },
  );
  assert.deepEqual(mergeProviderConfig({ access_token: 'claude-secret' }, true), {
    enabled: true,
    access_token: 'claude-secret',
  });
});

test('env-only 的 JSON、CI 和管道模式无需交互配置文件', () => {
  const testHome = mkdtempSync(join(tmpdir(), 'llm-usage-cli-'));
  try {
    const result = spawnSync(process.execPath, [MOCK_CLI_PATH, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: testHome, CI: 'true', LLM_USAGE_KIMI_API_KEY: 'kimi-env-secret' },
      timeout: 10_000,
    });
    assert.equal(result.signal, null);
    assert.equal(result.stderr.includes('选择要启用的 provider'), false);
    assert.equal(`${result.stdout}${result.stderr}`.includes('kimi-env-secret'), false);
    assert.equal(existsSync(join(testHome, '.config/llm-usage/config.yaml')), false);
    assert.equal(JSON.parse(result.stdout)['Kimi Coding'].lines[0].percent, 10);
  } finally {
    rmSync(testHome, { recursive: true, force: true });
  }
});

test('两个 Kimi 账号各自查询各自的额度，输出按 label 区分', () => {
  const testHome = mkdtempSync(join(tmpdir(), 'llm-usage-multi-'));
  try {
    const configDir = join(testHome, '.config/llm-usage');
    const configPath = join(configDir, 'config.yaml');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath, [
      'providers:',
      '  kimi:',
      '    enabled: true',
      '    label: "Kimi 工作号"',
      '    api_key: "kimi-key-a"',
      '  kimi-2:',
      '    enabled: true',
      '    type: "kimi"',
      '    label: "Kimi 个人号"',
      '    api_key: "kimi-key-b"',
      '',
    ].join('\n'));
    const result = spawnSync(process.execPath, [MOCK_CLI_PATH, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: testHome, CI: 'true' },
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output['Kimi 工作号'].lines[0].remaining, 90);
    assert.equal(output['Kimi 个人号'].lines[0].remaining, 120);
    assert.equal(`${result.stdout}${result.stderr}`.includes('kimi-key-'), false);
  } finally {
    rmSync(testHome, { recursive: true, force: true });
  }
});

test('没有任何启用的 provider 时给出配置指引并以 1 退出', () => {
  const testHome = mkdtempSync(join(tmpdir(), 'llm-usage-empty-'));
  try {
    const result = spawnSync(process.execPath, [MOCK_CLI_PATH, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: testHome, CI: 'true' },
      timeout: 10_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--setup/);
    assert.doesNotMatch(result.stderr, /at .*\.mjs:\d+/);
  } finally {
    rmSync(testHome, { recursive: true, force: true });
  }
});

test('--setup 整份重写配置时不会丢掉手写的额外账号实例', () => {
  const existing = {
    kimi: { enabled: true, api_key: 'key-a' },
    'kimi-2': { enabled: true, type: 'kimi', label: 'Kimi B', api_key: 'key-b' },
  };
  const providers = retainUnmanagedProviders({ kimi: mergeProviderConfig(existing.kimi, true) }, existing);
  assert.deepEqual(providers['kimi-2'], existing['kimi-2']);
  assert.equal(providers.kimi.enabled, true);
  assert.equal(providers.kimi.api_key, 'key-a');
});

test('单次查询里本周进度自成一块，排在总览标题之后、模型额度之前', t => {
  const testHome = mkdtempSync(join(tmpdir(), 'llm-usage-week-'));
  t.after(() => rmSync(testHome, { recursive: true, force: true }));
  const configDir = join(testHome, '.config/llm-usage');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, 'config.yaml'),
    ['providers:', '  kimi:', '    enabled: true', '    api_key: "kimi-key-a"', ''].join('\n'),
  );

  const result = spawnSync(process.execPath, [MOCK_CLI_PATH], {
    encoding: 'utf8',
    env: { ...process.env, HOME: testHome, CI: 'true' },
    timeout: 10_000,
  });

  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.split('\n').map(stripAnsi);
  const title = lines.findIndex(line => line.includes('LLM 使用总览'));
  const week = lines.indexOf('📅 工作日进度');
  const quota = lines.indexOf('模型额度');
  assert.ok(title >= 0 && week > title + 1, `工作日进度应是总览标题之后的独立区块，实际输出：\n${result.stdout}`);
  assert.match(lines[week + 1], /^─+$/, '和其它区块一样，标题下面是分隔线');
  assert.match(lines[week + 2], /^ {2}\S+ {2}\d+% {2}周[一二三四五六日] · (?:剩 .+|周末愉快)$/);
  assert.ok(quota > week, '工作日进度排在模型额度之前');
});

test('CLI 帮助与 provider 列表只暴露 5 个公网 provider 及通用命令', () => {
  const help = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--update/);
  assert.doesNotMatch(help.stdout, /reset|快捷链接/);

  const list = spawnSync(process.execPath, [CLI_PATH, '--list-providers'], { encoding: 'utf8' });
  assert.equal(list.status, 0);
  assert.deepEqual(list.stdout.trim().split('\n'), ['kimi', 'glm', 'codex', 'claude', 'grok', 'antigravity']);
  assert.match(help.stdout, /discover/);
});

test('llm-usage discover --no-verify --json 只读扫描且输出脱敏', t => {
  const home = mkdtempSync(join(tmpdir(), 'llm-usage-oss-discover-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex/auth.json'), JSON.stringify({ tokens: { access_token: 'codex-raw-secret-xyz' } }));
  mkdirSync(join(home, '.config/opencode'), { recursive: true });
  writeFileSync(join(home, '.config/opencode/opencode.json'), JSON.stringify({
    provider: { 'zhipuai-coding-plan': { options: { apiKey: 'glm-raw-secret-987654' } } },
  }));

  const env = { HOME: home, PATH: process.env.PATH, USER: 'nonexistent-test-user-for-keychain' };
  const result = spawnSync(process.execPath, [CLI_PATH, 'discover', '--no-verify', '--json'], {
    encoding: 'utf8',
    env,
    timeout: 10_000,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(home, '.config/llm-usage/config.yaml')), false);
  assert.equal(result.stdout.includes('codex-raw-secret-xyz'), false);
  assert.equal(result.stdout.includes('glm-raw-secret-987654'), false);
  assert.equal(result.stdout.includes(home), false);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.verified, false);
  assert.ok(payload.candidates.some(c => c.type === 'codex'));
  assert.ok(payload.candidates.some(c => c.type === 'glm'));
});

test('setup 自动扫描预勾选与复用/确认逻辑', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-oss-setup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.yaml');
  saveStoredConfig({
    providers: { 'kimi-2': { type: 'kimi', enabled: true, api_key: 'keep-extra-kimi' } },
    watch: { quota_interval_sec: 45, token_interval_sec: 700 },
    update: { auto: true },
  }, configPath);

  const discovery = {
    verified: true,
    durationMs: 100,
    candidates: [
      {
        id: 'cand-glm', type: 'glm', typeName: 'GLM Coding Pro', source: '~/.config/opencode/opencode.json',
        secretMode: 'key', maskedCredential: 'glm-••••••1111', status: 'ready', preview: '5小时Token 3%',
        alreadyEnabled: false, willCreateNewInstance: false, configPatch: { api_key: 'glm-verified-key-1111' },
      },
      {
        id: 'cand-kimi', type: 'kimi', typeName: 'Kimi Coding', source: '环境变量 KIMI_API_KEY',
        secretMode: 'key', maskedCredential: 'kimi••••••2222', status: 'failed', error: 'HTTP 401',
        alreadyEnabled: false, willCreateNewInstance: false, configPatch: { api_key: 'kimi-bad-key-2222' },
      },
    ],
    configuredOnly: [],
    missing: [],
  };

  assert.equal(buildSetupChoices(null, discovery).find(c => c.value === 'glm').checked, true);
  assert.equal(buildSetupChoices({ providers: { codex: { enabled: true } } }, discovery).find(c => c.value === 'glm').checked, false);

  const passwordCalls = [];
  await configureProviders({
    configPath,
    home: dir,
    discover: async () => discovery,
    log: () => {},
    prompts: {
      checkbox: async () => ['glm', 'kimi', 'grok'],
      confirm: async () => false,
      password: async opts => { passwordCalls.push(opts.message); return 'kimi-manual-entered'; },
    },
  });

  assert.equal(passwordCalls.length, 1);
  const saved = loadStoredConfig(configPath);
  assert.equal(saved.providers.glm.api_key, 'glm-verified-key-1111');
  assert.equal(saved.providers.kimi.api_key, 'kimi-manual-entered');
  assert.equal(saved.providers.grok.enabled, true);
  assert.equal(saved.providers['kimi-2'].api_key, 'keep-extra-kimi');
});
