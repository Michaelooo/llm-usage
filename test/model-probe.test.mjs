import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  isNonChatModel,
  probeOpenAiChat,
  probeOpenAiResponses,
  probeAnthropicMessages,
} from '../src/providers/model-probe.mjs';
import kimi from '../src/providers/kimi.mjs';
import glm from '../src/providers/glm.mjs';
import grok from '../src/providers/grok.mjs';
import codex from '../src/providers/codex.mjs';
import claude from '../src/providers/claude.mjs';

function sseResponse(chunks) {
  let i = 0;
  let cancelled = false;
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          async read() {
            if (i >= chunks.length) return { value: undefined, done: true };
            return { value: new TextEncoder().encode(chunks[i++]), done: false };
          },
          async cancel() { cancelled = true; },
        };
      },
    },
    get cancelled() { return cancelled; },
  };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() { return JSON.stringify(body); },
    async json() { return body; },
  };
}

test('非对话模型识别自动跳过图像与视频生成模型', () => {
  assert.equal(isNonChatModel('gpt-image-1'), true);
  assert.equal(isNonChatModel('grok-imagine-video-1.5'), true);
  assert.equal(isNonChatModel('text-embedding-3-large'), true);
  assert.equal(isNonChatModel('gpt-5'), false);
  assert.equal(isNonChatModel('kimi-for-coding'), false);
});

test('probeOpenAiChat 在 SSE 首包即确认连通并取消流，也兼容 reasoning_content 与 400 报错', async () => {
  const sse = sseResponse([': keepalive\n\n', 'data: {"id":"1","choices":[{"delta":{"content":"OK"}}]}\n\n', 'data: [DONE]\n\n']);
  const okRes = await probeOpenAiChat({
    url: 'https://example.com/v1/chat/completions',
    headers: {},
    model: 'kimi-for-coding',
    fetchImpl: async () => sse,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 'ok');
  assert.equal(sse.cancelled, true, '收到首包后应立即取消流，避免继续生成');

  const reasoningRes = await probeOpenAiChat({
    url: 'https://example.com/v1/chat/completions',
    headers: {},
    model: 'glm-5',
    stream: false,
    fetchImpl: async () => jsonResponse({
      choices: [{ message: { content: '', reasoning_content: 'thinking...' } }],
    }),
  });
  assert.equal(reasoningRes.ok, true);

  const errRes = await probeOpenAiChat({
    url: 'https://example.com/v1/chat/completions',
    headers: {},
    model: 'unknown-model',
    fetchImpl: async () => jsonResponse({ error: { message: 'model_not_found' } }, 400),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.httpStatus, 400);
  assert.match(errRes.message, /model_not_found/);

  const skipped = await probeOpenAiChat({
    url: 'https://example.com/v1/chat/completions',
    headers: {},
    model: 'gpt-image-1',
    fetchImpl: async () => assert.fail('非对话模型不应发起网络请求'),
  });
  assert.equal(skipped.status, 'skipped');
});

test('probeOpenAiResponses 与 probeAnthropicMessages 正确识别 SSE 连通与错误事件', async () => {
  const codexOk = await probeOpenAiResponses({
    url: 'https://example.com/codex/responses',
    headers: {},
    model: 'gpt-5-codex',
    fetchImpl: async () => sseResponse(['event: response.created\ndata: {"type":"response.created"}\n\n']),
  });
  assert.equal(codexOk.ok, true);

  const claudeErr = await probeAnthropicMessages({
    url: 'https://example.com/v1/messages',
    headers: {},
    model: 'claude-sonnet',
    fetchImpl: async () => sseResponse(['data: {"type":"error","error":{"message":"model_not_found"}}\n\n']),
  });
  assert.equal(claudeErr.ok, false);
  assert.match(claudeErr.message, /model_not_found/);
});

test('全部 5 个公开渠道均已注册 listModels 与 probeModel', async () => {
  for (const provider of [kimi, glm, grok, codex, claude]) {
    assert.equal(typeof provider.listModels, 'function', `${provider.name} 应实现 listModels`);
    assert.equal(typeof provider.probeModel, 'function', `${provider.name} 应实现 probeModel`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-grok-probe-'));
  const grokAuth = join(dir, 'grok-auth.json');
  writeFileSync(grokAuth, JSON.stringify({ 'https://auth.x.ai::user': { key: 'grok-key' } }));
  const grokSkip = await grok.probeModel({ auth_path: grokAuth }, 'grok-imagine-video-1.5', {
    fetchImpl: async () => assert.fail('视频模型不应发请求'),
  });
  assert.equal(grokSkip.status, 'skipped');
});
