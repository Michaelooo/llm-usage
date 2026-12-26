import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const DISK_CACHE_VERSION = 3;
const MAX_CACHED_RANGES = 8;

export function defaultAnalyticsCachePath(env = process.env) {
  const base = env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache');
  return join(base, 'llm-usage', 'analytics-cache-v1.json');
}

function finite(value) {
  return Number.isFinite(value) ? value : 0;
}

const usageFields = ['input', 'output', 'cacheRead', 'cacheWrite', 'messageCount', 'cost'];

function usageQuality(item) {
  const missingFields = usageFields.filter(key => !Number.isFinite(item[key]) || item[key] < 0);
  const prices = item.cachePrices;
  const quality = missingFields.length ? { missingFields } : {};
  if (item.provider && prices?.provider === item.provider && prices.model === item.model
    && prices.unit === 'USD/MTok' && prices.appliesToUsage === true
    && ['input', 'cacheRead', 'cacheWrite'].every(key => Number.isFinite(prices[key]) && prices[key] >= 0)) {
    quality.cachePrices = { input: prices.input, cacheRead: prices.cacheRead, cacheWrite: prices.cacheWrite };
  }
  return quality;
}

function optionalTime(value) {
  return Number.isFinite(value) && Number.isFinite(new Date(value).getTime()) ? value : null;
}

function workspaceCatalog(workspaceReport) {
  const catalog = new Map();
  const rank = value => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) ? 2 : value.includes('/') || value.includes('\\') ? 1 : 0;
  for (const entry of workspaceReport?.entries || []) {
    if (typeof entry?.workspaceKey !== 'string' || typeof entry?.workspaceLabel !== 'string') continue;
    const slug = entry.workspaceKey.replaceAll('/', '-').replaceAll('\\', '-');
    const current = catalog.get(slug);
    if (!current || rank(entry.workspaceKey) > rank(current.key)) {
      catalog.set(slug, { key: entry.workspaceKey, label: entry.workspaceLabel });
    }
  }
  return catalog;
}

function workspaceFor(raw, catalog, workspaceCache) {
  if (!raw || typeof raw.workspace !== 'string' || !raw.workspace) return null;
  const cacheKey = `${raw.workspace}\0${raw.workspace_label || ''}`;
  if (workspaceCache?.has(cacheKey)) return workspaceCache.get(cacheKey);
  const canonical = catalog.get(raw.workspace);
  const source = canonical?.key || raw.workspace;
  const basename = source.split(/[\\/]/).filter(Boolean).at(-1);
  let label = canonical?.label || (/[\\/]/.test(source)
    ? basename || '根目录'
    : raw.workspace_label || basename || '未命名项目');
  if (/[\\/]/.test(label)) label = label.split(/[\\/]/).filter(Boolean).at(-1) || '根目录';
  if (label.startsWith('-')) label = /[\\/]/.test(source) ? basename || '根目录' : '未命名项目';
  const result = {
    id: createHash('sha256').update(source).digest('hex').slice(0, 16),
    label,
  };
  workspaceCache?.set(cacheKey, result);
  return result;
}

function performanceFor(value) {
  const performance = value && typeof value === 'object' ? value : {};
  return {
    msPer1KTokens: finite(performance.msPer1KTokens),
    totalDurationMs: finite(performance.totalDurationMs),
    timedTokens: finite(performance.timedTokens),
    sampleCount: finite(performance.sampleCount),
    tokenCoverage: finite(performance.tokenCoverage),
  };
}

function roundPercent(value) {
  return Number(value.toFixed(2));
}

function sessionDuration(raw) {
  const created = optionalTime(raw?.created_at), lastActive = optionalTime(raw?.last_active);
  if (created === null || lastActive === null || lastActive < created) return null;
  return (lastActive - created) / 60000;
}

// 将原始会话元数据脱敏为轻量索引（无绝对路径），便于内存共享和落盘持久化
export function buildAnalyticsMetadataIndex(rawSessions = [], workspaceReport = { entries: [] }, warnings = []) {
  const catalog = workspaceCatalog(workspaceReport);
  const workspaceCache = new Map();
  const byComposite = new Map();
  const byId = new Map();
  for (const raw of rawSessions) {
    if (!raw || typeof raw.session_id !== 'string') continue;
    const record = {
      workspace: workspaceFor(raw, catalog, workspaceCache),
      createdAt: optionalTime(raw.created_at),
      lastActive: optionalTime(raw.last_active),
      durationMinutes: sessionDuration(raw),
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : null,
    };
    if (typeof raw.client === 'string') {
      byComposite.set(`${raw.client}:${raw.session_id}`, record);
    }
    const existing = byId.get(raw.session_id);
    if (existing === undefined) byId.set(raw.session_id, record);
    else if (existing !== null) byId.set(raw.session_id, null); // 同 ID 多客户端不回退，避免串项目
  }
  return { byComposite, byId, warnings: warnings.map(item => ({ code: item.code, message: item.message })) };
}

function serializeMetadataIndex(index, generatedAt) {
  // 磁盘只持久化 byComposite，加载时在内存重建 byId，节省约 65% 缓存体积
  return {
    generatedAt,
    warnings: index.warnings || [],
    byComposite: Object.fromEntries(index.byComposite),
  };
}

function hydrateMetadataIndex(serialized) {
  if (!serialized || typeof serialized !== 'object' || !Number.isFinite(serialized.generatedAt)) return null;
  if (!serialized.byComposite || typeof serialized.byComposite !== 'object') return null;
  const byComposite = new Map(Object.entries(serialized.byComposite));
  const byId = new Map();
  for (const [compositeKey, record] of byComposite) {
    const colon = compositeKey.indexOf(':');
    const sessionId = colon >= 0 ? compositeKey.slice(colon + 1) : compositeKey;
    const existing = byId.get(sessionId);
    if (existing === undefined) byId.set(sessionId, record);
    else if (existing !== null) byId.set(sessionId, null);
  }
  return {
    generatedAt: serialized.generatedAt,
    index: {
      byComposite,
      byId,
      warnings: Array.isArray(serialized.warnings) ? serialized.warnings : [],
    },
  };
}

function matchMetadata(index, entry) {
  const exact = index.byComposite.get(`${entry.client}:${entry.sessionId}`);
  if (exact) return exact;
  return index.byId.get(entry.sessionId) || null;
}

function mergeWarnings(list = []) {
  const seen = new Set();
  const merged = [];
  for (const item of list) {
    if (!item?.code || seen.has(item.code)) continue;
    seen.add(item.code);
    merged.push({ code: item.code, message: item.message });
  }
  return merged;
}

function normalizeDailyBuckets(graphReport, since, until) {
  if (!Array.isArray(graphReport?.contributions)) return null;
  const rows = [];
  for (const item of graphReport.contributions) {
    if (typeof item?.date !== 'string') continue;
    if (since && item.date < since) continue;
    if (until && item.date > until) continue;
    const breakdown = [];
    for (const cl of item.clients || []) {
      if (typeof cl?.client !== 'string' || typeof cl?.modelId !== 'string') continue;
      const t = cl.tokens || {};
      const tokens = finite(t.input) + finite(t.output) + finite(t.cacheRead) + finite(t.cacheWrite) + finite(t.reasoning);
      breakdown.push({
        client: cl.client,
        model: cl.modelId,
        tokens,
        cost: finite(cl.cost),
        messages: finite(cl.messages),
      });
    }
    rows.push({
      date: item.date,
      tokens: finite(item.totals?.tokens),
      cost: finite(item.totals?.cost),
      messages: finite(item.totals?.messages),
      breakdown,
    });
  }
  return rows;
}

function normalizeHourlyBuckets(hourlyReport, since, until) {
  if (!Array.isArray(hourlyReport?.entries)) return null;
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: 0, cost: 0, messages: 0 }));
  for (const item of hourlyReport.entries) {
    if (typeof item?.hour !== 'string') continue;
    const match = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}):/.exec(item.hour);
    if (!match) continue;
    const [, date, hh] = match;
    if (since && date < since) continue;
    if (until && date > until) continue;
    const hourIndex = Number(hh);
    if (hourIndex < 0 || hourIndex > 23) continue;
    const bucket = hours[hourIndex];
    bucket.tokens += finite(item.input) + finite(item.output) + finite(item.cacheRead) + finite(item.cacheWrite) + finite(item.reasoning);
    bucket.cost += finite(item.cost);
    bucket.messages += finite(item.messageCount);
  }
  return hours;
}

export function normalizeAnalyticsReports({
  since, until, sessionReport, rawSessions, workspaceReport = { entries: [] }, graphReport = null, hourlyReport = null, metadataIndex = null, warnings = [], processingTimeMs = 0, generatedAt = Date.now(),
}) {
  const index = metadataIndex || buildAnalyticsMetadataIndex(rawSessions || [], workspaceReport);
  const entries = (sessionReport.entries || []).filter(item => (
    typeof item?.sessionId === 'string' && typeof item?.client === 'string' && typeof item?.model === 'string'
  )).map(item => {
    const meta = matchMetadata(index, item);
    return {
      sessionId: item.sessionId,
      client: item.client,
      model: item.model,
      provider: typeof item.provider === 'string' ? item.provider : '',
      input: finite(item.input),
      output: finite(item.output),
      cacheRead: finite(item.cacheRead),
      cacheWrite: finite(item.cacheWrite),
      reasoning: finite(item.reasoning),
      messageCount: finite(item.messageCount),
      cost: finite(item.cost),
      ...usageQuality(item),
      performance: performanceFor(item.performance),
      workspace: meta?.workspace || null,
      createdAt: meta?.createdAt ?? null,
      lastActive: meta?.lastActive ?? null,
      durationMinutes: meta?.durationMinutes ?? null,
      title: meta?.title || `会话 ${item.sessionId.slice(0, 8)}`,
      matched: Boolean(meta),
    };
  });

  const totals = {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    messages: 0, cost: 0, tokens: 0,
  };
  const clients = new Set(), models = new Set(), workspaces = new Map(), sessionKeys = new Set(), matchedSessions = new Set();
  let matchedTokens = 0;
  for (const entry of entries) {
    const tokens = entry.input + entry.output + entry.cacheRead + entry.cacheWrite + entry.reasoning;
    totals.input += entry.input;
    totals.output += entry.output;
    totals.cacheRead += entry.cacheRead;
    totals.cacheWrite += entry.cacheWrite;
    totals.reasoning += entry.reasoning;
    totals.messages += entry.messageCount;
    totals.cost += entry.cost;
    totals.tokens += tokens;
    clients.add(entry.client);
    models.add(entry.model);
    if (entry.workspace) workspaces.set(entry.workspace.id, entry.workspace);
    const key = `${entry.client}:${entry.sessionId}`;
    sessionKeys.add(key);
    if (entry.matched) {
      matchedTokens += tokens;
      matchedSessions.add(key);
    }
  }
  if (entries.some(entry => !entry.workspace)) workspaces.set('unassigned', { id: 'unassigned', label: '未归属' });

  return {
    version: 1,
    range: { since, until },
    generatedAt,
    stale: false,
    processingTimeMs,
    totals,
    dimensions: {
      clients: [...clients].sort(),
      models: [...models].sort(),
      workspaces: [...workspaces.values()].sort((a, b) => a.id === 'unassigned' ? 1 : b.id === 'unassigned' ? -1 : a.label.localeCompare(b.label)),
    },
    entries: entries.map(({ matched, ...entry }) => entry),
    dailyBuckets: normalizeDailyBuckets(graphReport, since, until),
    hourlyBuckets: normalizeHourlyBuckets(hourlyReport, since, until),
    coverage: {
      sessionCount: sessionKeys.size,
      matchedSessionCount: matchedSessions.size,
      tokens: totals.tokens,
      matchedTokens,
      unmatchedTokens: totals.tokens - matchedTokens,
      matchedTokenPercent: totals.tokens ? roundPercent(matchedTokens / totals.tokens * 100) : 100,
    },
    warnings: mergeWarnings([...warnings, ...(index.warnings || [])]),
  };
}

function analyticsRangeError(message) {
  const error = new Error(message);
  error.code = 'INVALID_ANALYTICS_RANGE';
  return error;
}

function assertValidRange(since, until, now) {
  const parse = value => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
    if (!match) throw analyticsRangeError('日期必须使用 YYYY-MM-DD');
    const [, year, month, day] = match.map(Number);
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
      throw analyticsRangeError('日期不是有效的本地日历日期');
    }
    return value;
  };
  parse(since); parse(until);
  const today = localDayKeyForService(now);
  if (since > today || until > today) throw analyticsRangeError('分析日期不能选择未来日期');
  if (since > until) throw analyticsRangeError('开始日期不能晚于结束日期');
}

function localDayKeyForService(timestamp) {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function addDaysForService(timestamp, delta) {
  const date = new Date(timestamp);
  date.setDate(date.getDate() + delta);
  return date.getTime();
}

function loadDiskCache(cachePath) {
  if (!cachePath || !existsSync(cachePath)) return { snapshots: new Map(), metadata: null };
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf-8'));
    if (parsed?.version !== DISK_CACHE_VERSION) return { snapshots: new Map(), metadata: null };
    const snapshots = new Map();
    if (parsed.snapshots && typeof parsed.snapshots === 'object') {
      for (const [key, snapshot] of Object.entries(parsed.snapshots)) {
        if (snapshot?.version === 1 && snapshot?.range?.since && snapshot?.range?.until && Array.isArray(snapshot.entries) && Number.isFinite(snapshot.generatedAt)) {
          snapshots.set(key, { snapshot: { ...snapshot, stale: false }, inflight: null, controller: null });
        }
      }
    }
    const metadata = hydrateMetadataIndex(parsed.metadata);
    return { snapshots, metadata };
  } catch {
    return { snapshots: new Map(), metadata: null };
  }
}

function persistDiskCache(cachePath, cache, metadataState) {
  if (!cachePath) return;
  try {
    const entries = [...cache.entries()]
      .filter(([, item]) => item?.snapshot)
      .sort((a, b) => (b[1].snapshot.generatedAt || 0) - (a[1].snapshot.generatedAt || 0))
      .slice(0, MAX_CACHED_RANGES);
    const payload = {
      version: DISK_CACHE_VERSION,
      snapshots: Object.fromEntries(entries.map(([key, item]) => [key, { ...item.snapshot, stale: false }])),
      metadata: metadataState?.index ? serializeMetadataIndex(metadataState.index, metadataState.generatedAt) : null,
    };
    const dir = dirname(cachePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    renameSync(tmp, cachePath);
  } catch {
    // 磁盘缓存写失败不影响内存服务与正常返回
  }
}

export function createAnalyticsService({
  fetchReports,
  fetchSessionReport = null,
  fetchMetadata = null,
  fetchBuckets = null,
  cachePath = null,
  now = Date.now,
  ttlMs = 300_000,
} = {}) {
  const cache = new Map();
  const controllers = new Set();
  const metadataState = {
    index: null,
    generatedAt: 0,
    inflight: null,
  };
  const bucketsState = {
    data: null,
    generatedAt: 0,
    inflight: null,
  };
  let diskLoaded = !cachePath;
  let closed = false;
  let persistTimer = null;

  // 延迟到首次访问分析/模型接口时再读盘解析，watch 常驻且未打开网页时不白占 ~22MB 堆内存
  function ensureDiskLoaded() {
    if (diskLoaded) return;
    diskLoaded = true;
    const initial = loadDiskCache(cachePath);
    for (const [key, item] of initial.snapshots) {
      if (!cache.has(key)) cache.set(key, item);
    }
    if (initial.metadata && !metadataState.index) {
      metadataState.index = initial.metadata.index;
      metadataState.generatedAt = initial.metadata.generatedAt;
    }
  }

  function schedulePersist() {
    if (!cachePath || closed) return;
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      if (!closed) persistDiskCache(cachePath, cache, metadataState);
    }, 50);
    persistTimer.unref?.();
  }

  function fetchSharedMetadata(force = false, { background = false } = {}) {
    if (!fetchMetadata) return Promise.resolve(null);
    const fresh = metadataState.index && (now() - metadataState.generatedAt <= ttlMs);
    if (!force && fresh) return Promise.resolve(metadataState.index);
    if (metadataState.inflight) return metadataState.inflight;
    const controller = new AbortController();
    controllers.add(controller);
    const inflight = (async () => {
      const meta = await fetchMetadata({ signal: controller.signal, background });
      const index = buildAnalyticsMetadataIndex(meta.rawSessions, meta.workspaceReport, meta.warnings);
      metadataState.index = index;
      metadataState.generatedAt = now();
      schedulePersist();
      return index;
    })().finally(() => {
      controllers.delete(controller);
      if (metadataState.inflight === inflight) metadataState.inflight = null;
    });
    metadataState.inflight = inflight;
    return inflight;
  }

  function fetchSharedBuckets(force = false, { background = false } = {}) {
    if (!fetchBuckets) return Promise.resolve(null);
    const fresh = bucketsState.data && (now() - bucketsState.generatedAt <= ttlMs);
    if (!force && fresh) return Promise.resolve(bucketsState.data);
    if (bucketsState.inflight) return bucketsState.inflight;
    const controller = new AbortController();
    controllers.add(controller);
    const inflight = (async () => {
      const data = await fetchBuckets({ signal: controller.signal, background });
      bucketsState.data = data;
      bucketsState.generatedAt = now();
      return data;
    })().finally(() => {
      controllers.delete(controller);
      if (bucketsState.inflight === inflight) bucketsState.inflight = null;
    });
    bucketsState.inflight = inflight;
    return inflight;
  }

  function start(range, snapshot = null, { refresh = false, background = false } = {}) {
    const key = `${range.since}/${range.until}`;
    const controller = new AbortController();
    controllers.add(controller);
    const inflight = (async () => {
      let next;
      if (fetchSessionReport && fetchMetadata) {
        const startedAt = Date.now();
        // 会话统计按范围取数，元数据与精确分桶报告跨范围共享，切换日期范围直接复用
        const [sessionRes, metadataIndex, sharedBuckets] = await Promise.all([
          fetchSessionReport({
            ...range,
            signal: controller.signal,
            background,
            ...(fetchBuckets ? { includeBuckets: false } : {}),
          }),
          fetchSharedMetadata(refresh, { background }),
          fetchSharedBuckets(refresh, { background }),
        ]);
        next = normalizeAnalyticsReports({
          ...range,
          sessionReport: sessionRes.sessionReport,
          graphReport: sharedBuckets?.graphReport ?? sessionRes.graphReport ?? null,
          hourlyReport: sharedBuckets?.hourlyReport ?? sessionRes.hourlyReport ?? null,
          metadataIndex,
          warnings: (sessionRes.warnings || []).concat(sharedBuckets?.warnings || []),
          processingTimeMs: Date.now() - startedAt,
          generatedAt: now(),
        });
      } else {
        const reports = await fetchReports({ ...range, signal: controller.signal, background });
        next = normalizeAnalyticsReports({
          ...range, ...reports, generatedAt: now(),
        });
      }
      const current = cache.get(key);
      if (current?.inflight === inflight) current.snapshot = next;
      schedulePersist();
      return next;
    })().catch(error => {
      if (controller.signal.aborted || error?.name === 'AbortError' || /中止/.test(error?.message || '')) {
        throw new Error('Tokscale 分析查询已中止');
      }
      throw new Error('Tokscale 分析快照读取失败');
    }).finally(() => {
      controllers.delete(controller);
      const current = cache.get(key);
      if (current?.inflight === inflight) {
        if (current.snapshot) current.inflight = null;
        else cache.delete(key);
      }
    });
    cache.set(key, { snapshot, inflight, controller });
    return inflight;
  }

  const service = {
    get({ since, until, refresh = false, background = false }) {
      if (closed) return Promise.reject(new Error('分析服务已关闭'));
      try {
        assertValidRange(since, until, now());
      } catch (error) {
        return Promise.reject(error);
      }
      ensureDiskLoaded();
      const range = { since, until }, key = `${since}/${until}`;
      const cached = cache.get(key);
      if (cached?.inflight) {
        if (refresh || !cached.snapshot) return cached.inflight;
        return Promise.resolve({
          ...cached.snapshot,
          stale: now() - cached.snapshot.generatedAt > ttlMs,
        });
      }
      if (cached?.snapshot && !refresh) {
        if (now() - cached.snapshot.generatedAt <= ttlMs) return Promise.resolve(cached.snapshot);
        // SWR 后台静默刷新：用户已立刻拿到旧快照，后台任务走低功耗 E 核调度
        const pending = start(range, cached.snapshot, { refresh: false, background: true });
        pending.catch(() => {});
        return Promise.resolve({ ...cached.snapshot, stale: true });
      }
      return start(range, cached?.snapshot || null, { refresh, background });
    },
    prewarm() {
      if (closed) return;
      ensureDiskLoaded();
      const currentTs = now();
      const until = localDayKeyForService(currentTs);
      const since = localDayKeyForService(addDaysForService(currentTs, -6));
      const prevUntil = localDayKeyForService(addDaysForService(currentTs, -7));
      const prevSince = localDayKeyForService(addDaysForService(currentTs, -13));
      // 彻底冷启动（无磁盘缓存）时用户正等待首屏，保持前台速度并靠并发限流控制峰值内存；
      // 命中过期磁盘缓存时，service.get 会自动走 SWR + background:true 在 E 核静默刷新。
      service.get({ since, until, refresh: false, background: false }).catch(() => {});
      service.get({ since: prevSince, until: prevUntil, refresh: false, background: false }).catch(() => {});
    },
    close() {
      closed = true;
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
        persistDiskCache(cachePath, cache, metadataState);
      }
      for (const controller of controllers) controller.abort();
      controllers.clear();
    },
  };
  return service;
}
