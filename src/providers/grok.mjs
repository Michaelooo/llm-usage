import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fetchJson, proxyDispatcher } from '../utils.mjs';
import { isNonChatModel, nonChatSkipResult, probeOpenAiChat } from './model-probe.mjs';

const XAI_API_BASE = 'https://api.x.ai';

// Grok（xAI）SuperGrok 订阅额度查询。
//
// 凭据：Grok CLI 登录后写在 ~/.grok/auth.json（scope → 条目的 map，
// SuperGrok 的 OIDC 条目 key 前缀为 https://auth.x.ai::，legacy 会话条目
// 为 https://accounts.x.ai/sign-in），`key` 字段即 Bearer token。
// token 约 6 小时过期，刷新由 Grok CLI 自己负责，本 provider 只读不刷新。
//
// 查询：grok.com 的 gRPC-web 端点 GetGrokCreditsConfig，POST 一个空的
// 5 字节帧即可。xAI 未公开 .proto，响应按通用 protobuf 扫描启发式提取
// 已用百分比与重置时间（实现参考 CC Switch / CodexBar 的 Grok provider）。

const DEFAULT_AUTH_PATH = join(homedir(), '.grok/auth.json');
const BILLING_ENDPOINT = 'https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig';
const OIDC_SCOPE_PREFIX = 'https://auth.x.ai::';
const LEGACY_SESSION_SCOPE = 'https://accounts.x.ai/sign-in';
const LOGIN_HINT = '请安装 Grok CLI 并运行 grok login，登录后这里会自动展示会员额度';
const AUTH_REJECTED_CODE = 'GROK_AUTH_REJECTED';

// ── 凭据解析 ──────────────────────────────────────────────

// 返回 { token, status: valid | expired | unusable, message }
export function parseGrokAuth(content) {
  let root;
  try {
    root = JSON.parse(content);
  } catch {
    return { token: null, status: 'unusable', message: 'Grok auth.json 无法解析，请重新 grok login' };
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return { token: null, status: 'unusable', message: 'Grok auth.json 格式与预期不符' };
  }

  // OIDC（SuperGrok）优先，legacy 会话兜底；key 为空的残缺条目不参与
  let oidc = null;
  let legacy = null;
  for (const [scope, value] of Object.entries(root)) {
    const entry = value && typeof value === 'object' ? value : null;
    const key = typeof entry?.key === 'string' ? entry.key : '';
    if (!key) continue;
    if (scope.startsWith(OIDC_SCOPE_PREFIX)) oidc = entry;
    else if (scope === LEGACY_SESSION_SCOPE || scope.includes('/sign-in')) legacy = entry;
  }
  const entry = oidc || legacy;
  if (!entry) {
    return { token: null, status: 'unusable', message: `Grok auth.json 中没有可用凭据。${LOGIN_HINT}` };
  }

  const token = entry.key;
  const expiresAt = typeof entry.expires_at === 'string' ? Date.parse(entry.expires_at) : NaN;
  if (Number.isFinite(expiresAt) && expiresAt < Date.now()) {
    const refreshable = typeof entry.refresh_token === 'string' && entry.refresh_token.length > 0;
    const hint = refreshable ? '请运行一次 grok 命令自动刷新，无需重新登录' : LOGIN_HINT;
    return { token, status: 'expired', message: `Grok 凭据已过期。${hint}` };
  }
  return { token, status: 'valid', message: null };
}

// ── gRPC-web / protobuf 解析 ─────────────────────────────

function readVarint(bytes, index) {
  let value = 0n;
  let shift = 0n;
  while (index.i < bytes.length && shift < 64n) {
    const byte = bytes[index.i];
    index.i += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return value;
    shift += 7n;
  }
  return null;
}

// 递归扫描 protobuf 消息，收集 (路径, 值)。无 .proto 定义，
// length-delimited 字段一律按嵌套消息试扫（深度 ≤ 4），失败就从字段起点 +1 重同步。
function scanProtobuf(bytes, depth, path, order, scan) {
  const index = { i: 0 };
  let nextOrder = order;

  while (index.i < bytes.length) {
    const fieldStart = index.i;
    const key = readVarint(bytes, index);
    if (key === null || key === 0n) {
      index.i = fieldStart + 1;
      continue;
    }
    const fieldNumber = Number(key >> 3n);
    const wireType = Number(key & 0x07n);
    const fieldPath = [...path, fieldNumber];

    if (wireType === 0) {
      const value = readVarint(bytes, index);
      if (value === null) index.i = fieldStart + 1;
      else scan.varints.push({ path: fieldPath, value });
    } else if (wireType === 1) {
      if (index.i + 8 > bytes.length) return nextOrder;
      index.i += 8;
    } else if (wireType === 2) {
      const length = readVarint(bytes, index);
      if (length === null || index.i + Number(length) > bytes.length) {
        index.i = fieldStart + 1;
        continue;
      }
      const end = index.i + Number(length);
      if (depth < 4) {
        nextOrder = scanProtobuf(bytes.subarray(index.i, end), depth + 1, fieldPath, nextOrder, scan);
      }
      index.i = end;
    } else if (wireType === 5) {
      if (index.i + 4 > bytes.length) return nextOrder;
      const view = new DataView(bytes.buffer, bytes.byteOffset + index.i, 4);
      scan.floats.push({ path: fieldPath, value: view.getFloat32(0, true), order: nextOrder });
      nextOrder += 1;
      index.i += 4;
    } else {
      index.i = fieldStart + 1;
    }
  }
  return nextOrder;
}

// 拆 gRPC-web 帧：flags 高位 0x80 是 trailer，data 帧才含 protobuf 载荷。
// 任一帧长度非法则整体放弃（调用方按裸 protobuf 兜底）。
function grpcWebFrames(data) {
  const frames = { data: [], trailers: [] };
  let i = 0;
  while (i < data.length) {
    if (i + 5 > data.length) return null;
    const flags = data[i];
    const length = (data[i + 1] << 24) | (data[i + 2] << 16) | (data[i + 3] << 8) | data[i + 4];
    const start = i + 5;
    const end = start + length;
    if (end > data.length) return null;
    (flags & 0x80 ? frames.trailers : frames.data).push(data.subarray(start, end));
    i = end;
  }
  return frames;
}

function percentDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// 从 trailer 帧解析 grpc-status / grpc-message（每帧是 percent-encoded 的头文本行）
function trailerFields(trailers) {
  const fields = {};
  for (const trailer of trailers) {
    const text = new TextDecoder().decode(trailer);
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      const at = line.indexOf(':');
      if (at < 0) continue;
      fields[line.slice(0, at).trim().toLowerCase()] = percentDecode(line.slice(at + 1).trim());
    }
  }
  return fields;
}

function looksLikeProtobuf(data) {
  const first = data[0];
  if (first === undefined) return false;
  const fieldNumber = first >> 3;
  const wireType = first & 0x07;
  return fieldNumber > 0 && [0, 1, 2, 5].includes(wireType);
}

// 从响应体提取 { usedPercent, resetsAt }。
//
// 启发式（与 CodexBar 一致）：
// - 百分比：float 字段中路径末段为 1、值域 [0,100]，取路径最浅、出现最早的；
// - 重置时间：varint 值落在 Unix 秒合理区间且晚于当前，优先精确路径 [1,5,1]；
// - 零用量特判：proto3 省略 0 值字段，此时若有重置时间和用量周期标记按 0% 处理。
export function parseBillingResponse(data, nowSec) {
  const frames = grpcWebFrames(data);
  // gRPC 错误优先判：trailers-only 响应可能没有任何 data 帧
  const grpc = frames ? trailerFields(frames.trailers) : {};
  const status = Number(grpc['grpc-status']);
  if (Number.isFinite(status) && status !== 0) {
    const message = grpc['grpc-message'] || '';
    if (status === 16 || status === 7) {
      const error = new Error(`Grok 凭据被拒绝，${LOGIN_HINT}`);
      error.code = AUTH_REJECTED_CODE;
      throw error;
    }
    if (status === 9 && /no personal team/i.test(message)) {
      throw new Error('Grok 团队账号的用量接口尚未开放，暂无法展示');
    }
    throw new Error(`Grok 额度服务返回错误（grpc-status ${status}）`);
  }

  const payloads = frames ? frames.data : (looksLikeProtobuf(data) ? [data] : []);
  if (!payloads.length) throw new Error('Grok 额度响应中没有可解析的数据');

  const scan = { floats: [], varints: [] };
  for (const payload of payloads) scanProtobuf(payload, 0, [], 0, scan);

  const percentCandidate = scan.floats
    .filter(({ path, value }) => path[path.length - 1] === 1 && Number.isFinite(value) && value >= 0 && value <= 100)
    .sort((a, b) => a.path.length - b.path.length || a.order - b.order)[0];

  const resetCandidates = scan.varints
    .map(({ path, value }) => ({ path, value: Number(value) }))
    .filter(({ value }) => value >= 1_700_000_000 && value <= 2_100_000_000 && value > nowSec);
  const reset = (
    resetCandidates.filter(({ path }) => path.length === 3 && path[0] === 1 && path[1] === 5 && path[2] === 1)
      .map(({ value }) => value)
      .sort((a, b) => a - b)[0]
    ?? resetCandidates.map(({ value }) => value).sort((a, b) => a - b)[0]
  );

  const hasUsagePeriod = scan.varints.some(({ path, value }) => {
    const v = Number(value);
    return (path[0] === 1 && path[1] === 6) || (path.length === 3 && path[0] === 1 && path[1] === 8 && path[2] === 1 && (v === 1 || v === 2));
  });
  const noUsageYet = !percentCandidate && scan.floats.length === 0 && reset !== undefined && hasUsagePeriod;

  const usedPercent = percentCandidate?.value ?? (noUsageYet ? 0 : undefined);
  if (usedPercent === undefined) throw new Error('无法从 Grok 额度响应中识别用量百分比（接口结构可能已变化）');

  return { usedPercent, resetsAt: reset };
}

// 按重置时间距离推断窗口名：4-12 天 → 周，20-45 天 → 月，其余通用
function windowLabel(resetsAt, nowSec) {
  if (!resetsAt) return '会员额度';
  const days = Math.round((resetsAt - nowSec) / 86_400);
  if (days >= 4 && days <= 12) return '周额度';
  if (days >= 20 && days <= 45) return '月额度';
  return '会员额度';
}

// ── provider ──────────────────────────────────────────────

function readGrokToken(config = {}) {
  const authPath = config.auth_path || DEFAULT_AUTH_PATH;
  if (!existsSync(authPath)) {
    throw new Error(`未找到 Grok 登录态（${authPath}）。${LOGIN_HINT}`);
  }
  const { token, status, message } = parseGrokAuth(readFileSync(authPath, 'utf8'));
  if (!token) throw new Error(message);
  return { token, expiredMessage: status === 'expired' ? message : null };
}

export default {
  name: 'Grok',
  color: '\x1b[36m',

  async listModels(config = {}, { signal } = {}) {
    const { token } = readGrokToken(config);
    const baseUrl = (config.base_url || XAI_API_BASE).replace(/\/$/, '');
    const data = await fetchJson(`${baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${token}` },
      dispatcher: proxyDispatcher,
      ...(signal ? { signal } : {}),
    });
    const items = Array.isArray(data) ? data : data?.data || data?.models || [];
    return {
      models: items.map(item => {
        const caps = [];
        if (typeof item?.id === 'string' && /reasoning/i.test(item.id) && !/non-reasoning/i.test(item.id)) caps.push('推理');
        if (typeof item?.id === 'string' && /image/i.test(item.id)) caps.push('图像生成');
        if (typeof item?.id === 'string' && /video/i.test(item.id)) caps.push('视频生成');
        return { id: item?.id, name: item?.name || item?.id, capabilities: caps };
      }),
      meta: '渠道返回',
    };
  },

  async probeModel(config = {}, modelId, { signal, fetchImpl } = {}) {
    const { token } = readGrokToken(config);
    if (isNonChatModel(modelId)) return nonChatSkipResult(modelId);
    const baseUrl = (config.base_url || XAI_API_BASE).replace(/\/$/, '');
    return probeOpenAiChat({
      url: `${baseUrl}/v1/chat/completions`,
      headers: { Authorization: `Bearer ${token}` },
      model: modelId,
      dispatcher: proxyDispatcher,
      signal,
      fetchImpl,
    });
  },

  async fetch(config, { fetchImpl = globalThis.fetch.bind(globalThis), now = Date.now } = {}) {
    const authPath = config.auth_path || DEFAULT_AUTH_PATH;
    if (!existsSync(authPath)) {
      throw new Error(`未找到 Grok 登录态（${authPath}）。${LOGIN_HINT}`);
    }

    const { token, status, message } = parseGrokAuth(readFileSync(authPath, 'utf8'));
    if (!token) throw new Error(message);
    const expiredMessage = status === 'expired' ? message : null;

    const response = await fetchImpl(BILLING_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'https://grok.com',
        Referer: 'https://grok.com/?_s=usage',
        Accept: '*/*',
        'Content-Type': 'application/grpc-web+proto',
        'x-grpc-web': '1',
        'x-user-agent': 'connect-es/2.1.1',
      },
      body: new Uint8Array(5), // 空 gRPC-web 帧：flags=0 + 长度=0
      dispatcher: proxyDispatcher, // grok.com 需要外网代理，与 codex/claude 同策略
      signal: AbortSignal.timeout(15_000),
    });

    if (response.status === 401 || response.status === 403) {
      throw new Error(expiredMessage || `Grok 凭据被拒绝（HTTP ${response.status}）。${LOGIN_HINT}`);
    }
    if (!response.ok) {
      throw new Error(`Grok 额度查询失败（HTTP ${response.status}）`);
    }

    // gRPC 错误可能出现在 HTTP 头（trailers-only 响应），先于响应体检查
    const headerStatus = Number(response.headers?.get?.('grpc-status'));
    if (Number.isFinite(headerStatus) && headerStatus !== 0) {
      if (headerStatus === 16 || headerStatus === 7) {
        throw new Error(expiredMessage || `Grok 凭据被拒绝。${LOGIN_HINT}`);
      }
      throw new Error(`Grok 额度服务返回错误（grpc-status ${headerStatus}）`);
    }

    // 过期态仍尝试调用（本机时钟偏差时 token 可能仍有效），失败才提示
    const nowSec = Math.floor(now() / 1000);
    let parsed;
    try {
      parsed = parseBillingResponse(new Uint8Array(await response.arrayBuffer()), nowSec);
    } catch (error) {
      if (expiredMessage && error?.code === AUTH_REJECTED_CODE) throw new Error(expiredMessage);
      throw error;
    }

    const { usedPercent, resetsAt } = parsed;
    return {
      lines: [
        {
          label: windowLabel(resetsAt, nowSec),
          unit: '%',
          percent: usedPercent,
          remaining: Math.max(0, 100 - usedPercent),
          resetTime: resetsAt ? resetsAt * 1000 : undefined,
        },
      ],
    };
  },
};
