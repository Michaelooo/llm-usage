import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const HISTORY_CACHE_PATH = join(homedir(), '.local/share/llm-usage/.usage-history.json');
// 缓存结构变更（如客户端明细从 cost 换成 tokens）时升版本，旧缓存直接作废重查
export const HISTORY_CACHE_VERSION = 2;
export const RANGES = ['today', 'week', 'month', 'year'];
export const RANGE_LABELS = { today: '今日', week: '近7天', month: '本月', year: '今年' };

// 切换范围后的过渡动画时长：只在这段时间内加密重绘，放完立即回到空闲帧率
export const TRANSITION_MS = 400;

const pad = value => String(value).padStart(2, '0');

export function dayKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function startOfDay(now) {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

// graph 的客户端明细把 token 放在 tokens 子对象里，今日 report 的 entries 是平铺字段
function tokenTotal(item) {
  // 已缓存的日级客户端明细是聚合后的数字，graph 原始明细是 tokens 子对象，report 是平铺字段
  if (typeof item?.tokens === 'number') return item.tokens;
  const usage = typeof item?.tokens === 'object' && item.tokens !== null ? item.tokens : item || {};
  return (usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0)
    + (usage.cacheWrite || 0) + (usage.reasoning || 0);
}

function sumClients(items) {
  const byClient = new Map();
  for (const item of items || []) {
    if (!item?.client) continue;
    const entry = byClient.get(item.client) || { client: item.client, cost: 0, tokens: 0 };
    entry.cost += item.cost || 0;
    entry.tokens += tokenTotal(item);
    byClient.set(item.client, entry);
  }
  return [...byClient.values()];
}

// tokscale graph 的每日记录带模型级明细，这里压成「天 × 客户端」，缓存和渲染都只需要这一层
export function normalizeGraph(graph) {
  return (graph?.contributions || [])
    .filter(day => day?.date)
    .map(day => ({
      date: day.date,
      cost: day.totals?.cost || 0,
      tokens: day.totals?.tokens || 0,
      messages: day.totals?.messages || 0,
      clients: sumClients(day.clients),
    }));
}

// 今日数据以看板已有的今日轮询为准，历史查询不必为了今天这一根柱子反复执行
export function todayFromReport(report, now = Date.now()) {
  if (!report) return null;
  return {
    date: dayKey(new Date(now)),
    cost: report.totalCost || 0,
    tokens: (report.totalInput || 0) + (report.totalOutput || 0)
      + (report.totalCacheRead || 0) + (report.totalCacheWrite || 0)
      + (report.entries || []).reduce((sum, entry) => sum + (entry.reasoning || 0), 0),
    messages: report.totalMessages || 0,
    clients: sumClients(report.entries),
  };
}

function rangeStart(range, today) {
  if (range === 'week') return new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
  if (range === 'month') return new Date(today.getFullYear(), today.getMonth(), 1);
  if (range === 'year') return new Date(today.getFullYear(), 0, 1);
  return today;
}

// 按范围铺满每一天的槽位，没有记录的日子补零，图表的横轴才是连续的
export function selectRange(days, range, { now = Date.now(), today = null } = {}) {
  const end = startOfDay(now);
  const byDate = new Map((days || []).map(day => [day.date, day]));
  if (today) byDate.set(today.date, today);

  const slots = [];
  for (let date = rangeStart(range, end); date <= end; date = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1)) {
    const key = dayKey(date);
    const day = byDate.get(key);
    slots.push({
      date: key,
      weekday: date.getDay(),
      cost: day?.cost || 0,
      tokens: day?.tokens || 0,
      messages: day?.messages || 0,
      clients: day?.clients || [],
    });
  }
  return slots;
}

export function summarize(slots) {
  const tokens = slots.reduce((sum, slot) => sum + slot.tokens, 0);
  const cost = slots.reduce((sum, slot) => sum + slot.cost, 0);
  const messages = slots.reduce((sum, slot) => sum + slot.messages, 0);
  const peak = slots.reduce((best, slot) => (!best || slot.tokens > best.tokens ? slot : best), null);
  return {
    tokens,
    cost,
    messages,
    average: slots.length > 0 ? tokens / slots.length : 0,
    peak: peak && peak.tokens > 0 ? peak : null,
    clients: sumClients(slots.flatMap(slot => slot.clients)).sort((a, b) => b.tokens - a.tokens),
  };
}

export function readHistoryCache(cachePath = HISTORY_CACHE_PATH) {
  try {
    const cached = JSON.parse(readFileSync(cachePath, 'utf-8'));
    if (cached?.version !== HISTORY_CACHE_VERSION) return null;
    return Array.isArray(cached?.days) ? cached : null;
  } catch {
    return null;
  }
}

export function writeHistoryCache(days, { cachePath = HISTORY_CACHE_PATH, now = Date.now() } = {}) {
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, `${JSON.stringify({ version: HISTORY_CACHE_VERSION, fetchedDay: dayKey(new Date(now)), days })}\n`, 'utf-8');
}

// ---------------------------------------------------------------------------
// 视图状态：范围、选中日期、过渡动画起点。渲染只读它
// ---------------------------------------------------------------------------

export function createHistoryState(cached = null) {
  return {
    range: 'today',
    cursor: null,
    days: cached?.days || null,
    fetchedDay: cached?.fetchedDay || null,
    pending: false,
    error: null,
    transitionAt: null,
  };
}

const KEY_SEQUENCES = {
  '\x1b[D': 'left', '\x1bOD': 'left',
  '\x1b[C': 'right', '\x1bOC': 'right',
  '\x1b[A': 'up', '\x1bOA': 'up',
  '\x1b[B': 'down', '\x1bOB': 'down',
  '\t': 'right',
  '\x1b[Z': 'left',
  '\x1b[I': 'focus:in',
  '\x1b[O': 'focus:out',
  '\x1b': 'escape',
  '\x03': 'quit',
  q: 'quit',
};

export function parseKey(chunk) {
  const input = String(chunk);
  if (KEY_SEQUENCES[input]) return KEY_SEQUENCES[input];
  if (/^[1-4]$/.test(input)) return `range:${RANGES[Number(input) - 1]}`;
  return null;
}

// 按住方向键时一次 data 事件里会连着好几个按键序列，拆开逐个处理
export function parseKeys(chunk) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 方向键是以 \x1b 开头的转义序列
  const sequences = String(chunk).match(/\x1b\[[A-Z]|\x1bO[A-Z]|[\s\S]/g) || [];
  return sequences.map(parseKey).filter(Boolean);
}

function slotCount(range, now) {
  return selectRange([], range, { now }).length;
}

// 返回 true 表示画面需要重绘。↑/↓ 在横轴上逐日移动：↑ 往更早，↓ 往更近
export function applyKey(history, key, now = Date.now()) {
  if (!key) return false;

  const switchTo = range => {
    if (!RANGES.includes(range) || range === history.range) return false;
    history.range = range;
    history.cursor = null;
    history.transitionAt = range === 'today' ? null : now;
    return true;
  };

  if (key.startsWith('range:')) return switchTo(key.slice('range:'.length));
  if (key === 'left' || key === 'right') {
    const step = key === 'left' ? -1 : 1;
    const index = (RANGES.indexOf(history.range) + step + RANGES.length) % RANGES.length;
    return switchTo(RANGES[index]);
  }

  if (history.range === 'today') return false;
  if (key === 'escape') {
    if (history.cursor === null) return false;
    history.cursor = null;
    return true;
  }
  if (key === 'up' || key === 'down') {
    const last = slotCount(history.range, now) - 1;
    const next = history.cursor === null
      ? last
      : Math.min(last, Math.max(0, history.cursor + (key === 'up' ? -1 : 1)));
    if (next === history.cursor) return false;
    history.cursor = next;
    return true;
  }
  return false;
}

export function transitionProgress(history, now = Date.now()) {
  if (history?.transitionAt == null) return 1;
  return Math.min(1, Math.max(0, (now - history.transitionAt) / TRANSITION_MS));
}
