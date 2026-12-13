import { statSync } from 'node:fs';
import {
  loadStoredConfig,
  resolveConfig,
  getProviderSecrets,
} from '../config.mjs';
import { getEnabledProviders } from '../providers/index.mjs';
import { redactSecrets } from '../utils.mjs';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_PROBE_TIMEOUT_MS = 20_000;
const DEFAULT_TTL_MS = 300_000;
const MODEL_TEXT_LIMIT = 200;
const MAX_PROBE_TARGETS = 50;
const PROBE_CONCURRENCY = 4;

function normalizeBaseUrl(value) {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '').toLowerCase() : '';
}

function channelGroupKey(entry) {
  return `${entry.type}\0${normalizeBaseUrl(entry.config?.base_url)}`;
}

function channelGroupLabel(entries) {
  const first = entries[0];
  if (entries.length === 1) return first.label;
  const baseName = first.provider?.name || first.type;
  const baseUrl = normalizeBaseUrl(first.config?.base_url);
  if (baseUrl) {
    try {
      return `${baseName} (${new URL(baseUrl).host})`;
    } catch {}
  }
  return baseName;
}

// 同一渠道类型且同一 base_url 的多账号合并为单个渠道，避免重复查询和界面重复展示
function groupEntriesByChannel(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const key = channelGroupKey(entry);
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(entry);
  }
  return [...groups.values()].map(list => ({
    name: list[0].name,
    label: channelGroupLabel(list),
    type: list[0].type,
    accounts: list.map(item => item.name),
    accountCount: list.length,
    entries: list,
  }));
}

function configFingerprint(configPath) {
  if (!configPath) return 'none';
  try {
    const stat = statSync(configPath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

function dayKey(timestamp) {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function addDays(timestamp, days) {
  const date = new Date(timestamp);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

function normalizeModels(data) {
  const items = Array.isArray(data) ? data : data?.models || data?.data;
  if (!Array.isArray(items)) throw new Error('模型目录响应格式不正确');
  const byId = new Map();
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || !item.id.trim() || item.id.length > MODEL_TEXT_LIMIT) continue;
    const id = item.id.trim();
    const name = typeof item.name === 'string' && item.name.trim() && item.name.length <= MODEL_TEXT_LIMIT
      ? item.name.trim() : id;
    const capabilities = Array.isArray(item.capabilities)
      ? [...new Set(item.capabilities
        .filter(value => typeof value === 'string' && value.trim() && value.length <= 80)
        .map(value => value.trim()))]
      : [];
    if (!byId.has(id)) byId.set(id, { id, name, capabilities });
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function errorWithCode(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function safeError(error, secrets = []) {
  return redactSecrets(error?.message || String(error), secrets)
    .replace(/(?:\/(?:Users|private|tmp|home)\/)[^\s)]+/g, '[path]');
}

function observedModelRows(entries = []) {
  const rows = new Map();
  for (const entry of entries) {
    if (typeof entry?.provider !== 'string' || !entry.provider.trim()) continue;
    if (typeof entry?.model !== 'string' || !entry.model.trim()) continue;
    const provider = entry.provider.trim();
    const model = entry.model.trim();
    const key = `${provider}\n${model}`;
    const row = rows.get(key) || {
      provider,
      model,
      clients: new Set(),
      sessions: new Set(),
      tokens: 0,
      lastActive: null,
    };
    if (typeof entry.client === 'string' && entry.client) row.clients.add(entry.client);
    if (typeof entry.client === 'string' && typeof entry.sessionId === 'string') {
      row.sessions.add(`${entry.client}:${entry.sessionId}`);
    }
    const tokenFields = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'];
    row.tokens += tokenFields.reduce((sum, field) => sum + (Number.isFinite(entry[field]) ? entry[field] : 0), 0);
    if (Number.isFinite(entry.lastActive) && (row.lastActive === null || entry.lastActive > row.lastActive)) {
      row.lastActive = entry.lastActive;
    }
    rows.set(key, row);
  }
  return [...rows.values()]
    .map(row => ({
      provider: row.provider,
      model: row.model,
      clients: [...row.clients].sort(),
      sessionCount: row.sessions.size,
      tokens: row.tokens,
      lastActive: row.lastActive,
    }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
}

export function buildObservedModelRows(entries) {
  return observedModelRows(entries);
}

function timeoutError(ms) {
  const error = new Error(`模型目录查询超时（${ms}ms）`);
  error.code = 'MODEL_QUERY_TIMEOUT';
  return error;
}

function withTimeout(promise, { signal, ms }) {
  let timer;
  let settled = false;
  return new Promise((resolve, reject) => {
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => finish(reject, errorWithCode('模型目录查询已中止', 'MODEL_QUERY_ABORTED'));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish(reject, timeoutError(ms)), ms);
    promise.then(value => finish(resolve, value), error => finish(reject, error));
  });
}

function rangeFor(now) {
  const until = dayKey(now);
  return { since: dayKey(addDays(now, -6)), until };
}

export function createModelDirectoryService({
  providerResolver,
  analyticsService,
  configPath,
  env = process.env,
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  const inflight = new Map();
  const cache = new Map();
  const controllers = new Set();
  let closed = false;

  function resolveConfigAndEnabled() {
    const stored = loadStoredConfig(configPath) || {};
    const config = resolveConfig(stored, env);
    const enabled = getEnabledProviders(config);
    return { config, enabled };
  }

  function resolveGroups(providerName) {
    const { config, enabled } = resolveConfigAndEnabled();
    if (providerName && providerName !== 'all') {
      const selected = enabled.find(entry => entry.name === providerName);
      if (!selected) throw errorWithCode(`未知或未启用的 provider：${providerName}`, 'INVALID_PROVIDER');
      return {
        config,
        groups: [{
          name: selected.name,
          label: selected.label,
          type: selected.type,
          accounts: [selected.name],
          accountCount: 1,
          entries: [selected],
        }],
      };
    }
    return { config, groups: groupEntriesByChannel(enabled) };
  }

  async function queryGroup(group, secrets, signal) {
    const primary = group.entries[0];
    const provider = providerResolver(primary.type, primary.provider, primary.config) || primary.provider;
    const probeSupported = typeof provider?.probeModel === 'function';
    if (typeof provider?.listModels !== 'function') {
      return {
        name: group.name,
        label: group.label,
        type: group.type,
        accounts: group.accounts,
        accountCount: group.accountCount,
        status: 'unsupported',
        source: 'none',
        probeSupported: false,
        models: [],
        meta: '该渠道暂未接入实时模型目录',
        error: null,
      };
    }
    let lastError = null;
    for (const entry of group.entries) {
      if (signal?.aborted) throw errorWithCode('模型目录查询已中止', 'MODEL_QUERY_ABORTED');
      const impl = providerResolver(entry.type, entry.provider, entry.config) || entry.provider;
      try {
        const result = await withTimeout(impl.listModels(entry.config, { signal }), { signal, ms: timeoutMs });
        return {
          name: group.name,
          label: group.label,
          type: group.type,
          accounts: group.accounts,
          accountCount: group.accountCount,
          status: 'ok',
          source: 'realtime',
          probeSupported,
          models: normalizeModels(result),
          meta: typeof result?.meta === 'string' ? result.meta.slice(0, MODEL_TEXT_LIMIT) : '',
          error: null,
        };
      } catch (error) {
        if (signal?.aborted || error?.code === 'MODEL_QUERY_ABORTED') throw error;
        lastError = error;
      }
    }
    return {
      name: group.name,
      label: group.label,
      type: group.type,
      accounts: group.accounts,
      accountCount: group.accountCount,
      status: 'error',
      source: 'realtime',
      probeSupported,
      models: [],
      meta: '',
      error: safeError(lastError, secrets),
    };
  }

  async function getObserved(range) {
    try {
      const snapshot = await analyticsService.get(range);
      return {
        range: snapshot.range || range,
        status: 'ok',
        models: observedModelRows(snapshot.entries),
        error: null,
      };
    } catch (error) {
      return { range, status: 'error', models: [], error: safeError(error) };
    }
  }

  async function run({ provider = 'all' } = {}) {
    if (closed) throw errorWithCode('模型目录服务已关闭', 'MODEL_SERVICE_CLOSED');
    const { config, groups } = resolveGroups(provider);
    const secrets = getProviderSecrets(config);
    const controller = new AbortController();
    controllers.add(controller);
    const range = rangeFor(now());
    try {
      // 实时渠道查询与本地观测并行执行，避免串行等待叠加延迟
      const [providers, observed] = await Promise.all([
        Promise.all(groups.map(group => queryGroup(group, secrets, controller.signal))),
        getObserved(range),
      ]);
      if (controller.signal.aborted) throw errorWithCode('模型目录查询已中止', 'MODEL_QUERY_ABORTED');
      return { generatedAt: now(), providers, observed };
    } finally {
      controllers.delete(controller);
    }
  }

  async function probeSingle({ target, enabledByName, groupsByPrimary, secrets, signal }) {
    const providerName = target.provider;
    const modelId = target.model;
    const exactEntry = enabledByName.get(providerName);
    const groupEntries = groupsByPrimary.get(providerName) || (exactEntry ? [exactEntry] : null);
    if (!groupEntries?.length) {
      return {
        provider: providerName,
        model: modelId,
        ok: false,
        status: 'error',
        httpStatus: null,
        latencyMs: 0,
        message: `未知或未启用的渠道：${providerName}`,
      };
    }

    const first = groupEntries[0];
    const providerImpl = providerResolver(first.type, first.provider, first.config) || first.provider;
    if (typeof providerImpl?.probeModel !== 'function') {
      return {
        provider: providerName,
        model: modelId,
        ok: false,
        status: 'unsupported',
        httpStatus: null,
        latencyMs: 0,
        message: '该渠道暂不支持模型连通性探测',
      };
    }

    let lastResult = null;
    for (const entry of groupEntries) {
      if (signal?.aborted) throw errorWithCode('模型探测已中止', 'MODEL_PROBE_ABORTED');
      const impl = providerResolver(entry.type, entry.provider, entry.config) || entry.provider;
      try {
        const res = await withTimeout(
          impl.probeModel(entry.config, modelId, { signal }),
          { signal, ms: probeTimeoutMs },
        );
        const formatted = {
          provider: providerName,
          model: modelId,
          ok: Boolean(res?.ok),
          status: res?.status || (res?.ok ? 'ok' : 'error'),
          httpStatus: Number.isFinite(res?.httpStatus) ? res.httpStatus : null,
          latencyMs: Number.isFinite(res?.latencyMs) ? Math.max(0, Math.round(res.latencyMs)) : 0,
          message: safeError({ message: res?.message || (res?.ok ? '连通' : '探测失败') }, secrets).slice(0, MODEL_TEXT_LIMIT),
        };
        if (formatted.ok || formatted.status === 'skipped' || formatted.status === 'unsupported') {
          return formatted;
        }
        // 仅在鉴权/网络类错误时尝试同渠道下一个账号；明确的 400/404 model_not_found 直接返回
        lastResult = formatted;
        if (formatted.httpStatus && formatted.httpStatus !== 401 && formatted.httpStatus !== 403 && formatted.httpStatus !== 429) {
          return formatted;
        }
      } catch (error) {
        if (signal?.aborted || error?.code === 'MODEL_QUERY_ABORTED' || error?.code === 'MODEL_PROBE_ABORTED') {
          throw error;
        }
        lastResult = {
          provider: providerName,
          model: modelId,
          ok: false,
          status: error?.code === 'MODEL_QUERY_TIMEOUT' ? 'timeout' : 'error',
          httpStatus: null,
          latencyMs: error?.code === 'MODEL_QUERY_TIMEOUT' ? probeTimeoutMs : 0,
          message: safeError(error, secrets).slice(0, MODEL_TEXT_LIMIT),
        };
      }
    }
    return lastResult;
  }

  return {
    get(options = {}) {
      if (closed) return Promise.reject(errorWithCode('模型目录服务已关闭', 'MODEL_SERVICE_CLOSED'));
      const providerKey = options.provider || 'all';
      const fingerprint = configFingerprint(configPath);
      const cacheKey = `${providerKey}\0${fingerprint}`;
      if (!options.refresh) {
        const cached = cache.get(cacheKey);
        if (cached && now() - cached.generatedAt <= ttlMs) {
          return Promise.resolve(cached);
        }
        if (inflight.has(providerKey)) return inflight.get(providerKey);
      }
      const promise = run(options).then(result => {
        if (result.observed.status === 'ok' && result.providers.every(item => item.status !== 'error')) {
          cache.set(cacheKey, result);
        }
        return result;
      }).finally(() => {
        if (inflight.get(providerKey) === promise) inflight.delete(providerKey);
      });
      inflight.set(providerKey, promise);
      return promise;
    },
    async probe({ targets = [], signal, concurrency = PROBE_CONCURRENCY } = {}) {
      if (closed) throw errorWithCode('模型目录服务已关闭', 'MODEL_SERVICE_CLOSED');
      if (!Array.isArray(targets) || targets.length === 0) {
        throw errorWithCode('请提供至少一个待探测模型', 'INVALID_PROBE_TARGET');
      }
      if (targets.length > MAX_PROBE_TARGETS) {
        throw errorWithCode(`单次最多同时探测 ${MAX_PROBE_TARGETS} 个模型`, 'INVALID_PROBE_TARGET');
      }
      const normalized = targets.map(item => {
        const provider = typeof item?.provider === 'string' ? item.provider.trim() : '';
        const model = typeof item?.model === 'string' ? item.model.trim() : '';
        if (!provider || !model || provider.length > MODEL_TEXT_LIMIT || model.length > MODEL_TEXT_LIMIT) {
          throw errorWithCode('探测目标必须包含有效的 provider 与 model', 'INVALID_PROBE_TARGET');
        }
        return { provider, model };
      });

      const { config, enabled } = resolveConfigAndEnabled();
      const secrets = getProviderSecrets(config);
      const enabledByName = new Map(enabled.map(entry => [entry.name, entry]));
      const groupsByPrimary = new Map(groupEntriesByChannel(enabled).map(group => [group.name, group.entries]));

      const controller = new AbortController();
      controllers.add(controller);
      const onExternalAbort = () => controller.abort();
      if (signal?.aborted) controller.abort();
      else signal?.addEventListener('abort', onExternalAbort, { once: true });

      try {
        const results = new Array(normalized.length);
        let cursor = 0;
        const workers = Array.from({ length: Math.min(Math.max(1, concurrency), normalized.length) }, async () => {
          while (cursor < normalized.length) {
            const index = cursor++;
            if (controller.signal.aborted) throw errorWithCode('模型探测已中止', 'MODEL_PROBE_ABORTED');
            results[index] = await probeSingle({
              target: normalized[index],
              enabledByName,
              groupsByPrimary,
              secrets,
              signal: controller.signal,
            });
          }
        });
        await Promise.all(workers);
        return { probedAt: now(), results };
      } finally {
        signal?.removeEventListener('abort', onExternalAbort);
        controllers.delete(controller);
      }
    },
    async close() {
      closed = true;
      for (const controller of controllers) controller.abort();
      controllers.clear();
      await Promise.allSettled([...inflight.values()]);
      inflight.clear();
      cache.clear();
    },
  };
}
