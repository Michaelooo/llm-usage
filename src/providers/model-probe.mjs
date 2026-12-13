// 共享模型连通性探测原语：极小 token 消耗 + SSE 首包即断开，避免浪费额度或误触发图像/视频生成。
import { performance } from 'node:perf_hooks';

const NON_CHAT_PATTERN = /(?:^|[-_/])(?:image|imagine|video|audio|tts|whisper|embedding|embeddings|moderation|rerank|dall-e)(?:$|[-_/.])/i;

export function isNonChatModel(modelId) {
  return NON_CHAT_PATTERN.test(String(modelId || ''));
}

export function nonChatSkipResult(modelId) {
  return {
    ok: false,
    status: 'skipped',
    latencyMs: 0,
    httpStatus: null,
    message: `非对话模型（${modelId}），已跳过对话探测`,
  };
}

function extractErrorMessage(text, status) {
  if (!text) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(text);
    const msg = parsed?.error?.message || parsed?.message || parsed?.detail;
    if (typeof msg === 'string' && msg.trim()) {
      return `HTTP ${status}: ${msg.trim().slice(0, 180)}`;
    }
  } catch {}
  return `HTTP ${status}: ${text.replace(/\s+/g, ' ').trim().slice(0, 180)}`;
}

// 读取 SSE 流：拿到第一条非心跳有效 data 帧即确认连通并立刻 cancel，避免继续生成消耗额度
async function inspectSseFirstChunk(response) {
  if (!response.body?.getReader) {
    const text = await response.text();
    return parseSseBuffer(text);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (let reads = 0; reads < 16; reads++) {
      const { value, done } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: !done });
      const verdict = parseSseBuffer(buffer);
      if (verdict) return verdict;
      if (done) break;
    }
    if (buffer.trim()) return { ok: true, message: '连通' };
    return { ok: false, message: '服务端返回空流' };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function parseSseBuffer(buffer) {
  for (const rawLine of buffer.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) continue;
    if (line === 'data: [DONE]') return { ok: true, message: '连通' };
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        const json = JSON.parse(payload);
        if (json?.error) {
          const msg = json.error?.message || String(json.error);
          return { ok: false, message: String(msg).slice(0, 180) };
        }
        if (json?.type === 'error' || json?.type === 'response.failed') {
          const msg = json?.error?.message || json?.response?.error?.message || '上游返回失败事件';
          return { ok: false, message: String(msg).slice(0, 180) };
        }
      } catch {
        // 首包可能被 TCP 分片截断，继续读取下一块；若已有 event 行仍可等待完整 data
        continue;
      }
      return { ok: true, message: '连通' };
    }
    if (line.startsWith('event: response.created') || line.startsWith('event: message_start')) {
      return { ok: true, message: '连通' };
    }
  }
  return null;
}

function inspectJsonChatBody(text) {
  if (!text?.trim()) return { ok: false, message: '响应为空' };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, message: '响应不是有效 JSON' };
  }
  if (parsed?.error) {
    const msg = parsed.error?.message || String(parsed.error);
    return { ok: false, message: String(msg).slice(0, 180) };
  }
  const choice = parsed?.choices?.[0];
  const hasContent = typeof choice?.message?.content === 'string' && choice.message.content.trim().length > 0;
  const hasReasoning = typeof choice?.message?.reasoning_content === 'string' && choice.message.reasoning_content.trim().length > 0;
  if (hasContent || hasReasoning || parsed?.id || (Array.isArray(parsed?.choices) && parsed.choices.length > 0)) {
    return { ok: true, message: '连通' };
  }
  return { ok: false, message: '未返回有效对话响应' };
}

export async function runProbeRequest({
  url,
  headers = {},
  body,
  signal,
  dispatcher,
  stream = true,
  fetchImpl = globalThis.fetch.bind(globalThis),
}) {
  const startedAt = performance.now();
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      ...(dispatcher ? { dispatcher } : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw error;
    return {
      ok: false,
      status: 'error',
      httpStatus: null,
      latencyMs: Math.round(performance.now() - startedAt),
      message: error?.message || '网络请求失败',
    };
  }

  const latencyMs = Math.round(performance.now() - startedAt);
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    return {
      ok: false,
      status: 'error',
      httpStatus: response.status,
      latencyMs,
      message: extractErrorMessage(text, response.status),
    };
  }

  const contentType = response.headers?.get?.('content-type') || '';
  const verdict = stream && /event-stream/i.test(contentType)
    ? await inspectSseFirstChunk(response)
    : stream && !/application\/json/i.test(contentType)
      ? await inspectSseFirstChunk(response)
      : inspectJsonChatBody(await response.text().catch(() => ''));

  return {
    ok: verdict.ok,
    status: verdict.ok ? 'ok' : 'error',
    httpStatus: response.status,
    latencyMs: Math.round(performance.now() - startedAt),
    message: verdict.message,
  };
}

export async function probeOpenAiChat({
  url,
  headers,
  model,
  signal,
  dispatcher,
  stream = true,
  maxTokens = 16,
  extraBody = {},
  fetchImpl,
}) {
  if (isNonChatModel(model)) return nonChatSkipResult(model);
  return runProbeRequest({
    url,
    headers,
    body: {
      model,
      messages: [{ role: 'user', content: 'Reply OK.' }],
      max_tokens: maxTokens,
      stream,
      ...extraBody,
    },
    signal,
    dispatcher,
    stream,
    fetchImpl,
  });
}

export async function probeOpenAiResponses({
  url,
  headers,
  model,
  signal,
  dispatcher,
  extraBody = {},
  fetchImpl,
}) {
  if (isNonChatModel(model)) return nonChatSkipResult(model);
  return runProbeRequest({
    url,
    headers,
    body: {
      model,
      input: [{ role: 'user', content: 'Reply OK.' }],
      stream: true,
      ...extraBody,
    },
    signal,
    dispatcher,
    stream: true,
    fetchImpl,
  });
}

export async function probeAnthropicMessages({
  url,
  headers,
  model,
  signal,
  dispatcher,
  fetchImpl,
}) {
  if (isNonChatModel(model)) return nonChatSkipResult(model);
  return runProbeRequest({
    url,
    headers,
    body: {
      model,
      max_tokens: 16,
      stream: true,
      messages: [{ role: 'user', content: 'Reply OK.' }],
    },
    signal,
    dispatcher,
    stream: true,
    fetchImpl,
  });
}
