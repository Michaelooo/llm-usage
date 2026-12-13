import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { saveStoredConfig } from '../src/config.mjs';
import { createModelDirectoryService } from '../src/web/models.mjs';

function configFile(providers) {
  const path = join(mkdtempSync(join(tmpdir(), 'llm-usage-models-')), 'config.yaml');
  saveStoredConfig({ providers }, path);
  return path;
}

function analytics(entries = []) {
  return {
    calls: [],
    async get(range) {
      this.calls.push(range);
      return {
        range: { since: range.since, until: range.until },
        entries,
      };
    },
    close() {},
  };
}

function providerResolver(type, providers) {
  return providers[type] || null;
}

test('模型目录按 (type, base_url) 渠道去重，同渠道多账号首号失败自动回退次号，不同地址保留独立渠道', async () => {
  const calls = [];
  const configPath = configFile({
    'kimi-a': { type: 'kimi', enabled: true, api_key: 'key-a', label: 'Kimi A' },
    'kimi-b': { type: 'kimi', enabled: true, api_key: 'key-b', label: 'Kimi B' },
    'kimi-proxy': { type: 'kimi', enabled: true, api_key: 'key-proxy', base_url: 'https://proxy.example.com', label: 'Kimi Proxy' },
    codex: { enabled: true },
    glm: { enabled: true, api_key: 'secret-glm-key' },
  });
  const providers = {
    kimi: {
      name: 'Kimi Coding',
      listModels: async config => {
        calls.push(config.api_key);
        if (config.api_key === 'key-a') throw new Error('primary key-a temporary 502');
        return { models: [{ id: 'z' }, { id: 'a' }, { id: 'z', name: 'duplicate' }] };
      },
      probeModel: async () => ({ ok: true, status: 'ok', latencyMs: 120, message: '连通' }),
    },
    codex: {},
    glm: {
      listModels: async () => { throw new Error('failed secret-glm-key /Users/private/glm'); },
    },
  };
  const service = createModelDirectoryService({
    configPath,
    env: {},
    providerResolver: type => providerResolver(type, providers),
    analyticsService: analytics(),
    now: () => new Date(2026, 11, 12, 12).getTime(),
    timeoutMs: 200,
  });
  const result = await service.get();

  assert.deepEqual(calls.sort(), ['key-a', 'key-b', 'key-proxy']);
  assert.deepEqual(
    result.providers.map(item => [item.name, item.label, item.accountCount, item.status]),
    [
      ['kimi-a', 'Kimi Coding', 2, 'ok'],
      ['kimi-proxy', 'Kimi Proxy', 1, 'ok'],
      ['glm', 'GLM Coding Pro', 1, 'error'],
      ['codex', 'Codex', 1, 'unsupported'],
    ],
  );
  assert.deepEqual(result.providers[0].models, [
    { id: 'a', name: 'a', capabilities: [] },
    { id: 'z', name: 'z', capabilities: [] },
  ]);
  assert.equal(result.providers[0].probeSupported, true);
  assert.equal(result.providers[3].probeSupported, false);

  const failed = result.providers.find(item => item.status === 'error');
  assert.equal(failed.error.includes('secret-glm-key'), false);
  assert.equal(failed.error.includes('/Users/private'), false);
  await service.close();
});

test('同渠道多账号首号成功时不重复请求次号', async () => {
  const calls = [];
  const configPath = configFile({
    kimi: { enabled: true, api_key: 'key-1', label: '主号' },
    'kimi-2': { type: 'kimi', enabled: true, api_key: 'key-2', label: '副号' },
  });
  const service = createModelDirectoryService({
    configPath,
    env: {},
    providerResolver: () => ({
      name: 'Kimi Coding',
      listModels: async config => {
        calls.push(config.api_key);
        return { models: [{ id: 'kimi-for-coding' }] };
      },
    }),
    analyticsService: analytics(),
  });
  const result = await service.get();
  assert.deepEqual(calls, ['key-1']);
  assert.equal(result.providers.length, 1);
  assert.equal(result.providers[0].label, 'Kimi Coding');
  assert.deepEqual(result.providers[0].accounts, ['kimi', 'kimi-2']);
  await service.close();
});

test('模型目录同轮请求 single-flight，refresh 强制开启新一轮', async () => {
  let calls = 0;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const configPath = configFile({ kimi: { enabled: true, api_key: 'key' } });
  const service = createModelDirectoryService({
    configPath,
    env: {},
    providerResolver: () => ({ listModels: async () => { calls++; await pending; return { models: [] }; } }),
    analyticsService: analytics(),
    timeoutMs: 1_000,
  });
  const first = service.get();
  const second = service.get();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  release();
  await Promise.all([first, second]);
  const third = service.get({ refresh: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  await service.close();
  await third;
});

test('关闭模型目录服务会中止超时查询并拒绝新请求', async () => {
  const configPath = configFile({ kimi: { enabled: true, api_key: 'key' } });
  const service = createModelDirectoryService({
    configPath,
    env: {},
    providerResolver: () => ({ listModels: async (_config, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }) }),
    analyticsService: analytics(),
    timeoutMs: 1_000,
  });
  const pending = service.get();
  await service.close();
  await assert.rejects(pending, /中止|关闭/);
  await assert.rejects(service.get(), /关闭/);
});

test('模型目录按指定实例筛选并拒绝未知或禁用实例', async () => {
  const configPath = configFile({
    kimi: { enabled: true, api_key: 'key-a' },
    disabled: { type: 'kimi', enabled: false, api_key: 'key-b' },
  });
  const service = createModelDirectoryService({
    configPath,
    env: {},
    providerResolver: () => ({ listModels: async config => ({ models: [{ id: config.api_key }] }) }),
    analyticsService: analytics(),
  });
  const only = await service.get({ provider: 'kimi' });
  assert.deepEqual(only.providers.map(item => item.name), ['kimi']);
  await assert.rejects(service.get({ provider: 'missing' }), error => error.code === 'INVALID_PROVIDER');
  await assert.rejects(service.get({ provider: 'disabled' }), error => error.code === 'INVALID_PROVIDER');
  await service.close();
});

test('模型目录在 TTL 内命中缓存且配置变更时自动失效，不缓存失败结果', async () => {
  let calls = 0;
  let shouldFail = false;
  let clock = new Date(2026, 11, 12, 12).getTime();
  const configPath = configFile({ kimi: { enabled: true, api_key: 'key-1' } });
  const service = createModelDirectoryService({
    configPath,
    env: {},
    now: () => clock,
    ttlMs: 60_000,
    providerResolver: () => ({
      listModels: async () => {
        calls++;
        if (shouldFail) throw new Error('upstream down');
        return { models: [{ id: `m-${calls}` }] };
      },
    }),
    analyticsService: analytics(),
  });

  const first = await service.get();
  const second = await service.get();
  assert.equal(calls, 1, 'TTL 内重复查询应命中缓存');
  assert.equal(second, first);

  writeFileSync(configPath, '', 'utf8');
  saveStoredConfig({ providers: { kimi: { enabled: true, api_key: 'key-2-longer' } } }, configPath);
  const afterConfigEdit = await service.get();
  assert.equal(calls, 2);
  assert.equal(afterConfigEdit.providers[0].models[0].id, 'm-2');

  clock += 61_000;
  shouldFail = true;
  const errored = await service.get();
  assert.equal(errored.providers[0].status, 'error');
  shouldFail = false;
  const recovered = await service.get();
  assert.equal(recovered.providers[0].status, 'ok');
  assert.equal(calls, 4);
  await service.close();
});

test('模型连通性探测支持单个与批量、脱敏报错、不支持渠道及非法参数校验', async () => {
  const configPath = configFile({
    kimi: { enabled: true, api_key: 'sk-top-secret' },
    codex: { enabled: true },
  });
  const service = createModelDirectoryService({
    configPath,
    env: {},
    probeTimeoutMs: 500,
    providerResolver: type => {
      if (type === 'kimi') {
        return {
          probeModel: async (_config, modelId) => {
            if (modelId === 'good-model') return { ok: true, status: 'ok', httpStatus: 200, latencyMs: 88, message: '连通' };
            if (modelId === 'img-model') return { ok: false, status: 'skipped', httpStatus: null, latencyMs: 0, message: '非对话模型' };
            throw new Error('fail sk-top-secret at /Users/private/x');
          },
        };
      }
      return {};
    },
    analyticsService: analytics(),
  });

  const batch = await service.probe({
    targets: [
      { provider: 'kimi', model: 'good-model' },
      { provider: 'kimi', model: 'bad-model' },
      { provider: 'kimi', model: 'img-model' },
      { provider: 'codex', model: 'any' },
      { provider: 'ghost', model: 'any' },
    ],
  });
  assert.equal(batch.results.length, 5);
  assert.equal(batch.results[0].ok, true);
  assert.equal(batch.results[0].latencyMs, 88);
  assert.equal(batch.results[1].ok, false);
  assert.equal(batch.results[1].message.includes('sk-top-secret'), false);
  assert.equal(batch.results[1].message.includes('/Users/private'), false);
  assert.equal(batch.results[2].status, 'skipped');
  assert.equal(batch.results[3].status, 'unsupported');
  assert.equal(batch.results[4].status, 'error');

  await assert.rejects(service.probe({ targets: [] }), error => error.code === 'INVALID_PROBE_TARGET');
  await service.close();
});
