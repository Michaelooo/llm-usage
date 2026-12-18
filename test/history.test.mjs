import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  HISTORY_CACHE_VERSION,
  TRANSITION_MS,
  applyKey,
  createHistoryState,
  normalizeGraph,
  parseKey,
  parseKeys,
  readHistoryCache,
  selectRange,
  summarize,
  todayFromReport,
  transitionProgress,
  writeHistoryCache,
} from '../src/history.mjs';
import { buildHistorySection } from '../src/history-view.mjs';
import { renderDashboard } from '../src/renderer.mjs';
import { stripAnsi, visualWidth } from '../src/utils.mjs';
import { applyTokenResult, createInitialState } from '../src/watch.mjs';

// 2026-11-11 是周三
const NOW = new Date(2026, 10, 11, 10, 0, 0).getTime();

const DAYS = [
  { date: '2026-08-16', cost: 3000, tokens: 9000, messages: 900, clients: [{ client: 'claude', cost: 3000, tokens: 9000 }] },
  { date: '2026-11-03', cost: 40, tokens: 400, messages: 40, clients: [{ client: 'codex', cost: 40, tokens: 400 }] },
  { date: '2026-11-09', cost: 100, tokens: 1000, messages: 10, clients: [{ client: 'claude', cost: 70, tokens: 700 }, { client: 'codex', cost: 30, tokens: 300 }] },
  { date: '2026-11-10', cost: 300, tokens: 3000, messages: 30, clients: [{ client: 'claude', cost: 300, tokens: 3000 }] },
  { date: '2026-11-11', cost: 5, tokens: 50, messages: 5, clients: [{ client: 'claude', cost: 5, tokens: 50 }] },
];

function historyFor(range, patch = {}) {
  return { ...createHistoryState({ days: DAYS, fetchedDay: '2026-11-11' }), range, ...patch };
}

function plain(lines) {
  return lines.map(stripAnsi);
}

test('normalizeGraph 把模型级明细压成按天、按客户端汇总', () => {
  const days = normalizeGraph({
    contributions: [{
      date: '2026-11-10',
      totals: { cost: 12, tokens: 300, messages: 4 },
      clients: [
        { client: 'claude', modelId: 'a', cost: 5, tokens: { input: 90, output: 10 } },
        { client: 'claude', modelId: 'b', cost: 6, tokens: { input: 150 } },
        { client: 'cursor', modelId: 'c', cost: 1, tokens: { input: 40, cacheRead: 10 } },
      ],
    }],
  });

  assert.deepEqual(days, [{
    date: '2026-11-10',
    cost: 12,
    tokens: 300,
    messages: 4,
    clients: [{ client: 'claude', cost: 11, tokens: 250 }, { client: 'cursor', cost: 1, tokens: 50 }],
  }]);
  assert.deepEqual(normalizeGraph(null), []);
});

test('selectRange 按范围铺满日期，缺失的日子补零', () => {
  const week = selectRange(DAYS, 'week', { now: NOW });
  assert.deepEqual(week.map(slot => slot.date), [
    '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11',
  ]);
  assert.deepEqual(week.map(slot => slot.cost), [0, 0, 0, 0, 100, 300, 5]);
  assert.equal(week[6].weekday, 3);

  const month = selectRange(DAYS, 'month', { now: NOW });
  assert.equal(month.length, 11);
  assert.equal(month[0].date, '2026-11-01');
  assert.equal(month[2].cost, 40);

  const year = selectRange(DAYS, 'year', { now: NOW });
  assert.equal(year[0].date, '2026-01-01');
  assert.equal(year[year.length - 1].date, '2026-11-11');
  assert.equal(year.length, 315);
});

test('今日槽位以今日轮询结果为准，覆盖历史缓存里的旧值', () => {
  const today = todayFromReport({
    totalCost: 42,
    totalMessages: 7,
    totalInput: 10,
    totalOutput: 20,
    totalCacheRead: 30,
    totalCacheWrite: 40,
    entries: [
      { client: 'cursor', cost: 2, input: 5, output: 5 },
      { client: 'claude', cost: 40, input: 60, output: 30, reasoning: 5 },
    ],
  }, NOW);

  assert.equal(today.date, '2026-11-11');
  assert.equal(today.tokens, 105, 'token 合计包含 reasoning');

  const week = selectRange(DAYS, 'week', { now: NOW, today });
  assert.equal(week[6].cost, 42);
  assert.equal(week[6].tokens, 105);
  assert.deepEqual(week[6].clients, [
    { client: 'cursor', cost: 2, tokens: 10 },
    { client: 'claude', cost: 40, tokens: 95 },
  ]);
  assert.equal(todayFromReport(null, NOW), null);
});

test('summarize 给出合计、日均、峰值和按 token 排序的客户端', () => {
  const summary = summarize(selectRange(DAYS, 'week', { now: NOW }));

  assert.equal(summary.tokens, 4050);
  assert.equal(summary.cost, 405);
  assert.equal(summary.messages, 45);
  assert.equal(summary.average, 4050 / 7);
  assert.equal(summary.peak.date, '2026-11-10');
  assert.deepEqual(summary.clients, [
    { client: 'claude', cost: 375, tokens: 3750 },
    { client: 'codex', cost: 30, tokens: 300 },
  ]);
  assert.equal(summarize(selectRange([], 'week', { now: NOW })).peak, null);
});

test('历史缓存可读回，缺失或损坏时返回 null', t => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = join(dir, 'nested', '.usage-history.json');

  assert.equal(readHistoryCache(cachePath), null);
  writeHistoryCache(DAYS, { cachePath, now: NOW });
  assert.deepEqual(readHistoryCache(cachePath), {
    version: HISTORY_CACHE_VERSION,
    fetchedDay: '2026-11-11',
    days: DAYS,
  });

  // 旧缓存没有 version 也没有客户端 token 明细，必须作废重查
  const legacyPath = join(dir, 'legacy.json');
  writeFileSync(legacyPath, JSON.stringify({ fetchedDay: '2026-11-11', days: DAYS }), 'utf-8');
  assert.equal(readHistoryCache(legacyPath), null);

  const state = createHistoryState(readHistoryCache(cachePath));
  assert.equal(state.range, 'today');
  assert.equal(state.fetchedDay, '2026-11-11');
  assert.equal(createHistoryState(null).days, null);
});

test('按键解析：方向键、数字、Tab、退出，连按时逐个拆开', () => {
  assert.equal(parseKey('\x1b[D'), 'left');
  assert.equal(parseKey('\x1bOC'), 'right');
  assert.equal(parseKey('\t'), 'right');
  assert.equal(parseKey('2'), 'range:week');
  assert.equal(parseKey('\x03'), 'quit');
  assert.equal(parseKey('q'), 'quit');
  assert.equal(parseKey('\x1b[I'), 'focus:in');
  assert.equal(parseKey('\x1b[O'), 'focus:out');
  assert.equal(parseKey('x'), null);
  assert.deepEqual(parseKeys('\x1b[O\x1b[A\x1b[I4x'), ['focus:out', 'up', 'focus:in', 'range:year']);
  const history = createHistoryState({ days: DAYS });
  assert.equal(applyKey(history, 'focus:out', NOW), false, '焦点事件不改变历史视图状态');
  assert.equal(applyKey(history, 'focus:in', NOW), false);
});

test('切换范围会重置选中日期并启动过渡，回到今日不放动画', () => {
  const history = createHistoryState({ days: DAYS });

  assert.equal(applyKey(history, 'right', NOW), true);
  assert.equal(history.range, 'week');
  assert.equal(history.transitionAt, NOW);
  assert.equal(transitionProgress(history, NOW), 0);
  assert.equal(transitionProgress(history, NOW + TRANSITION_MS / 2), 0.5);
  assert.equal(transitionProgress(history, NOW + TRANSITION_MS * 3), 1);

  history.cursor = 3;
  assert.equal(applyKey(history, 'range:week', NOW), false, '同一范围不重绘');
  assert.equal(applyKey(history, 'range:year', NOW), true);
  assert.equal(history.cursor, null);

  assert.equal(applyKey(history, 'right', NOW), true);
  assert.equal(history.range, 'today', '最后一个范围向右回到今日');
  assert.equal(history.transitionAt, null);
  assert.equal(applyKey(history, 'left', NOW), true);
  assert.equal(history.range, 'year');
});

test('↑/↓ 逐日移动并在两端停住，Esc 取消选择，今日范围下不响应', () => {
  const history = createHistoryState({ days: DAYS });
  assert.equal(applyKey(history, 'up', NOW), false);

  applyKey(history, 'range:week', NOW);
  assert.equal(applyKey(history, 'up', NOW), true);
  assert.equal(history.cursor, 6, '首次按键落在今天');
  assert.equal(applyKey(history, 'down', NOW), false, '已在最右端');
  applyKey(history, 'up', NOW);
  assert.equal(history.cursor, 5);
  for (let index = 0; index < 10; index += 1) applyKey(history, 'up', NOW);
  assert.equal(history.cursor, 0);

  assert.equal(applyKey(history, 'escape', NOW), true);
  assert.equal(history.cursor, null);
  assert.equal(applyKey(history, 'escape', NOW), false);
  assert.equal(applyKey(history, null, NOW), false);
});

test('近7天渲染为柱状图：峰值顶满、标出日期和客户端占比', () => {
  const lines = plain(buildHistorySection(historyFor('week'), { columns: 110, now: NOW }));

  assert.equal(lines.length, 8);
  assert.match(lines[0], /近7天/);
  assert.match(lines[0], /4\.05K Token · 45 条消息 · 日均 579 · \$405\.00/);
  assert.match(lines[1], /^ {2}3K │/);
  assert.match(lines[1], /█████/, '峰值那天柱子顶到最上面一行');
  assert.equal((lines[1].match(/█/g) || []).length, 5, '最上面一行只有峰值那天');
  assert.match(lines[6], /11\/5 +11\/6 +11\/7 +11\/8 +11\/9 +11\/10 +11\/11/);
  assert.match(lines[7], /Claude 3\.75K ━+ {2}Codex 300 ━+/);
});

test('过渡进行中柱子尚未长满、合计金额尚未滚到位', () => {
  const history = historyFor('week', { transitionAt: NOW });
  const start = plain(buildHistorySection(history, { columns: 110, now: NOW }));
  const done = plain(buildHistorySection(history, { columns: 110, now: NOW + TRANSITION_MS }));

  assert.match(start[0], /0 Token · 45 条消息/);
  assert.doesNotMatch(start[1], /█/);
  assert.match(done[0], /4\.05K Token/);
  assert.match(done[1], /█████/);
});

test('选中某一天时底部一行换成当天明细', () => {
  const lines = plain(buildHistorySection(historyFor('week', { cursor: 4 }), { columns: 110, now: NOW }));

  assert.match(lines[0], /Esc 取消/);
  assert.match(lines[7], /11\/9 周一 {2}1K Token · 10 条消息 {2}\$100\.00/);
  assert.match(lines[7], /Claude 700 ━+ {2}Codex 300 ━+/);

  const empty = plain(buildHistorySection(historyFor('week', { cursor: 0 }), { columns: 110, now: NOW }));
  assert.match(empty[7], /11\/5 周四 {2}0 Token · 0 条消息 {2}\$0\.00 {2}当天没有使用记录/);
});

test('本月柱子变窄时只标 1 号和逢 5 的日期', () => {
  const lines = plain(buildHistorySection(historyFor('month'), { columns: 60, now: NOW }));

  assert.equal(lines.length, 8);
  assert.match(lines[6], /11\/1 +5 +10/);
  assert.ok(lines.every(line => visualWidth(line) <= 110));
});

test('今年渲染为 4 行热力格，带月份刻度和图例', () => {
  const lines = plain(buildHistorySection(historyFor('year'), { columns: 120, now: NOW }));

  assert.equal(lines.length, 7);
  assert.ok(lines.slice(1, 5).every(line => /[▀▄]/.test(line)));
  assert.match(lines[5], /1月.*8月.*11月.*低 █████ 高/);
  assert.match(lines[6], /Claude 12\.75K/);
  // 45 周 × 2 列，加缩进不超过终端宽度
  assert.ok(lines.slice(1, 5).every(line => visualWidth(line) <= 120));
});

test('终端太矮时退到两行高的热力山脊', () => {
  for (const range of ['week', 'month', 'year']) {
    const lines = plain(buildHistorySection(historyFor(range), { columns: 110, compact: true, now: NOW }));
    assert.equal(lines.length, 4, range);
    assert.match(lines[1] + lines[2], /[⠁-⣿]/, `${range} 用盲文点阵画曲线`);
    assert.match(lines[1], /峰值/);
  }

  const year = plain(buildHistorySection(historyFor('year'), { columns: 110, compact: true, now: NOW }));
  assert.match(year[1], /峰值 8\/16 9K Token/);
  assert.match(year[2], /1\/1 – 11\/11/);
});

test('历史数据未就绪或没有记录时给出说明而不是空图', () => {
  const loading = plain(buildHistorySection(createHistoryState(null), { now: NOW }));
  assert.equal(loading.length, 2);
  assert.match(loading[1], /正在读取历史数据/);

  const failed = { ...createHistoryState(null), range: 'week', error: { message: 'tokscale 历史查询失败: boom' } };
  assert.match(plain(buildHistorySection(failed, { now: NOW }))[1], /boom/);

  const empty = { ...createHistoryState({ days: [] }), range: 'week' };
  const lines = plain(buildHistorySection(empty, { columns: 110, now: NOW }));
  assert.match(lines[lines.length - 1], /该范围内没有使用记录/);
});

test('看板带上历史状态后显示范围页签，矮终端自动换成山脊', () => {
  const state = createInitialState([], NOW);
  applyTokenResult(state, { entries: [], totalCost: 5, totalMessages: 5 }, NOW);

  const legacy = plain(renderDashboard(state, { columns: 120, rows: 60, now: NOW })).join('\n');
  assert.match(legacy, /今日消耗/, '不传历史状态时保持原样');

  const today = plain(renderDashboard(state, { columns: 120, rows: 60, now: NOW, history: historyFor('today') })).join('\n');
  assert.match(today, /消耗 {3}今日 {2}近7天 {2}本月 {2}今年/);

  const tall = plain(renderDashboard(state, { columns: 120, rows: 60, now: NOW, history: historyFor('week') }));
  assert.ok(tall.some(line => line.includes('│') && line.includes('3K')), '高终端画柱状图');

  const short = plain(renderDashboard(state, { columns: 120, rows: 7, now: NOW, history: historyFor('week') }));
  assert.ok(short.length <= 6);
  assert.ok(short.some(line => /峰值 11\/10 3K/.test(line)), '矮终端画山脊');
  assert.ok(short.every(line => visualWidth(line) < 120));
});
