import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { loadStoredConfig, saveStoredConfig } from '../src/config.mjs';
import { buildTestConfig, startWebServer } from '../src/web/server.mjs';

const baseConfig = {
  providers: {
    kimi: { enabled: true, api_key: 'sk-kimi-secret-value' },
    'kimi-2': { enabled: true, type: 'kimi', api_key: 'sk-second-secret-value' },
    glm: { enabled: true, api_key: 'glm-secret', cookie: 'cookie-secret', custom: 'keep-me' },
  },
  watch: { quota_interval_sec: 60, token_interval_sec: 900 },
};

function rawRequest(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function withServer(stored, run, options = {}) {
  const configPath = join(mkdtempSync(join(tmpdir(), 'llm-usage-web-')), 'config.yaml');
  if (stored) saveStoredConfig(stored, configPath);
  const session = await startWebServer({ port: 0, configPath, env: {}, ...options });
  const call = (path, reqOptions = {}) => rawRequest(session.port, path, {
    ...reqOptions,
    headers: { 'x-auth-token': session.token, ...(reqOptions.headers || {}) },
  });
  try {
    await run({ session, configPath, call });
  } finally {
    await session.close();
  }
}

test('没有令牌的接口调用一律 401', async () => {
  await withServer(baseConfig, async ({ session }) => {
    assert.equal((await rawRequest(session.port, '/api/config')).status, 401);
    assert.equal((await rawRequest(session.port, '/')).status, 401);
    assert.equal((await rawRequest(session.port, '/config')).status, 401);
    assert.equal((await rawRequest(session.port, '/api/config', { headers: { 'x-auth-token': 'nope' } })).status, 401);
  });
});

test('带令牌的主入口返回资源分析工作台，/config 返回配置面板', async () => {
  await withServer(baseConfig, async ({ session }) => {
    const dashboard = await rawRequest(session.port, `/?t=${session.token}`);
    assert.equal(dashboard.status, 200);
    assert.match(dashboard.text, /llm-usage 资源分析/);
    assert.equal(dashboard.text.includes('sk-kimi-secret-value'), false);

    const configPage = await rawRequest(session.port, `/config?t=${session.token}`);
    assert.equal(configPage.status, 200);
    assert.match(configPage.text, /llm-usage 配置/);
    assert.equal(configPage.text.includes('sk-kimi-secret-value'), false);
  });
});

test('非回环 Host 被拒绝，挡住 DNS rebinding', async () => {
  await withServer(baseConfig, async ({ session }) => {
    const response = await rawRequest(session.port, '/api/config', {
      headers: { 'x-auth-token': session.token, host: 'attacker.example.com' },
    });
    assert.equal(response.status, 403);
  });
});

test('跨站来源的写请求被拒绝', async () => {
  await withServer(baseConfig, async ({ call }) => {
    const response = await call('/api/config', {
      method: 'POST',
      headers: { origin: 'https://evil.example.com', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 403);
  });
});

test('配置接口只返回掩码，密钥全文要单独取', async () => {
  await withServer(baseConfig, async ({ call }) => {
    const view = await call('/api/config');
    assert.equal(view.status, 200);
    assert.equal(view.text.includes('sk-kimi-secret-value'), false);
    assert.match(view.text, /sk-k••••••alue/);

    const secret = await call('/api/secret?provider=kimi&field=api_key');
    assert.deepEqual(JSON.parse(secret.text), { value: 'sk-kimi-secret-value' });
  });
});

test('非敏感字段不能走密钥接口', async () => {
  await withServer(baseConfig, async ({ call }) => {
    const response = await call('/api/secret?provider=kimi&field=missing');
    assert.equal(response.status, 400);
  });
});

test('保存会备份旧文件、写回 600 权限并保留手写字段', async () => {
  await withServer(baseConfig, async ({ call, configPath }) => {
    const response = await call('/api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providers: [
          { name: 'kimi', originalName: 'kimi', type: 'kimi', enabled: true, label: '主号', fields: { api_key: null } },
          { name: 'kimi-2', originalName: null, type: 'kimi', enabled: true, label: '小号', fields: { api_key: 'sk-second-account' } },
          { name: 'glm', originalName: 'glm', type: 'glm', enabled: true, label: '', fields: { api_key: null, cookie: null } },
        ],
        watch: { quota_interval_sec: '45', token_interval_sec: '600' },
      }),
    });

    assert.equal(response.status, 200);
    const body = JSON.parse(response.text);
    assert.equal(body.ok, true);
    assert.ok(existsSync(body.backupPath));
    assert.match(body.backupPath, /config\.yaml\.bak-\d{14}$/);
    assert.equal(statSync(configPath).mode & 0o777, 0o600);

    const saved = loadStoredConfig(configPath);
    assert.equal(saved.providers.kimi.api_key, 'sk-kimi-secret-value');
    assert.equal(saved.providers.kimi.label, '主号');
    assert.equal(saved.providers['kimi-2'].type, 'kimi');
    assert.equal(saved.providers['kimi-2'].api_key, 'sk-second-account');
    assert.equal(saved.providers.glm.custom, 'keep-me');
    assert.deepEqual(saved.watch, { quota_interval_sec: 45, token_interval_sec: 600 });
  });
});

test('非法输入返回 400 且完全不落盘', async () => {
  await withServer(baseConfig, async ({ call, configPath }) => {
    const before = readFileSync(configPath, 'utf-8');
    const response = await call('/api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providers: [{ name: 'kimi', originalName: 'kimi', type: 'kimi', enabled: true, label: '', fields: { api_key: 'sk-with#hash' } }],
        watch: { quota_interval_sec: '60', token_interval_sec: '900' },
      }),
    });
    assert.equal(response.status, 400);
    assert.match(JSON.parse(response.text).errors[0].message, /不能包含 # 或换行/);
    assert.equal(readFileSync(configPath, 'utf-8'), before);
    assert.deepEqual(readdirSync(dirname(configPath)).filter(name => name.includes('.bak-')), []);
  });
});

test('测试连接对未知类型报错，对缺少凭证如实返回失败', async () => {
  await withServer({ providers: { kimi: { enabled: true } } }, async ({ call }) => {
    const unknown = await call('/api/test', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ghost', type: 'nope', fields: {} }),
    });
    assert.equal(unknown.status, 400);

    const missingKey = await call('/api/test', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'kimi', originalName: 'kimi', type: 'kimi', fields: { api_key: null } }),
    });
    assert.equal(missingKey.status, 200);
    const body = JSON.parse(missingKey.text);
    assert.equal(body.ok, false);
    assert.match(body.error, /缺少配置/);
  });
});

test('测试连接会把盘上未改动的密钥补回来', () => {
  const merged = buildTestConfig(baseConfig, {
    name: 'kimi', originalName: 'kimi', type: 'kimi', fields: { api_key: null },
  });
  assert.equal(merged.type, 'kimi');
  assert.equal(merged.config.api_key, 'sk-kimi-secret-value');
});

test('测试连接优先用表单里刚填的新密钥', () => {
  const merged = buildTestConfig(baseConfig, {
    name: 'kimi', originalName: 'kimi', type: 'kimi', fields: { api_key: 'sk-typed-just-now' },
  });
  assert.equal(merged.config.api_key, 'sk-typed-just-now');
});

test('分析 API 复用鉴权并传递校验后的范围与刷新标记', async () => {
  const calls = [];
  let closed = false;
  const snapshot = { version: 1, range: { since: '2026-11-03', until: '2026-12-02' }, entries: [], totals: { tokens: 0 } };
  const analyticsService = {
    get: async options => { calls.push(options); return snapshot; },
    close: () => { closed = true; },
  };
  await withServer(baseConfig, async ({ session, call }) => {
    const noToken = await rawRequest(session.port, '/api/analytics?since=2026-11-03&until=2026-12-02');
    assert.equal(noToken.status, 401);
    const wrongHost = await rawRequest(session.port, '/api/analytics?since=2026-11-03&until=2026-12-02', {
      headers: { host: 'attacker.example.com', 'x-auth-token': session.token },
    });
    assert.equal(wrongHost.status, 403);

    const response = await call('/api/analytics?since=2026-11-03&until=2026-12-02&refresh=1');
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.text), snapshot);
    assert.deepEqual(calls, [{ since: '2026-11-03', until: '2026-12-02', refresh: true }]);
  }, { analyticsService });
  assert.equal(closed, true);
});

test('分析 API 对非法范围返回 400，对内部错误隐藏路径', async () => {
  const analyticsService = {
    get: async ({ since }) => {
      if (since === 'bad') {
        const error = new Error('日期必须使用 YYYY-MM-DD');
        error.code = 'INVALID_ANALYTICS_RANGE';
        throw error;
      }
      throw new Error('read failed at /Users/private/session.jsonl');
    },
    close: () => {},
  };
  await withServer(baseConfig, async ({ call }) => {
    const invalid = await call('/api/analytics?since=bad&until=2026-12-02');
    assert.equal(invalid.status, 400);
    const failed = await call('/api/analytics?since=2026-11-03&until=2026-12-02');
    assert.equal(failed.status, 500);
    assert.equal(failed.text.includes('/Users/private'), false);
    assert.equal(failed.text.includes('read failed at'), false);
  }, { analyticsService });
});

test('共享视图模块无数据可读，但仍拒绝非回环 Host', async () => {
  await withServer(baseConfig, async ({ session }) => {
    const response = await rawRequest(session.port, '/analytics-view.mjs');
    assert.equal(response.status, 200);
    assert.match(response.text, /filterAnalyticsEntries/);
    assert.equal(response.text.includes('sk-kimi-secret-value'), false);
    const wrongHost = await rawRequest(session.port, '/analytics-view.mjs', { headers: { host: 'attacker.example.com' } });
    assert.equal(wrongHost.status, 403);
  });
});

test('模型目录、连通性探测、静态资源、gzip/ETag 与 close 幂等性完整受保护', async () => {
  let analyticsCloses = 0;
  const bigEntries = Array.from({ length: 40 }, (_, i) => ({
    sessionId: `session-${i}`, client: 'claude', model: 'sonnet', provider: 'anthropic', input: i * 100, output: 50,
    cacheRead: 0, cacheWrite: 0, reasoning: 0, lastActive: 1,
  }));
  const snapshot = { version: 1, range: { since: '2026-11-03', until: '2026-12-02' }, entries: bigEntries, totals: { tokens: 1000 } };
  const analyticsService = {
    get: async () => snapshot,
    close: () => { analyticsCloses++; },
  };

  await withServer(baseConfig, async ({ session, call }) => {
    for (const assetPath of ['/ui.css', '/ui.js']) {
      const ok = await rawRequest(session.port, assetPath);
      assert.equal(ok.status, 200);
      const blocked = await rawRequest(session.port, assetPath, { headers: { host: 'evil.example.com' } });
      assert.equal(blocked.status, 403);
    }

    const modelsPage = await rawRequest(session.port, `/models?t=${session.token}`);
    assert.equal(modelsPage.status, 200);
    assert.match(modelsPage.text, /llm-usage 模型目录/);

    assert.equal((await rawRequest(session.port, '/api/models')).status, 401);
    const modelsApi = await call('/api/models?refresh=1');
    assert.equal(modelsApi.status, 200);
    const modelsData = JSON.parse(modelsApi.text);
    assert.equal(modelsData.providers[0].status, 'ok');
    assert.deepEqual(modelsData.providers[0].models, [{ id: 'kimi-for-coding', name: 'kimi-for-coding', capabilities: [] }]);

    assert.equal((await rawRequest(session.port, '/api/models/probe', { method: 'POST', body: '{}' })).status, 401);
    const wrongOrigin = await call('/api/models/probe', {
      method: 'POST',
      headers: { origin: 'https://evil.example.com', 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'kimi', model: 'kimi-for-coding' }),
    });
    assert.equal(wrongOrigin.status, 403);

    const probeRes = await call('/api/models/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targets: [{ provider: 'kimi', model: 'kimi-for-coding' }] }),
    });
    assert.equal(probeRes.status, 200);
    assert.equal(JSON.parse(probeRes.text).results[0].ok, true);

    const first = await new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port: session.port,
        path: '/api/analytics?since=2026-11-03&until=2026-12-02',
        headers: { 'x-auth-token': session.token, 'accept-encoding': 'gzip' },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(first.status, 200);
    assert.equal(first.headers['content-encoding'], 'gzip');
    assert.ok(first.headers.etag);
    assert.deepEqual(JSON.parse(gunzipSync(first.buf).toString('utf-8')), snapshot);

    const notModified = await rawRequest(session.port, '/api/analytics?since=2026-11-03&until=2026-12-02', {
      headers: { 'x-auth-token': session.token, 'if-none-match': first.headers.etag },
    });
    assert.equal(notModified.status, 304);

    await Promise.all([session.close(), session.close(), session.close()]);
    assert.equal(analyticsCloses, 1);
  }, {
    analyticsService,
    providerOverrides: {
      kimi: {
        listModels: async () => ({ data: [{ id: 'kimi-for-coding' }] }),
        probeModel: async () => ({ ok: true, status: 'ok', httpStatus: 200, latencyMs: 35, message: '连通' }),
      },
      glm: {
        listModels: async () => ({ data: [{ id: 'glm-5' }] }),
      },
    },
  });
});

test('POST /api/discover 与 /api/discover/apply 鉴权、脱敏、校验 scanId 并将选中渠道落盘备份', async t => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'llm-usage-oss-web-discover-'));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));

  mkdirSync(join(fakeHome, '.codex'), { recursive: true });
  writeFileSync(join(fakeHome, '.codex/auth.json'), JSON.stringify({
    tokens: { access_token: 'codex-web-secret-jwt-999' },
  }));
  mkdirSync(join(fakeHome, '.config/opencode'), { recursive: true });
  writeFileSync(join(fakeHome, '.config/opencode/opencode.json'), JSON.stringify({
    provider: { 'zhipuai-coding-plan': { options: { apiKey: 'glm-web-discovered-key-888' } } },
  }));

  const initialStored = {
    providers: {
      glm: { enabled: true, api_key: 'glm-existing-manual-key', label: '主力 GLM' },
      kimi: { enabled: true, api_key: 'kimi-manual-key' },
    },
    watch: { quota_interval_sec: 60, token_interval_sec: 900 },
  };

  await withServer(initialStored, async ({ session, call, configPath }) => {
    assert.equal((await rawRequest(session.port, '/api/discover', { method: 'POST', body: '{}' })).status, 401);
    const badOrigin = await call('/api/discover', {
      method: 'POST',
      headers: { origin: 'https://evil.example.com', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(badOrigin.status, 403);

    const scanRes = await call('/api/discover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ verify: true }),
    });
    assert.equal(scanRes.status, 200);
    assert.equal(scanRes.text.includes('codex-web-secret-jwt-999'), false);
    assert.equal(scanRes.text.includes('glm-web-discovered-key-888'), false);
    assert.equal(scanRes.text.includes(fakeHome), false);

    const scan = JSON.parse(scanRes.text);
    const codexCand = scan.candidates.find(c => c.type === 'codex');
    const glmCand = scan.candidates.find(c => c.type === 'glm');
    assert.equal(codexCand.status, 'ready');
    assert.equal(glmCand.suggestedName, 'glm-2');
    assert.ok(scan.configuredOnly.some(item => item.name === 'kimi'));

    assert.equal((await call('/api/discover/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scanId: 'wrong-id', ids: [codexCand.id] }),
    })).status, 400);

    const applyRes = await call('/api/discover/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scanId: scan.scanId, ids: [codexCand.id, glmCand.id] }),
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.text.includes('glm-web-discovered-key-888'), false);
    const applied = JSON.parse(applyRes.text);
    assert.equal(applied.ok, true);
    assert.ok(applied.backupPath && existsSync(applied.backupPath));

    const saved = loadStoredConfig(configPath);
    assert.equal(saved.providers.codex.enabled, true);
    assert.equal(saved.providers.codex.access_token || '', '');
    assert.equal(saved.providers.glm.api_key, 'glm-existing-manual-key');
    assert.equal(saved.providers['glm-2'].api_key, 'glm-web-discovered-key-888');
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
  }, {
    discoverOptions: { home: fakeHome, readClaudeToken: () => null },
    providerOverrides: {
      codex: { name: 'Codex', fetch: async () => ({ lines: [{ label: '5小时', percent: 12 }] }) },
      glm: { name: 'GLM Coding Pro', fetch: async () => ({ lines: [{ label: '5小时Token', percent: 8 }] }) },
    },
  });
});

test('配置页包含自动扫描入口与候选面板，内联脚本语法有效且不含 innerHTML', () => {
  const html = readFileSync(new URL('../src/web/app.html', import.meta.url), 'utf8');
  for (const id of ['scan-providers', 'discover-onboarding', 'discover-panel']) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少 #${id}`);
  }
  assert.match(html, /\/api\/discover/);
  assert.match(html, /\/api\/discover\/apply/);
  assert.equal(html.includes('innerHTML'), false);
  const scriptMatch = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  const withoutImports = scriptMatch[1].replace(/import\s*\{[\s\S]*?\}\s*from\s*'\/[^']+';/g, '');
  assert.doesNotThrow(() => new Function(withoutImports));
});
