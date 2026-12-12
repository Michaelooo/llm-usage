import { createHash } from 'node:crypto';

function finite(value) {
  return Number.isFinite(value) ? value : 0;
}

function optionalTime(value) {
  return Number.isFinite(value) && Number.isFinite(new Date(value).getTime()) ? value : null;
}

function workspaceCatalog(workspaceReport) {
  const catalog = new Map();
  const rank = value => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) ? 2 : value.includes('/') || value.includes('\\') ? 1 : 0;
  for (const entry of workspaceReport.entries || []) {
    if (typeof entry?.workspaceKey !== 'string' || typeof entry?.workspaceLabel !== 'string') continue;
    const slug = entry.workspaceKey.replaceAll('/', '-').replaceAll('\\', '-');
    const current = catalog.get(slug);
    if (!current || rank(entry.workspaceKey) > rank(current.key)) {
      catalog.set(slug, { key: entry.workspaceKey, label: entry.workspaceLabel });
    }
  }
  return catalog;
}

function workspaceFor(raw, catalog) {
  if (!raw || typeof raw.workspace !== 'string' || !raw.workspace) return null;
  const canonical = catalog.get(raw.workspace);
  const source = canonical?.key || raw.workspace;
  const basename = source.split(/[\\/]/).filter(Boolean).at(-1);
  let label = canonical?.label || (/[\\/]/.test(source)
    ? basename || '根目录'
    : raw.workspace_label || basename || '未命名项目');
  if (/[\\/]/.test(label)) label = label.split(/[\\/]/).filter(Boolean).at(-1) || '根目录';
  if (label.startsWith('-')) label = /[\\/]/.test(source) ? basename || '根目录' : '未命名项目';
  return {
    id: createHash('sha256').update(source).digest('hex').slice(0, 16),
    label,
  };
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

function rawMatcher(rawSessions) {
  const byComposite = new Map();
  const byId = new Map();
  for (const raw of rawSessions) {
    if (!raw || typeof raw.session_id !== 'string') continue;
    byComposite.set(`${raw.client}:${raw.session_id}`, raw);
    const list = byId.get(raw.session_id) || [];
    list.push(raw);
    byId.set(raw.session_id, list);
  }
  return entry => {
    const exact = byComposite.get(`${entry.client}:${entry.sessionId}`);
    if (exact) return exact;
    const candidates = byId.get(entry.sessionId) || [];
    return candidates.length === 1 ? candidates[0] : null;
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

export function normalizeAnalyticsReports({
  since, until, sessionReport, rawSessions, workspaceReport = { entries: [] }, warnings = [], processingTimeMs = 0, generatedAt = Date.now(),
}) {
  const matchRaw = rawMatcher(rawSessions);
  const catalog = workspaceCatalog(workspaceReport);
  const entries = (sessionReport.entries || []).filter(item => (
    typeof item?.sessionId === 'string' && typeof item?.client === 'string' && typeof item?.model === 'string'
  )).map(item => {
    const raw = matchRaw(item);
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
      performance: performanceFor(item.performance),
      workspace: workspaceFor(raw, catalog),
      createdAt: optionalTime(raw?.created_at),
      lastActive: optionalTime(raw?.last_active),
      durationMinutes: sessionDuration(raw),
      title: typeof raw?.title === 'string' && raw.title.trim()
        ? raw.title
        : `会话 ${item.sessionId.slice(0, 8)}`,
      matched: Boolean(raw),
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
    coverage: {
      sessionCount: sessionKeys.size,
      matchedSessionCount: matchedSessions.size,
      tokens: totals.tokens,
      matchedTokens,
      unmatchedTokens: totals.tokens - matchedTokens,
      matchedTokenPercent: totals.tokens ? roundPercent(matchedTokens / totals.tokens * 100) : 100,
    },
    warnings: warnings.map(item => ({ code: item.code, message: item.message })),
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

export function createAnalyticsService({ fetchReports, now = Date.now, ttlMs = 300_000 }) {
  const cache = new Map();
  const controllers = new Set();
  let closed = false;

  function start(range, snapshot = null) {
    const key = `${range.since}/${range.until}`;
    const controller = new AbortController();
    controllers.add(controller);
    const inflight = (async () => {
      const reports = await fetchReports({ ...range, signal: controller.signal });
      const next = normalizeAnalyticsReports({
        ...range, ...reports, generatedAt: now(),
      });
      const current = cache.get(key);
      if (current?.inflight === inflight) current.snapshot = next;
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

  return {
    get({ since, until, refresh = false }) {
      if (closed) return Promise.reject(new Error('分析服务已关闭'));
      try {
        assertValidRange(since, until, now());
      } catch (error) {
        return Promise.reject(error);
      }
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
        const pending = start(range, cached.snapshot);
        pending.catch(() => {});
        return Promise.resolve({ ...cached.snapshot, stale: true });
      }
      return start(range, cached?.snapshot || null);
    },
    close() {
      closed = true;
      for (const controller of controllers) controller.abort();
      controllers.clear();
    },
  };
}
