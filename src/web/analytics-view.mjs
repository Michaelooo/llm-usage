function tokensOf(entry) {
  return entry.input + entry.output + entry.cacheRead + entry.cacheWrite + entry.reasoning;
}

function localDayKey(timestamp) {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function roundPercent(value) {
  return Number(value.toFixed(2));
}

export function sessionKey(entry) {
  return `${entry.client}:${entry.sessionId}`;
}

export function previousRange({ since, until }) {
  const first = Date.parse(since);
  const day = 86_400_000;
  const iso = time => new Date(time).toISOString().slice(0, 10);
  return { since: iso(first - (Date.parse(until) - first) - day), until: iso(first - day) };
}

export function filterAnalyticsEntries(snapshot, filters = {}) {
  const client = filters.client || 'all';
  const workspace = filters.workspace || 'all';
  const model = filters.model || 'all';
  return snapshot.entries.filter(entry => (
    (client === 'all' || entry.client === client)
    && (model === 'all' || entry.model === model)
    && (workspace === 'all'
      || (workspace === 'unassigned' ? !entry.workspace : entry.workspace?.id === workspace))
  ));
}

export function groupAnalyticsSessions(entries, { query = '', sort = 'recent' } = {}) {
  const map = new Map();
  for (const entry of entries) {
    const key = sessionKey(entry);
    let session = map.get(key);
    if (!session) {
      session = {
        id: key,
        sessionId: entry.sessionId,
        client: entry.client,
        title: entry.title,
        workspace: entry.workspace,
        createdAt: entry.createdAt,
        lastActive: entry.lastActive,
        durationMinutes: entry.durationMinutes,
        models: [],
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
        messages: 0, cost: 0, tokens: 0,
      };
      map.set(key, session);
    }
    if (!session.models.includes(entry.model)) session.models.push(entry.model);
    session.input += entry.input;
    session.output += entry.output;
    session.cacheRead += entry.cacheRead;
    session.cacheWrite += entry.cacheWrite;
    session.reasoning += entry.reasoning;
    session.messages += entry.messageCount;
    session.cost += entry.cost;
    session.tokens += tokensOf(entry);
    if (entry.lastActive !== null) session.lastActive = Math.max(session.lastActive ?? 0, entry.lastActive);
    if (entry.createdAt !== null) session.createdAt = session.createdAt === null ? entry.createdAt : Math.min(session.createdAt, entry.createdAt);
    if (entry.durationMinutes !== null) {
      session.durationMinutes = session.durationMinutes === null
        ? entry.durationMinutes
        : Math.max(session.durationMinutes, entry.durationMinutes);
    }
  }

  const needle = query.trim().toLowerCase();
  const all = [...map.values()];
  const sessions = needle
    ? all.filter(session => [
        session.title, session.sessionId, session.client, session.workspace?.label || '未归属', ...session.models,
      ].join(' ').toLowerCase().includes(needle))
    : all;
  sessions.sort((a, b) => {
    if (sort === 'cost') return b.cost - a.cost;
    if (sort === 'tokens') return b.tokens - a.tokens;
    return (b.lastActive ?? -1) - (a.lastActive ?? -1);
  });
  return sessions;
}

export function summarizeAnalyticsEntries(entries) {
  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reasoning = 0, messages = 0, cost = 0, tokens = 0;
  const sessionDurations = new Map();
  for (const entry of entries) {
    input += entry.input;
    output += entry.output;
    cacheRead += entry.cacheRead;
    cacheWrite += entry.cacheWrite;
    reasoning += entry.reasoning;
    messages += entry.messageCount;
    cost += entry.cost;
    tokens += tokensOf(entry);
    const key = sessionKey(entry);
    const prev = sessionDurations.get(key);
    if (prev === undefined) {
      sessionDurations.set(key, entry.durationMinutes);
    } else if (entry.durationMinutes !== null) {
      sessionDurations.set(key, prev === null ? entry.durationMinutes : Math.max(prev, entry.durationMinutes));
    }
  }
  let durationMinutes = 0;
  for (const duration of sessionDurations.values()) durationMinutes += duration || 0;
  return {
    input, output, cacheRead, cacheWrite, reasoning, messages, cost, tokens,
    sessionCount: sessionDurations.size,
    durationMinutes,
    cacheShare: tokens ? roundPercent((cacheRead + cacheWrite) / tokens * 100) : 0,
  };
}

export function buildAnalyticsTrend(entries, range, { dailyBuckets = null, filters = {} } = {}) {
  const start = new Date(`${range.since}T00:00:00`);
  const end = new Date(`${range.until}T00:00:00`);
  const days = [];
  const dayByDate = new Map();
  const dayStarts = [];
  const dayEnds = [];
  for (const date = new Date(start); date <= end; date.setDate(date.getDate() + 1)) {
    const startMs = date.getTime();
    const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
    const key = localDayKey(startMs);
    const dayObj = { date: key, tokens: 0, cost: 0, messages: 0, sessionIds: new Set() };
    days.push(dayObj);
    dayByDate.set(key, dayObj);
    dayStarts.push(startMs);
    dayEnds.push(next.getTime());
  }
  const dayCount = days.length;
  const firstStart = dayCount > 0 ? dayStarts[0] : 0;
  const lastEnd = dayCount > 0 ? dayEnds[dayCount - 1] : 0;

  const clientFilter = filters.client || 'all';
  const modelFilter = filters.model || 'all';
  const workspaceFilter = filters.workspace || 'all';

  // 未按项目筛选且具备按真实消息日期分桶的 graph 数据时，严格按消息发生日期聚合，确保与终端今日口径完全一致
  if (Array.isArray(dailyBuckets) && workspaceFilter === 'all') {
    for (const entry of entries) {
      const ts = entry.lastActive;
      if (dayCount > 0 && ts !== null && ts >= firstStart && ts < lastEnd) {
        let idx = Math.floor((ts - firstStart) / 86_400_000);
        if (idx >= dayCount) idx = dayCount - 1;
        if (idx < 0) idx = 0;
        while (idx > 0 && ts < dayStarts[idx]) idx -= 1;
        while (idx + 1 < dayCount && ts >= dayEnds[idx]) idx += 1;
        if (ts >= dayStarts[idx] && ts < dayEnds[idx]) days[idx].sessionIds.add(sessionKey(entry));
      }
    }
    const needBreakdown = clientFilter !== 'all' || modelFilter !== 'all';
    for (const bucket of dailyBuckets) {
      const target = dayByDate.get(bucket.date);
      if (!target) continue;
      if (!needBreakdown) {
        target.tokens += bucket.tokens;
        target.cost += bucket.cost;
        target.messages += bucket.messages;
      } else {
        for (const item of bucket.breakdown || []) {
          if (clientFilter !== 'all' && item.client !== clientFilter) continue;
          if (modelFilter !== 'all' && item.model !== modelFilter) continue;
          target.tokens += item.tokens;
          target.cost += item.cost;
          target.messages += item.messages;
        }
      }
    }
    return {
      days: days.map(({ sessionIds, ...day }) => ({ ...day, sessions: sessionIds.size })),
      unattributedTokens: 0,
      unattributedCost: 0,
      mode: 'message-time',
    };
  }

  let unattributedTokens = 0, unattributedCost = 0;
  for (const entry of entries) {
    const ts = entry.lastActive;
    let day = null;
    if (dayCount > 0 && ts !== null && ts >= firstStart && ts < lastEnd) {
      let idx = Math.floor((ts - firstStart) / 86_400_000);
      if (idx >= dayCount) idx = dayCount - 1;
      if (idx < 0) idx = 0;
      while (idx > 0 && ts < dayStarts[idx]) idx -= 1;
      while (idx + 1 < dayCount && ts >= dayEnds[idx]) idx += 1;
      if (ts >= dayStarts[idx] && ts < dayEnds[idx]) day = days[idx];
    }
    const entryTokens = tokensOf(entry);
    if (!day) {
      unattributedTokens += entryTokens;
      unattributedCost += entry.cost;
      continue;
    }
    day.tokens += entryTokens;
    day.cost += entry.cost;
    day.messages += entry.messageCount;
    day.sessionIds.add(sessionKey(entry));
  }
  return {
    days: days.map(({ sessionIds, ...day }) => ({ ...day, sessions: sessionIds.size })),
    unattributedTokens,
    unattributedCost,
    mode: 'session-last-active',
  };
}

export function buildAnalyticsHours(entries, { hourlyBuckets = null, filters = {} } = {}) {
  const clientFilter = filters.client || 'all';
  const modelFilter = filters.model || 'all';
  const workspaceFilter = filters.workspace || 'all';

  if (Array.isArray(hourlyBuckets) && clientFilter === 'all' && modelFilter === 'all' && workspaceFilter === 'all') {
    const hours = Array.from({ length: 24 }, (_, hour) => {
      const bucket = hourlyBuckets[hour] || {};
      return {
        hour,
        tokens: Number.isFinite(bucket.tokens) ? bucket.tokens : 0,
        cost: Number.isFinite(bucket.cost) ? bucket.cost : 0,
        messages: Number.isFinite(bucket.messages) ? bucket.messages : 0,
        sessions: 0,
      };
    });
    return { hours, unattributedTokens: 0, unattributedCost: 0, mode: 'message-time' };
  }

  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: 0, cost: 0, messages: 0, sessionIds: new Set() }));
  let unattributedTokens = 0, unattributedCost = 0;
  const reusableDate = new Date(0);
  // 按自然日缓存零点边界：非夏令时切换日直接用整数除法算小时，避免 5k 次 ICU 时区查询
  let cachedStart = Number.NaN;
  let cachedEnd = Number.NaN;
  let cachedRegular = false;

  for (const entry of entries) {
    const entryTokens = tokensOf(entry);
    const ts = entry.lastActive;
    if (ts === null) {
      unattributedTokens += entryTokens;
      unattributedCost += entry.cost;
      continue;
    }
    let hourIndex;
    if (cachedRegular && ts >= cachedStart && ts < cachedEnd) {
      hourIndex = Math.floor((ts - cachedStart) / 3_600_000);
    } else {
      reusableDate.setTime(ts);
      hourIndex = reusableDate.getHours();
      if (!Number.isInteger(hourIndex)) {
        unattributedTokens += entryTokens;
        unattributedCost += entry.cost;
        continue;
      }
      const y = reusableDate.getFullYear(), m = reusableDate.getMonth(), d = reusableDate.getDate();
      cachedStart = new Date(y, m, d).getTime();
      cachedEnd = new Date(y, m, d + 1).getTime();
      cachedRegular = cachedEnd - cachedStart === 86_400_000;
    }
    const hour = hours[hourIndex];
    hour.tokens += entryTokens;
    hour.cost += entry.cost;
    hour.messages += entry.messageCount;
    hour.sessionIds.add(sessionKey(entry));
  }
  return {
    hours: hours.map(({ sessionIds, ...hour }) => ({ ...hour, sessions: sessionIds.size })),
    unattributedTokens,
    unattributedCost,
    mode: 'session-last-active',
  };
}

export function buildProjectRows(entries) {
  const map = new Map();
  for (const entry of entries) {
    const id = entry.workspace?.id || 'unassigned';
    const row = map.get(id) || { id, label: entry.workspace?.label || '未归属', tokens: 0, cost: 0, messages: 0, sessionIds: new Set() };
    row.tokens += tokensOf(entry);
    row.cost += entry.cost;
    row.messages += entry.messageCount;
    row.sessionIds.add(sessionKey(entry));
    map.set(id, row);
  }
  return [...map.values()].map(({ sessionIds, ...row }) => ({ ...row, sessionCount: sessionIds.size })).sort((a, b) => {
    if (a.id === 'unassigned') return 1;
    if (b.id === 'unassigned') return -1;
    return b.cost - a.cost;
  });
}

export function buildModelRows(entries) {
  const map = new Map();
  for (const entry of entries) {
    const row = map.get(entry.model) || { id: entry.model, label: entry.model, clients: [], tokens: 0, output: 0, cost: 0, sessionIds: new Set() };
    if (!row.clients.includes(entry.client)) row.clients.push(entry.client);
    row.tokens += tokensOf(entry);
    row.output += entry.output;
    row.cost += entry.cost;
    row.sessionIds.add(sessionKey(entry));
    map.set(entry.model, row);
  }
  return [...map.values()].map(({ sessionIds, ...row }) => ({
    ...row,
    sessionCount: sessionIds.size,
    costPer1KOutput: row.output ? row.cost / row.output * 1000 : null,
  })).sort((a, b) => b.cost - a.cost);
}

function csvCell(value) {
  let text = String(value ?? '');
  if (/^[\t\r]*[=+\-@]|^[\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function analyticsSessionsToCsv(sessions) {
  const rows = [
    ['时间', '会话ID', '标题', '客户端', '项目', '模型', '输入', '输出', '缓存读取', '缓存写入', '推理', '消息', '费用USD', '会话跨度分钟'],
    ...sessions.map(session => [
      session.lastActive === null ? '' : new Date(session.lastActive).toISOString(),
      session.sessionId, session.title, session.client, session.workspace?.label || '未归属', session.models.join('|'),
      session.input, session.output, session.cacheRead, session.cacheWrite, session.reasoning,
      session.messages, session.cost.toFixed(6), session.durationMinutes ?? '',
    ]),
  ];
  return `﻿${rows.map(row => row.map(csvCell).join(',')).join('\n')}`;
}
