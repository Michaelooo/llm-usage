import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildDiagnosisPrompt,
  createDiagnosisController,
  DIAGNOSIS_PRESETS,
  parseStructuredDiagnosis,
} from '../src/web/diagnosis.mjs';
import { startWebServer } from '../src/web/server.mjs';

function setup(fetchImpl) {
  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-diagnosis-'));
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, 'providers:\n  kimi:\n    enabled: true\n    api_key: virtual-key\n    base_url: https://example.invalid\n');
  return createDiagnosisController({ configPath, env: {}, fetchImpl });
}

test('默认关闭且保存设置不触发模型请求', async () => {
  let calls = 0;
  const controller = setup(async () => { calls += 1; return { ok: true, json: async () => ({ choices: [{ message: { content: 'x' } }] }) }; });
  assert.equal(controller.options().settings.enabled, false);
  await assert.rejects(controller.run({ requestId: 'a', payload: {} }), /关闭/);
  assert.equal(calls, 0);
  assert.throws(() => controller.save({ enabled: true, provider: 'missing', model: 'x' }), /有效渠道/);
  const saved = controller.save({ enabled: true, provider: 'kimi', model: 'kimi-test' });
  assert.equal(saved.settings.enabled, true);
  assert.equal(calls, 0);
});

test('取消会中止当前请求，停用后不接受新的调用', async () => {
  let aborted = false;
  const controller = setup((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
  }));
  controller.save({ enabled: true, provider: 'kimi', model: 'kimi-test' });
  const pending = controller.run({ requestId: 'cancel', payload: { sessions: 1 } });
  controller.cancel();
  await assert.rejects(pending, /取消或超时/);
  assert.equal(aborted, true);
  controller.save({ enabled: false });
  await assert.rejects(controller.run({ requestId: 'closed', payload: {} }), /关闭/);
});

test('只发送聚合数字，重复请求被拒绝且成功只调用一次', async () => {
  let calls = 0;
  let release;
  const fetchImpl = async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    assert.equal(body.messages[0].content.includes('virtual-key'), false);
    assert.equal(body.messages[0].content.includes('会话标题'), false);
    await new Promise(resolve => { release = resolve; });
    return { ok: true, json: async () => ({ choices: [{ message: { content: '建议：先处理高成本样本。' } }] }) };
  };
  const controller = setup(fetchImpl);
  controller.save({ enabled: true, provider: 'kimi', model: 'kimi-test' });
  const first = controller.run({ requestId: 'one', payload: { sessions: 3, costs: { mean: 1 }, title: '会话标题' } });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(controller.run({ requestId: 'two', payload: { sessions: 3 } }), /进行中/);
  release();
  const result = await first;
  assert.equal(calls, 1);
  assert.match(result.text, /高成本/);
});

test('提示词明确隐私边界并限制聚合数据大小', () => {
  const prompt = buildDiagnosisPrompt({ sessions: 2, costs: { mean: 1 }, cache: { share: 0.2 } });
  assert.match(prompt, /不发送标题、项目路径、会话 ID/);
  assert.match(prompt, /sessions/);
});

test('内置渠道未显式填写 base_url 时应自动识别默认端点与本地凭据，antigravity 标明不支持', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-diagnosis-providers-'));
  const grokAuth = join(dir, 'grok-auth.json');
  const codexAuth = join(dir, 'codex-auth.json');
  writeFileSync(grokAuth, JSON.stringify({
    'https://auth.x.ai::user': { key: 'grok-virtual-token', expires_at: '2099-01-01T00:00:00Z' },
  }));
  writeFileSync(codexAuth, JSON.stringify({
    tokens: { access_token: 'codex-virtual-token' },
  }));

  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, [
    'providers:',
    '  kimi:',
    '    enabled: true',
    '    api_key: "kimi-virtual-key"',
    '  glm:',
    '    enabled: true',
    '    api_key: "glm-virtual-key"',
    '  grok:',
    '    enabled: true',
    `    auth_path: "${grokAuth}"`,
    '  codex:',
    '    enabled: true',
    `    auth_path: "${codexAuth}"`,
    '  claude:',
    '    enabled: true',
    '    access_token: "sk-ant-oat-virtual"',
    '  antigravity:',
    '    enabled: true',
    '',
  ].join('\n'));

  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (url.includes('/v1/messages')) {
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({
          content: [
            { type: 'thinking', thinking: 'internal' },
            { type: 'text', text: 'Claude 诊断结果' },
          ],
        }),
      };
    }
    if (url.includes('/codex/responses')) {
      const sse = [
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"Codex "}',
        '',
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"诊断结果"}',
        '',
        'data: [DONE]',
      ].join('\n');
      return {
        ok: true,
        headers: { get: () => 'text/event-stream' },
        text: async () => sse,
      };
    }
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ choices: [{ message: { content: '诊断 OK' } }] }),
    };
  };

  const controller = createDiagnosisController({ configPath, env: {}, fetchImpl });
  const { providers } = controller.options();
  const byName = Object.fromEntries(providers.map(p => [p.name, p]));

  for (const name of ['kimi', 'glm', 'grok', 'codex', 'claude']) {
    assert.equal(byName[name]?.ready, true, `${name} 应该就绪`);
    assert.equal(byName[name]?.supported, true, `${name} 应该受支持`);
  }
  assert.equal(byName.antigravity?.supported, false, 'antigravity 不支持对话诊断');
  assert.equal(byName.antigravity?.ready, false);
  assert.match(byName.antigravity?.reason || '', /额度/);

  // 验证 kimi 默认 URL 与 Coding User-Agent
  controller.save({ enabled: true, provider: 'kimi', model: 'kimi-for-coding' });
  await controller.run({ requestId: 'req-kimi', payload: { sessions: 1 } });
  assert.equal(requests.at(-1).url, 'https://api.kimi.com/coding/v1/chat/completions');
  assert.equal(requests.at(-1).headers['User-Agent'], 'claude-code/2.1');

  // 验证 glm 默认 /v4 路径不重复拼 /v1
  controller.save({ enabled: true, provider: 'glm', model: 'glm-5' });
  await controller.run({ requestId: 'req-glm', payload: { sessions: 1 } });
  assert.equal(requests.at(-1).url, 'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions');

  // 验证 claude OAuth token 鉴权与跳过 thinking 块取文本
  controller.save({ enabled: true, provider: 'claude', model: 'claude-sonnet-4' });
  const claudeRes = await controller.run({ requestId: 'req-claude', payload: { sessions: 1 } });
  assert.equal(requests.at(-1).url, 'https://api.anthropic.com/v1/messages');
  assert.equal(requests.at(-1).headers.Authorization, 'Bearer sk-ant-oat-virtual');
  assert.equal(claudeRes.text, 'Claude 诊断结果');

  // 验证 codex Responses SSE 聚合文本
  controller.save({ enabled: true, provider: 'codex', model: 'gpt-5-codex' });
  const codexRes = await controller.run({ requestId: 'req-codex', payload: { sessions: 1 } });
  assert.equal(requests.at(-1).url, 'https://chatgpt.com/backend-api/codex/responses');
  assert.equal(codexRes.text, 'Codex 诊断结果');
});

test('HTTP 端到端链路：配置校验返回 400、保存不触发模型调用、手动诊断精确调用一次', async () => {
  let mockCalls = 0;
  const mockLlm = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      mockCalls += 1;
      const body = JSON.parse(raw || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: `模拟诊断完成（${body.model}）` } }],
      }));
    });
  });
  await new Promise(resolve => mockLlm.listen(0, '127.0.0.1', resolve));
  const mockPort = mockLlm.address().port;

  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-diagnosis-e2e-'));
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, [
    'providers:',
    '  kimi:',
    '    enabled: true',
    '    api_key: "virtual-key"',
    `    base_url: "http://127.0.0.1:${mockPort}"`,
    '  antigravity:',
    '    enabled: true',
    '',
  ].join('\n'));

  const web = await startWebServer({ configPath, env: {} });
  const headers = { 'X-Auth-Token': web.token, 'Content-Type': 'application/json' };
  const base = `http://127.0.0.1:${web.port}`;
  try {
    const optRes = await fetch(`${base}/api/efficiency/diagnosis/options`, { headers });
    assert.equal(optRes.status, 200);
    const optJson = await optRes.json();
    assert.equal(optJson.providers.find(p => p.name === 'kimi')?.ready, true);
    assert.equal(optJson.providers.find(p => p.name === 'antigravity')?.supported, false);

    // 选不支持的渠道保存应明确返回 400
    const badRes = await fetch(`${base}/api/efficiency/diagnosis/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: true, provider: 'antigravity', model: 'any' }),
    });
    assert.equal(badRes.status, 400);
    assert.equal(mockCalls, 0);

    // 有效保存不触发模型调用
    const saveRes = await fetch(`${base}/api/efficiency/diagnosis/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: true, provider: 'kimi', model: 'kimi-for-coding' }),
    });
    assert.equal(saveRes.status, 200);
    assert.equal(mockCalls, 0);

    // 手动诊断精确触发 1 次调用并返回文本
    const runRes = await fetch(`${base}/api/efficiency/diagnosis/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId: 'e2e-1', payload: { sessions: 5, costs: { mean: 2.5 } } }),
    });
    assert.equal(runRes.status, 200);
    const runJson = await runRes.json();
    assert.equal(mockCalls, 1);
    assert.match(runJson.text, /模拟诊断完成（kimi-for-coding）/);
  } finally {
    await web.close();
    await new Promise(resolve => mockLlm.close(resolve));
  }
});

test('预设与自定义系统提示词持久化到独立 diagnosis.json，重启恢复且不自动调用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-diagnosis-persist-'));
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, 'providers:\n  kimi:\n    enabled: true\n    api_key: virtual-key\n    base_url: https://example.invalid\n');

  let calls = 0;
  let capturedBody = null;
  const fetchImpl = async (_url, init) => {
    calls += 1;
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              headline: '头部会话拉高总成本',
              severity: 'high',
              summary: '前 10% 会话占总成本 84%。',
              findings: [{ title: '成本高度集中', detail: '关注项 #1 费用显著偏高', sessionRefs: [1, 99], modelRefs: ['gpt-5'] }],
              actions: [{ title: '核查上下文膨胀', detail: '优先检查 #1 会话', priority: 'high', sessionRefs: [1], modelRefs: [] }],
              verification: { target: 'P90 下降 20%', metrics: ['P90', '头部一成占比'], caveat: '需保持任务复杂度可比' },
            }),
          },
        }],
      }),
    };
  };

  const first = createDiagnosisController({ configPath, env: {}, fetchImpl });
  assert.ok(Array.isArray(DIAGNOSIS_PRESETS) && DIAGNOSIS_PRESETS.length >= 3);
  assert.equal(first.options().presets.length, DIAGNOSIS_PRESETS.length);

  const customPrompt = '只聚焦高成本会话和模型替换建议，言简意赅。';
  first.save({ enabled: true, provider: 'kimi', model: 'kimi-for-coding', preset: 'cost', systemPrompt: customPrompt });
  assert.equal(calls, 0);

  // 模拟服务重启：重新创建 controller，读取同一目录的 diagnosis.json
  const second = createDiagnosisController({ configPath, env: {}, fetchImpl });
  const restored = second.options().settings;
  assert.equal(restored.enabled, true);
  assert.equal(restored.provider, 'kimi');
  assert.equal(restored.model, 'kimi-for-coding');
  assert.equal(restored.preset, 'cost');
  assert.equal(restored.systemPrompt, customPrompt);
  assert.equal(calls, 0, '重启恢复配置绝不自动调用模型');

  const result = await second.run({
    requestId: 'structured-1',
    payload: {
      sessions: 10,
      costs: { mean: 4.1, median: 0.06, p90: 7.6 },
      attention: [
        { index: 1, client: 'codex', cost: 144.8, tokens: 134_000_000, title: '机密标题不应发送', sessionId: 'secret-id', reasons: [{ metric: 'cost', value: 144.8, baseline: 0.06 }] },
      ],
    },
  });
  assert.equal(calls, 1);
  assert.equal(capturedBody.messages[0].role, 'system');
  assert.match(capturedBody.messages[0].content, /只聚焦高成本会话/);
  assert.equal(capturedBody.messages[1].role, 'user');
  assert.equal(capturedBody.messages[1].content.includes('机密标题不应发送'), false);
  assert.equal(capturedBody.messages[1].content.includes('secret-id'), false);
  assert.match(capturedBody.messages[1].content, /"index":1/);

  assert.equal(result.format, 'structured');
  assert.equal(result.structured.headline, '头部会话拉高总成本');
  assert.equal(result.structured.severity, 'high');
  assert.deepEqual(result.structured.findings[0].sessionRefs, [1], '非法越界索引 99 应被过滤');
  assert.deepEqual(result.structured.findings[0].modelRefs, ['gpt-5']);
  assert.match(result.text, /头部会话拉高总成本/);
});

test('parseStructuredDiagnosis 支持围栏 JSON 并在纯文本时优雅降级', () => {
  const fenced = '```json\n{"headline":"缓存复用良好","severity":"low","summary":"命中稳定","findings":[],"actions":[],"verification":{"target":"维持现状","metrics":["缓存读取占比"],"caveat":""}}\n```';
  const parsed = parseStructuredDiagnosis(fenced);
  assert.equal(parsed.format, 'structured');
  assert.equal(parsed.structured.headline, '缓存复用良好');
  assert.equal(parsed.structured.severity, 'low');

  const plain = parseStructuredDiagnosis('最值得处理什么：先检查高输入会话。\n\n依据：样本不足。');
  assert.equal(plain.format, 'text');
  assert.equal(plain.structured, null);
  assert.match(plain.text, /先检查高输入会话/);
});

test('上一次诊断结果与行动勾选状态持久化，重启恢复、改配置不丢失且可手动清空', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-diagnosis-last-'));
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, 'providers:\n  kimi:\n    enabled: true\n    api_key: virtual-key\n    base_url: https://example.invalid\n');

  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              headline: '保留上次诊断结论',
              severity: 'medium',
              summary: '切换筛选后仍可对照上次结果。',
              findings: [{ title: '依据 1', detail: '说明', sessionRefs: [1], modelRefs: [] }],
              actions: [{ title: '行动 1', detail: '步骤', priority: 'high', sessionRefs: [1], modelRefs: [] }],
              verification: { target: '目标', metrics: ['P90'], caveat: '' },
            }),
          },
        }],
      }),
    };
  };

  const first = createDiagnosisController({ configPath, env: {}, fetchImpl });
  assert.equal(first.options().lastResult, null);
  first.save({ enabled: true, provider: 'kimi', model: 'kimi-for-coding' });

  const meta = {
    contextKey: '{"range":{"since":"2026-12-19","until":"2026-12-25"},"filters":{"client":"all","workspace":"all","model":"all"}}',
    contextLabel: '12-19 至 12-25 · 全部范围',
    range: { since: '2026-12-19', until: '2026-12-25' },
    filters: { client: 'all', workspace: 'all', model: 'all' },
    baseline: { rangeLabel: '12-19 至 12-25', sessions: 12, p90: '$5.00', topShare: '60.0%', cacheShare: '90.0%' },
    attentionRefs: [{ id: 'codex:s1', title: '会话 s1', client: 'codex', cost: 12.3, tokens: 10000 }],
  };
  await first.run({ requestId: 'keep-1', payload: { sessions: 12 }, meta });
  assert.equal(calls, 1);

  // 勾选第一条行动项
  const updated = first.updateResultState({ checkedActions: [0, -1, 99] });
  assert.deepEqual(updated.lastResult.checkedActions, [0]);

  // 即使修改/关闭配置，也不丢弃已有诊断结果
  first.save({ enabled: false, provider: 'kimi', model: 'kimi-for-coding' });
  assert.equal(first.options().lastResult.structured.headline, '保留上次诊断结论');

  // 模拟服务重启：新 controller 自动恢复上次结果与勾选进度，且零调用
  const second = createDiagnosisController({ configPath, env: {}, fetchImpl });
  const restored = second.options().lastResult;
  assert.equal(calls, 1);
  assert.equal(restored.structured.headline, '保留上次诊断结论');
  assert.equal(restored.contextLabel, '12-19 至 12-25 · 全部范围');
  assert.deepEqual(restored.checkedActions, [0]);
  assert.equal(restored.attentionRefs[0].id, 'codex:s1');

  // 手动清空
  const cleared = second.updateResultState({ clear: true });
  assert.equal(cleared.lastResult, null);
  const third = createDiagnosisController({ configPath, env: {}, fetchImpl });
  assert.equal(third.options().lastResult, null);
});
