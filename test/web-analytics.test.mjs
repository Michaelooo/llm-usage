import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { normalizeAnalyticsReports, createAnalyticsService } from '../src/web/analytics.mjs';
import {
  filterAnalyticsEntries,
  groupAnalyticsSessions,
  summarizeAnalyticsEntries,
  buildAnalyticsTrend,
  buildAnalyticsHours,
  buildProjectRows,
  buildModelRows,
  analyticsSessionsToCsv,
} from '../src/web/analytics-view.mjs';

const DEC_1_10 = new Date(2026, 11, 1, 10, 0).getTime();
const DEC_2_14 = new Date(2026, 11, 2, 14, 0).getTime();

function entry(sessionId, client, model, values) {
  return {
    sessionId, client, model, provider: `${client}-provider`,
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    messageCount: 0, cost: 0, performance: { totalDurationMs: 1000 }, ...values,
  };
}

function fixture() {
  const sessionReport = { entries: [
    entry('session-1', 'claude', 'sonnet', { input: 100, output: 50, cacheRead: 200, cacheWrite: 20, reasoning: 10, messageCount: 5, cost: 1.5 }),
    entry('session-1', 'claude', 'opus', { input: 20, output: 10, messageCount: 2, cost: .2 }),
    entry('session-1', 'codex', 'gpt', { input: 30, output: 10, messageCount: 3, cost: .3 }),
    entry('session-2', 'codex', 'gpt-mini', { input: 40, output: 10, cacheRead: 50, messageCount: 4, cost: .4 }),
  ] };
  const rawSessions = [
    { session_id: 'session-1', client: 'claude', workspace: '/Users/private/code/llm-usage', workspace_label: 'llm-usage', created_at: DEC_1_10 - 30 * 60000, last_active: DEC_1_10, duration_minutes: 30, title: '真实会话标题' },
    { session_id: 'session-1', client: 'codex', workspace: '/Users/private/code/other', workspace_label: 'other', created_at: DEC_2_14 - 5 * 60000, last_active: DEC_2_14, duration_minutes: 5, title: null },
  ];
  return normalizeAnalyticsReports({
    since: '2026-11-30', until: '2026-12-02', sessionReport, rawSessions,
    generatedAt: DEC_2_14, processingTimeMs: 25,
  });
}

test('规范化保留五类 Token、同 ID 跨客户端和未归属覆盖率', () => {
  const snapshot = fixture();
  assert.equal(snapshot.entries.length, 4);
  assert.equal(snapshot.entries[0].workspace.label, 'llm-usage');
  assert.equal(snapshot.entries[0].title, '真实会话标题');
  assert.equal(snapshot.entries[1].workspace.label, 'llm-usage', '同会话第二模型共享项目元数据');
  assert.equal(snapshot.entries[2].workspace.label, 'other', '同 ID 不同 client 不串项目');
  assert.equal(snapshot.entries[3].workspace, null);
  assert.equal(snapshot.entries[3].lastActive, null);

  assert.deepEqual(snapshot.totals, {
    input: 190, output: 80, cacheRead: 250, cacheWrite: 20, reasoning: 10,
    messages: 14, cost: 2.4, tokens: 550,
  });
  assert.deepEqual(snapshot.coverage, {
    sessionCount: 3, matchedSessionCount: 2, tokens: 550,
    matchedTokens: 450, unmatchedTokens: 100, matchedTokenPercent: 81.82,
  });
  assert.equal(JSON.stringify(snapshot).includes('/Users/private'), false);
  assert.equal(snapshot.entries[0].workspace.id.length, 16);
  assert.notEqual(snapshot.entries[0].workspace.id, snapshot.entries[2].workspace.id);
  assert.ok(snapshot.dimensions.workspaces.some(item => item.id === 'unassigned'));
});

test('空报告返回零值而不是抛错或伪造数据', () => {
  const snapshot = normalizeAnalyticsReports({
    since: '2026-12-01', until: '2026-12-02', sessionReport: { entries: [] }, rawSessions: [],
  });
  assert.equal(snapshot.totals.tokens, 0);
  assert.equal(snapshot.coverage.matchedTokenPercent, 100);
  assert.deepEqual(snapshot.entries, []);
  assert.deepEqual(snapshot.dimensions, { clients: [], models: [], workspaces: [] });
});

test('路径化 workspace_label 只保留最后一级目录名且不被 slug 条目覆盖', () => {
  const snapshot = normalizeAnalyticsReports({
    since: '2026-12-01', until: '2026-12-02',
    sessionReport: { entries: [
      entry('path', 'claude', 'sonnet', { input: 1 }),
      entry('relative', 'claude', 'sonnet', { input: 1 }),
    ] },
    rawSessions: [
      { session_id: 'path', client: 'claude', workspace: '-Users-private-code-llm-usage', workspace_label: '-Users-private-code-llm-usage' },
      { session_id: 'relative', client: 'claude', workspace: '-Users-private-Documents-notes', workspace_label: '-Users-private-Documents-notes' },
    ],
    workspaceReport: { entries: [
      { workspaceKey: '/Users/private/code/llm-usage', workspaceLabel: 'llm-usage' },
      { workspaceKey: '-Users-private-code-llm-usage', workspaceLabel: '-Users-private-code-llm-usage' },
      { workspaceKey: '/Users/private/Documents/notes', workspaceLabel: 'Documents/notes' },
    ] },
  });
  assert.equal(snapshot.entries[0].workspace.label, 'llm-usage');
  assert.equal(snapshot.entries[1].workspace.label, 'notes');
  assert.equal(JSON.stringify(snapshot).includes('-Users-private'), false);
});

test('会话时长以原始时间戳跨度为准，不继承异常 duration_minutes 单位', () => {
  const start = new Date(2026, 11, 2, 10, 0).getTime();
  const snapshot = normalizeAnalyticsReports({
    since: '2026-12-02', until: '2026-12-02',
    sessionReport: { entries: [
      entry('wall', 'claude', 'sonnet', { input: 1 }),
      entry('unknown', 'claude', 'sonnet', { input: 1 }),
    ] },
    rawSessions: [
      { session_id: 'wall', client: 'claude', created_at: start, last_active: start + 90 * 60000, duration_minutes: 90000 },
      { session_id: 'unknown', client: 'claude', created_at: start, last_active: null, duration_minutes: 5000 },
    ],
  });
  assert.equal(snapshot.entries[0].durationMinutes, 90);
  assert.equal(snapshot.entries[1].durationMinutes, null);
});

test('共享筛选与聚合使用同一份条目', () => {
  const snapshot = fixture();
  const projectId = snapshot.entries[0].workspace.id;
  assert.equal(filterAnalyticsEntries(snapshot, { client: 'codex', workspace: 'all', model: 'all' }).length, 2);
  assert.equal(filterAnalyticsEntries(snapshot, { client: 'all', workspace: projectId, model: 'all' }).length, 2);
  assert.deepEqual(filterAnalyticsEntries(snapshot, { client: 'all', workspace: 'unassigned', model: 'all' }).map(item => item.sessionId), ['session-2']);
  assert.equal(filterAnalyticsEntries(snapshot, { client: 'all', workspace: 'all', model: 'sonnet' }).length, 1);

  const sessions = groupAnalyticsSessions(snapshot.entries, { query: '', sort: 'recent' });
  assert.equal(sessions.length, 3);
  assert.equal(sessions[0].client, 'codex');
  assert.equal(sessions.at(-1).sessionId, 'session-2', '未知时间排在最近排序末尾');
  assert.equal(sessions.at(-1).durationMinutes, null, '缺失时长不能变成 0');
  assert.deepEqual(sessions.find(item => item.client === 'claude').models, ['sonnet', 'opus']);
  assert.equal(sessions.find(item => item.client === 'claude').tokens, 410);
  assert.equal(groupAnalyticsSessions(snapshot.entries, { query: 'llm-usage', sort: 'cost' }).length, 1);
  assert.equal(groupAnalyticsSessions(snapshot.entries, { query: '', sort: 'cost' })[0].client, 'claude');
});

test('汇总、归集趋势和小时分布显式排除未归期部分', () => {
  const snapshot = fixture();
  const summary = summarizeAnalyticsEntries(snapshot.entries);
  assert.equal(summary.tokens, 550);
  assert.equal(summary.sessionCount, 3);
  assert.equal(summary.durationMinutes, 35);
  assert.equal(summary.cacheShare, 49.09);

  const trend = buildAnalyticsTrend(snapshot.entries, { since: '2026-11-30', until: '2026-12-02' });
  assert.deepEqual(trend.days.map(day => day.tokens), [0, 410, 40]);
  assert.equal(trend.unattributedTokens, 100);
  const hours = buildAnalyticsHours(snapshot.entries);
  assert.equal(hours.hours[10].tokens, 410);
  assert.equal(hours.hours[14].tokens, 40);
  assert.equal(hours.unattributedTokens, 100);
});

test('项目与模型排行保留未归属并计算每千输出成本', () => {
  const snapshot = fixture();
  const projects = buildProjectRows(snapshot.entries);
  assert.equal(projects.length, 3);
  assert.equal(projects[0].label, 'llm-usage');
  assert.equal(projects[0].tokens, 410);
  assert.equal(projects.at(-1).id, 'unassigned');
  assert.equal(projects.at(-1).tokens, 100);

  const models = buildModelRows(snapshot.entries);
  assert.equal(models.length, 4);
  assert.equal(models[0].id, 'sonnet');
  assert.equal(models[0].costPer1KOutput, 30);
  assert.equal(models.find(item => item.id === 'gpt').sessionCount, 1);
});

test('CSV 中和公式、转义引号逗号换行且不包含绝对路径', () => {
  const sessions = groupAnalyticsSessions(fixture().entries, { query: '', sort: 'cost' });
  const titles = ['=HYPERLINK("x")', '+cmd', '-cmd', '@cmd', '引号 "x", 换行\nnext'];
  const dangerousSessions = titles.map((title, index) => ({
    ...sessions[index % sessions.length], id: `danger-${index}`, sessionId: `danger-${index}`, title,
  }));
  const csv = analyticsSessionsToCsv(dangerousSessions);

  assert.match(csv, /"'=HYPERLINK/);
  assert.match(csv, /"'\+cmd/);
  assert.match(csv, /"'-cmd/);
  assert.match(csv, /"'@cmd/);
  assert.match(csv, /"引号 ""x"", 换行\nnext"/);
  assert.equal(csv.includes('/Users/private'), false);
  assert.equal(csv.startsWith('﻿'), true);
});

function reportResult() {
  return { sessionReport: { entries: [] }, rawSessions: [], warnings: [], processingTimeMs: 1 };
}

test('分析范围拒绝非法日历、未来日期和起止倒置', async () => {
  const service = createAnalyticsService({ fetchReports: async () => reportResult(), now: () => new Date(2026, 11, 2).getTime() });
  const ranges = [
    ['bad', '2026-12-02'], ['2026-02-30', '2026-03-02'],
    ['2026-12-03', '2026-12-03'], ['2026-12-02', '2026-12-01'],
  ];
  for (const [since, until] of ranges) {
    await assert.rejects(service.get({ since, until }), error => {
      assert.match(error.message, /日期|范围|未来/);
      assert.equal(error.code, 'INVALID_ANALYTICS_RANGE');
      return true;
    });
  }
  service.close();
});

test('同范围并发共享一次扫描且不同范围不混用', async () => {
  const pending = new Map();
  const calls = [];
  const service = createAnalyticsService({
    fetchReports: ({ since, until, signal }) => {
      calls.push({ since, until, signal });
      return new Promise(resolve => pending.set(`${since}/${until}`, resolve));
    },
    now: () => new Date(2026, 11, 2).getTime(),
  });
  const current = Array.from({ length: 10 }, () => service.get({ since: '2026-11-26', until: '2026-12-02' }));
  const other = service.get({ since: '2026-12-01', until: '2026-12-02' });
  assert.equal(calls.length, 2);
  pending.get('2026-11-26/2026-12-02')(reportResult());
  pending.get('2026-12-01/2026-12-02')(reportResult());
  const snapshots = await Promise.all([...current, other]);
  assert.equal(snapshots[0].range.since, '2026-11-26');
  assert.equal(snapshots.at(-1).range.since, '2026-12-01');
  assert.equal(calls.length, 2);
  service.close();
});

test('新鲜缓存命中，stale 返回旧快照且只刷新一次，强制刷新等待新值', async () => {
  let clock = new Date(2026, 11, 2).getTime();
  let calls = 0;
  let release;
  const service = createAnalyticsService({
    fetchReports: async ({ signal }) => {
      calls++;
      if (calls === 2) return new Promise(resolve => { release = resolve; });
      return reportResult();
    },
    now: () => clock, ttlMs: 100,
  });
  const range = { since: '2026-11-26', until: '2026-12-02' };
  const first = await service.get(range);
  assert.equal(first.generatedAt, clock);
  await service.get(range);
  assert.equal(calls, 1, 'fresh 不重复扫描');

  clock += 101;
  const stale = await service.get(range);
  assert.equal(stale.stale, true);
  assert.equal(stale.generatedAt, first.generatedAt);
  await service.get(range);
  assert.equal(calls, 2, 'stale 后台刷新 single-flight');

  release(reportResult());
  await new Promise(resolve => setImmediate(resolve));
  const refreshed = await service.get({ ...range, refresh: true });
  assert.equal(refreshed.stale, false);
  assert.equal(refreshed.generatedAt, clock);
  assert.equal(calls, 3);
  service.close();
});

test('失败后可重试，close 中止所有扫描并拒绝新请求', async () => {
  let calls = 0;
  const signals = [];
  const service = createAnalyticsService({
    fetchReports: ({ signal }) => {
      calls++;
      signals.push(signal);
      if (calls === 1) return Promise.reject(new Error('private path /Users/private'));
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Tokscale 分析查询已中止')), { once: true });
      });
    },
    now: () => new Date(2026, 11, 2).getTime(),
  });
  const range = { since: '2026-11-26', until: '2026-12-02' };
  await assert.rejects(service.get(range), error => {
    assert.equal(error.message.includes('/Users/private'), false);
    return true;
  });
  const first = service.get(range);
  const second = service.get({ since: '2026-12-01', until: '2026-12-02' });
  assert.equal(calls, 3, '失败后的首次请求允许重试');
  service.close();
  await assert.rejects(first, /中止/);
  await assert.rejects(second, /中止/);
  assert.ok(signals.slice(1).every(signal => signal.aborted), 'close 只需中止仍在运行的扫描');
  await assert.rejects(service.get(range), /关闭/);
});
