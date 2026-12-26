import {
  buildModelRows,
  filterAnalyticsEntries,
  groupAnalyticsSessions,
  sessionKey,
} from './analytics-view.mjs';

const valid = (value) => Number.isFinite(value) && value >= 0;
const available = (row, key) =>
  valid(row[key]) && !row.missingFields?.includes(key);
const ratio = (value, denominator) =>
  denominator > 0 && Number.isFinite(value / denominator)
    ? value / denominator
    : null;
const sum = (values) => values.reduce((total, value) => total + value, 0);

// 仅纳入已核实 Tokscale 会把普通输入、缓存读和缓存写分列的客户端。
// Codex 原始 input_tokens 含缓存读，但会话报表已经扣除它。
const separateInput = new Set(['codex', 'claude']);
const inputFields = ['input', 'cacheRead', 'cacheWrite'];

function distribution(values) {
  const sorted = values.filter(valid).sort((a, b) => a - b);
  const count = sorted.length;
  const total = sum(sorted);
  const mid = Math.floor(count / 2);
  const topCount = Math.ceil(count / 10);
  return {
    count,
    total,
    topCount,
    mean: ratio(total, count),
    median: !count
      ? null
      : count % 2
        ? sorted[mid]
        : sorted[mid - 1] / 2 + sorted[mid] / 2,
    p90: sorted[Math.ceil(count * 0.9) - 1] ?? null,
    topShare: ratio(sum(sorted.slice(count - topCount)), total),
  };
}

function hasPriceWarning(snapshot) {
  return snapshot.warnings?.some((warning) => warning.code === 'cost-partial');
}

function priced(row, partial) {
  return available(row, 'cost') && !(partial && row.cost === 0);
}

// 一个模型条目缺价时整场会话退出成本分布，避免把部分费用当作完整会话。
function missingCosts(entries, partial) {
  const ids = new Set();
  for (const entry of entries)
    if (!priced(entry, partial)) ids.add(sessionKey(entry));
  return ids;
}

export function previousCosts(snapshot, filters) {
  const entries = filterAnalyticsEntries(snapshot, filters);
  const missing = missingCosts(entries, hasPriceWarning(snapshot));
  const sessions = groupAnalyticsSessions(entries);
  return {
    ...distribution(
      sessions.filter((row) => !missing.has(row.id)).map((row) => row.cost),
    ),
    sessions: sessions.length,
  };
}

export function compareCost(current, previous, metric) {
  if (!previous.sessions) return '上期无会话';
  if (!previous.count) return '上期价格未知';
  if (!current.count) return '本期价格未知';
  const now = current[metric],
    before = previous[metric];
  if (now === null || before === null) return '总费用为零，无法比较';
  if (metric !== 'topShare' && before === 0)
    return now === 0 ? '两期均为零' : '上期为零，无增长率';
  const delta =
    metric === 'topShare'
      ? (now - before) * 100
      : ((now - before) / before) * 100;
  if (!Number.isFinite(delta)) return '超出可比范围';
  return `较上期 ${delta > 0 ? '+' : ''}${delta.toFixed(1)}${metric === 'topShare' ? ' 个百分点' : '%'}`;
}

export function manualCachePriceScope(entries) {
  const models = new Set(entries.map((entry) => entry.model).filter(Boolean));
  const providers = new Set(entries.map((entry) => entry.provider).filter(Boolean));
  return {
    model: models.size === 1 ? [...models][0] : null,
    provider: providers.size === 1 ? [...providers][0] : null,
    eligible: models.size === 1 && providers.size === 1,
  };
}

function cacheMetrics(entries, partial, manualPrices = null) {
  const known = entries.filter(
    (entry) =>
      separateInput.has(entry.client) &&
      inputFields.every((key) => available(entry, key)),
  );
  const read = sum(known.map((entry) => entry.cacheRead));
  const write = sum(known.map((entry) => entry.cacheWrite));
  const total = read + write + sum(known.map((entry) => entry.input));
  const messages = known.every((entry) => available(entry, 'messageCount'))
    ? sum(known.map((entry) => entry.messageCount))
    : null;
  const result = {
    count: known.length,
    total,
    messages,
    read,
    write,
    share: ratio(read, total),
    readWrite: ratio(read, write),
    perMessage: ratio(total, messages),
    savings: null,
    reason: '',
  };
  if (manualPrices && ![manualPrices.input, manualPrices.cacheRead, manualPrices.cacheWrite].every((value) => Number.isFinite(value) && value >= 0))
    result.reason = '三项单价必须是非负数字';
  else if (known.length !== entries.length)
    result.reason = '部分客户端输入口径未核实或缓存读写记录缺失';
  else if (!total) result.reason = '没有可比较的输入';
  else if (manualPrices) {
    const prices = manualPrices;
    const savings = sum(
      known.map(
        ({ cacheRead, cacheWrite }) =>
          (cacheRead * (prices.input - prices.cacheRead) +
            cacheWrite * (prices.input - prices.cacheWrite)) /
          1e6,
      ),
    );
    if (Number.isFinite(savings)) {
      result.savings = savings;
      result.manual = true;
      result.reason = '手动单价试算，仅保留在本页';
    } else result.reason = '单价数据不完整';
  } else if (partial || known.some((entry) => !entry.cachePrices))
    result.reason = '缺少适用于当前模型、渠道和时段的可靠读写及普通输入单价';
  else {
    // 对照组以普通输入单价处理所有输入。普通输入和输出两组相同，差额只来自读写。
    const savings = sum(
      known.map(
        ({ cachePrices: p, cacheRead, cacheWrite }) =>
          (cacheRead * (p.input - p.cacheRead) +
            cacheWrite * (p.input - p.cacheWrite)) /
          1e6,
      ),
    );
    if (Number.isFinite(savings)) result.savings = savings;
    else result.reason = '单价数据不完整';
  }
  return result;
}

function modelMetrics(entries, partial) {
  const byModel = new Map();
  for (const entry of entries) {
    if (!byModel.has(entry.model)) byModel.set(entry.model, []);
    byModel.get(entry.model).push(entry);
  }
  return buildModelRows(entries).map((row) => {
    const parts = byModel.get(row.id);
    const known = parts.every((entry) => priced(entry, partial));
    const cache = cacheMetrics(parts, partial);
    const messages = parts.every((entry) => available(entry, 'messageCount'))
      ? sum(parts.map((entry) => entry.messageCount))
      : null;
    return {
      ...row,
      messages,
      costPer1KOutput:
        known && parts.every((entry) => available(entry, 'output'))
          ? row.costPer1KOutput
          : null,
      perSession: known ? ratio(row.cost, row.sessionCount) : null,
      perMessage: known ? ratio(row.cost, messages) : null,
      share: cache.count === parts.length ? cache.share : null,
    };
  });
}

function high(value, baseline) {
  return (
    baseline.count >= 10 &&
    value > baseline.median &&
    value >= baseline.p90 &&
    value >= 2 * baseline.median
  );
}

function attentionRows(sessions, costs) {
  const byClient = new Map();
  for (const session of sessions) {
    if (!byClient.has(session.client)) byClient.set(session.client, []);
    if (session.messages >= 3 && session.inputTotal >= 1000)
      byClient.get(session.client).push(session);
  }
  const baselines = new Map();
  for (const [client, group] of byClient) {
    baselines.set(client, {
      input: distribution(group.map((row) => row.perMessage)),
      cache: distribution(group.map((row) => row.share)),
    });
  }
  const rows = [];
  for (const session of sessions) {
    const reasons = [];
    if (session.priced && high(session.cost, costs)) {
      reasons.push({
        metric: 'cost',
        value: session.cost,
        baseline: costs.median,
      });
    }
    const { input, cache } = baselines.get(session.client);
    if (session.messages >= 3 && session.inputTotal >= 1000) {
      if (high(session.perMessage, input))
        reasons.push({
          metric: 'input',
          value: session.perMessage,
          baseline: input.median,
        });
      if (
        cache.count >= 10 &&
        session.share <= cache.median / 2 &&
        cache.median - session.share >= 0.2
      ) {
        reasons.push({
          metric: 'cache',
          value: session.share,
          baseline: cache.median,
        });
      }
    }
    if (reasons.length) rows.push({ session, reasons });
  }
  return rows.sort(
    (a, b) =>
      b.reasons.length - a.reasons.length || b.session.cost - a.session.cost,
  );
}

export function buildEfficiency(entries, sessions, snapshot, { manualPrices = null } = {}) {
  const partial = hasPriceWarning(snapshot);
  const missing = missingCosts(entries, partial);
  const incomplete = new Set();
  for (const entry of entries) {
    if (
      !separateInput.has(entry.client) ||
      !available(entry, 'messageCount') ||
      !inputFields.every((key) => available(entry, key))
    )
      incomplete.add(sessionKey(entry));
  }
  const rows = sessions.map((session) => {
    const inputTotal = incomplete.has(session.id)
      ? null
      : session.input + session.cacheRead + session.cacheWrite;
    return {
      ...session,
      inputTotal,
      priced: !missing.has(session.id),
      perMessage:
        inputTotal === null ? null : ratio(inputTotal, session.messages),
      share: ratio(session.cacheRead, inputTotal),
    };
  });
  const costs = distribution(
    rows.filter((row) => row.priced).map((row) => row.cost),
  );
  return {
    costs,
    missing,
    cache: cacheMetrics(entries, partial, manualPrices),
    attention: attentionRows(rows, costs),
    models: modelMetrics(entries, partial),
  };
}
