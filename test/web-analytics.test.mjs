import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { normalizeAnalyticsReports, createAnalyticsService } from '../src/web/analytics.mjs';
import { buildObservedModelRows } from '../src/web/models.mjs';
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

test('本地观测按 provider 与 model 聚合并保留历史渠道', () => {
  const rows = buildObservedModelRows([
    { provider: 'Google', model: 'gemini', client: 'claude', sessionId: 's1', input: 1, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 5, lastActive: 10 },
    { provider: 'Google', model: 'gemini', client: 'codex', sessionId: 's2', input: 10, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, lastActive: 20 },
    { provider: 'OpenAI', model: 'gemini', client: 'claude', sessionId: 's3', input: 7, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, lastActive: 15 },
    { provider: 'Google', model: 'gemini', client: 'claude', sessionId: 's1', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, lastActive: 5 },
    { provider: '', model: 'ignored', client: 'claude', sessionId: 's4', input: 99 },
    { provider: 'Google', model: '', client: 'claude', sessionId: 's5', input: 99 },
    { provider: 'Legacy', model: 'old-model', client: 'cli', sessionId: 'old', input: 4, output: 1, lastActive: null },
  ]);
  assert.deepEqual(rows, [
    { provider: 'Google', model: 'gemini', clients: ['claude', 'codex'], sessionCount: 2, tokens: 27, lastActive: 20 },
    { provider: 'Legacy', model: 'old-model', clients: ['cli'], sessionCount: 1, tokens: 5, lastActive: null },
    { provider: 'OpenAI', model: 'gemini', clients: ['claude'], sessionCount: 1, tokens: 7, lastActive: 15 },
  ]);
});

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
      { session_id: 'relative', client: 'claude', workspace: '-Users-private-Documents-my-doc', workspace_label: '-Users-private-Documents-my-doc' },
    ],
    workspaceReport: { entries: [
      { workspaceKey: '/Users/private/code/llm-usage', workspaceLabel: 'llm-usage' },
      { workspaceKey: '-Users-private-code-llm-usage', workspaceLabel: '-Users-private-code-llm-usage' },
      { workspaceKey: '/Users/private/Documents/my-doc', workspaceLabel: 'Documents/my-doc' },
    ] },
  });
  assert.equal(snapshot.entries[0].workspace.label, 'llm-usage');
  assert.equal(snapshot.entries[1].workspace.label, 'my-doc');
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

test('跨天会话具备精确 dailyBuckets/hourlyBuckets 时严格按消息发生时间分桶，不把昨日用量砸进今天', () => {
  const dec12 = new Date(2026, 11, 12, 22, 0).getTime();
  const dec13 = new Date(2026, 11, 13, 9, 0).getTime();
  // 同一条跨天会话：12/12 消耗 900，12/13 消耗 100，lastActive 在 12/13
  const snapshot = normalizeAnalyticsReports({
    since: '2026-12-12',
    until: '2026-12-13',
    sessionReport: {
      entries: [entry('cross-day', 'claude', 'gpt-6', { input: 1000, messageCount: 10, cost: 10 })],
    },
    rawSessions: [
      { session_id: 'cross-day', client: 'claude', workspace: '/work/repo', created_at: dec12, last_active: dec13, title: '跨天会话' },
    ],
    graphReport: {
      contributions: [
        {
          date: '2026-12-12',
          totals: { tokens: 900, cost: 9, messages: 9 },
          clients: [{ client: 'claude', modelId: 'gpt-6', tokens: { input: 900, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 9, messages: 9 }],
        },
        {
          date: '2026-12-13',
          totals: { tokens: 100, cost: 1, messages: 1 },
          clients: [{ client: 'claude', modelId: 'gpt-6', tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 1, messages: 1 }],
        },
      ],
    },
    hourlyReport: {
      entries: [
        { hour: '2026-12-12 22:00', input: 900, output: 0, cacheRead: 0, cacheWrite: 0, cost: 9, messageCount: 9 },
        { hour: '2026-12-13 09:00', input: 100, output: 0, cacheRead: 0, cacheWrite: 0, cost: 1, messageCount: 1 },
      ],
    },
  });

  const exactTrend = buildAnalyticsTrend(snapshot.entries, snapshot.range, {
    dailyBuckets: snapshot.dailyBuckets,
    filters: { client: 'all', workspace: 'all', model: 'all' },
  });
  assert.equal(exactTrend.mode, 'message-time');
  assert.deepEqual(exactTrend.days.map(d => [d.date, d.tokens, d.cost]), [
    ['2026-12-12', 900, 9],
    ['2026-12-13', 100, 1],
  ]);

  // 按客户端/模型筛选仍保持精确按消息日期分桶
  const filteredTrend = buildAnalyticsTrend(snapshot.entries, snapshot.range, {
    dailyBuckets: snapshot.dailyBuckets,
    filters: { client: 'claude', workspace: 'all', model: 'gpt-6' },
  });
  assert.equal(filteredTrend.mode, 'message-time');
  assert.equal(filteredTrend.days[1].tokens, 100);

  // 按单个项目筛选时回退到会话最近活跃日归集
  const workspaceTrend = buildAnalyticsTrend(snapshot.entries, snapshot.range, {
    dailyBuckets: snapshot.dailyBuckets,
    filters: { client: 'all', workspace: snapshot.entries[0].workspace.id, model: 'all' },
  });
  assert.equal(workspaceTrend.mode, 'session-last-active');
  assert.equal(workspaceTrend.days[1].tokens, 1000);

  // 24 小时图未筛选时按真实消息小时分桶，不把 22:00 的 900 砸进 09:00
  const exactHours = buildAnalyticsHours(snapshot.entries, {
    hourlyBuckets: snapshot.hourlyBuckets,
    filters: { client: 'all', workspace: 'all', model: 'all' },
  });
  assert.equal(exactHours.mode, 'message-time');
  assert.equal(exactHours.hours[22].tokens, 900);
  assert.equal(exactHours.hours[9].tokens, 100);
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

test('拆分拉取路径跨日期范围共享元数据，且持久化磁盘缓存脱敏并支持重启秒开', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-analytics-cache-'));
  const cachePath = join(dir, 'analytics-cache-v1.json');
  let clock = new Date(2026, 11, 2, 12, 0).getTime();
  let sessionCalls = 0;
  let metadataCalls = 0;

  const fetchSessionReport = async ({ since }) => {
    sessionCalls++;
    return {
      sessionReport: { entries: [entry(`s-${since}`, 'claude', 'sonnet', { input: 100 })] },
      warnings: [],
      processingTimeMs: 5,
    };
  };
  const fetchMetadata = async () => {
    metadataCalls++;
    return {
      rawSessions: [
        { session_id: 's-2026-11-26', client: 'claude', workspace: '/Users/private/secret-repo', workspace_label: 'secret-repo', created_at: DEC_1_10 - 60000, last_active: DEC_1_10, title: '主会话' },
        { session_id: 's-2026-11-19', client: 'claude', workspace: '/Users/private/secret-repo', workspace_label: 'secret-repo', created_at: DEC_1_10 - 60000, last_active: DEC_1_10, title: '对比会话' },
      ],
      workspaceReport: { entries: [{ workspaceKey: '/Users/private/secret-repo', workspaceLabel: 'secret-repo' }] },
      warnings: [],
      processingTimeMs: 5,
    };
  };

  const first = createAnalyticsService({
    fetchSessionReport, fetchMetadata, cachePath, now: () => clock, ttlMs: 1000,
  });
  const a = await first.get({ since: '2026-11-26', until: '2026-12-02' });
  const b = await first.get({ since: '2026-11-19', until: '2026-11-25' });
  assert.equal(sessionCalls, 2);
  assert.equal(metadataCalls, 1, '切换日期范围应复用同一份元数据缓存');
  assert.equal(a.entries[0].workspace.label, 'secret-repo');
  assert.equal(b.entries[0].workspace.label, 'secret-repo');
  first.close();

  assert.equal(statSync(cachePath).mode & 0o777, 0o600, '磁盘缓存权限必须是 0600');
  const rawDisk = readFileSync(cachePath, 'utf-8');
  assert.equal(rawDisk.includes('/Users/private'), false, '磁盘缓存绝不能落盘原始绝对路径');
  assert.equal(JSON.parse(rawDisk).metadata.byId, undefined, '磁盘缓存只持久化 byComposite，不重复写 byId');

  // 模拟重启服务：从磁盘缓存零扫描秒开
  const restarted = createAnalyticsService({
    fetchSessionReport, fetchMetadata, cachePath, now: () => clock, ttlMs: 1000,
  });
  const warm = await restarted.get({ since: '2026-11-26', until: '2026-12-02' });
  assert.equal(warm.stale, false);
  assert.equal(sessionCalls, 2, '重启命中新鲜磁盘缓存不应重新扫描');
  assert.equal(metadataCalls, 1);

  // 过期后走 SWR：立刻返回旧快照并后台刷新
  clock += 1500;
  const stale = await restarted.get({ since: '2026-11-26', until: '2026-12-02' });
  assert.equal(stale.stale, true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sessionCalls, 3);
  assert.equal(metadataCalls, 2);
  restarted.close();
});

test('磁盘缓存懒加载、精确分桶跨范围共享且后台任务透传 background 标记', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-analytics-lazy-'));
  const cachePath = join(dir, 'analytics-cache-v1.json');
  let clock = new Date(2026, 11, 2, 12, 0).getTime();
  const bgFlags = [];
  let bucketCalls = 0;
  let sessionCalls = 0;

  const fetchSessionReport = async ({ since, background, includeBuckets }) => {
    sessionCalls++;
    bgFlags.push({ stage: 'session', since, background, includeBuckets });
    return {
      sessionReport: { entries: [entry(`s-${since}`, 'claude', 'sonnet', { input: 100 })] },
      warnings: [],
      processingTimeMs: 2,
    };
  };
  const fetchMetadata = async ({ background }) => {
    bgFlags.push({ stage: 'metadata', background });
    return { rawSessions: [], workspaceReport: { entries: [] }, warnings: [], processingTimeMs: 2 };
  };
  const fetchBuckets = async ({ background }) => {
    bucketCalls++;
    bgFlags.push({ stage: 'buckets', background });
    return {
      graphReport: {
        contributions: [
          { date: '2026-11-20', totals: { tokens: 50, cost: 1, messages: 1 }, clients: [] },
          { date: '2026-12-01', totals: { tokens: 100, cost: 2, messages: 2 }, clients: [] },
        ],
      },
      hourlyReport: {
        entries: [
          { hour: '2026-11-20 09:00', input: 50, output: 0, cacheRead: 0, cacheWrite: 0, cost: 1, messageCount: 1 },
          { hour: '2026-12-01 15:00', input: 100, output: 0, cacheRead: 0, cacheWrite: 0, cost: 2, messageCount: 2 },
        ],
      },
      warnings: [],
      processingTimeMs: 2,
    };
  };

  // 先写一份缓存到磁盘，但创建第二个服务时磁盘尚未就绪，验证确实到首次 get() 才读盘
  const writer = createAnalyticsService({
    fetchSessionReport, fetchMetadata, fetchBuckets, cachePath, now: () => clock, ttlMs: 1000,
  });
  const lazyReader = createAnalyticsService({
    fetchSessionReport, fetchMetadata, fetchBuckets, cachePath, now: () => clock, ttlMs: 1000,
  });

  // 冷启动无缓存时 prewarm 走前台速度（避免首屏久等），且两个日期范围共享同一次 fetchBuckets
  writer.prewarm();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(bucketCalls, 1, 'prewarm 两个日期范围应只调用一次 fetchBuckets');
  assert.equal(sessionCalls, 2);
  assert.ok(bgFlags.every(item => item.background === false), '彻底冷启动 prewarm 保持前台速度');
  assert.ok(bgFlags.filter(i => i.stage === 'session').every(i => i.includeBuckets === false), '提供 fetchBuckets 时会话查询不再重复拉分桶');

  // 切到第三范围（前台查询）：复用 buckets 缓存，仅跑 1 次 session 且 background: false
  bgFlags.length = 0;
  const third = await writer.get({ since: '2026-11-20', until: '2026-11-20' });
  assert.equal(bucketCalls, 1, 'TTL 内切换范围应复用共享 buckets');
  assert.deepEqual(third.dailyBuckets.map(d => [d.date, d.tokens]), [['2026-11-20', 50]]);
  assert.equal(third.hourlyBuckets[9].tokens, 50);
  assert.equal(third.hourlyBuckets[15].tokens, 0);
  assert.deepEqual(bgFlags, [{ stage: 'session', since: '2026-11-20', background: false, includeBuckets: false }]);

  // 强制刷新前台重拉 buckets
  bgFlags.length = 0;
  await writer.get({ since: '2026-11-20', until: '2026-11-20', refresh: true });
  assert.equal(bucketCalls, 2);
  assert.ok(bgFlags.every(item => item.background === false), 'refresh=true 应走前台调度');
  writer.close();

  // lazyReader 创建时磁盘尚无文件，现在首次 get() 懒加载应直接命中磁盘缓存（零新扫描）
  const beforeSessions = sessionCalls;
  const cached = await lazyReader.get({ since: '2026-11-20', until: '2026-11-20' });
  assert.equal(sessionCalls, beforeSessions, '懒加载首次 get 应直接命中后续落盘的缓存');
  assert.equal(cached.stale, false);

  // SWR 过期刷新走 background: true
  bgFlags.length = 0;
  clock += 1500;
  const stale = await lazyReader.get({ since: '2026-11-20', until: '2026-11-20' });
  assert.equal(stale.stale, true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(bgFlags.length > 0 && bgFlags.every(item => item.background === true), 'SWR 静默刷新应透传 background: true');
  lazyReader.close();
});
