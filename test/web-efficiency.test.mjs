import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  buildEfficiency,
  compareCost,
  manualCachePriceScope,
  previousCosts,
} from '../src/web/efficiency.mjs';

function row(id, client, values = {}) {
  return {
    id: `${client}:${id}`,
    sessionId: id,
    client,
    title: id,
    model: 'model',
    provider: 'provider',
    input: 100,
    output: 10,
    cacheRead: 20,
    cacheWrite: 5,
    reasoning: 0,
    messages: 4,
    messageCount: 4,
    cost: 1,
    tokens: 135,
    models: ['model'],
    durationMinutes: 1,
    ...values,
  };
}

test('效率分析按客户端和会话合并，并计算分位数与缓存口径', () => {
  const sessions = [
    row('a', 'codex', { cost: 1 }),
    row('b', 'codex', { cost: 3 }),
    row('c', 'codex', { cost: 5 }),
  ];
  const snapshot = { warnings: [] };
  const result = buildEfficiency(sessions, sessions, snapshot);
  assert.equal(result.costs.count, 3);
  assert.equal(result.costs.mean, 3);
  assert.equal(result.costs.median, 3);
  assert.equal(result.costs.p90, 5);
  assert.equal(result.cache.share, 20 / 125);
  assert.equal(result.cache.perMessage, 375 / 12);
  assert.equal(result.attention.length, 0, '小于 10 个样本不应误报');
});

test('等长周期变化区分无上期、零基数和价格未知', () => {
  assert.deepEqual(
    previousCosts(
      { entries: [] },
      { client: 'all', workspace: 'all', model: 'all' },
    ).count,
    0,
  );
  assert.equal(
    compareCost(
      { count: 1, mean: 2, sessions: 1 },
      { count: 0, sessions: 1 },
      'mean',
    ),
    '上期价格未知',
  );
  assert.equal(
    compareCost(
      { count: 1, mean: 2, sessions: 1 },
      { count: 1, mean: 0, sessions: 1 },
      'mean',
    ),
    '上期为零，无增长率',
  );
  assert.equal(
    compareCost(
      { count: 0, mean: null, sessions: 1 },
      { count: 1, mean: 2, sessions: 1 },
      'mean',
    ),
    '本期价格未知',
  );
  assert.equal(
    compareCost(
      { count: 1, mean: 0, sessions: 1 },
      { count: 1, mean: 0, sessions: 1 },
      'mean',
    ),
    '两期均为零',
  );
});

test('缓存节省缺少单价时明确原因，不把占比当命中率', () => {
  const sessions = [row('a', 'cursor', { cacheRead: 50, input: 10 })];
  const result = buildEfficiency(sessions, sessions, { warnings: [] });
  assert.equal(result.cache.share, null, '未知客户端输入口径不得计算占比');
  assert.match(result.cache.reason, /口径未核实/);
  assert.equal(result.cache.savings, null);
});

test('可比样本中极值只在规则阈值成立时出现', () => {
  const sessions = Array.from({ length: 10 }, (_, index) =>
    row(`s${index}`, 'codex', {
      cost: index === 9 ? 20 : 1,
      input: index === 9 ? 5000 : 100,
      cacheRead: index === 9 ? 0 : 20,
    }),
  );
  const result = buildEfficiency(sessions, sessions, { warnings: [] });
  assert.ok(result.attention.some((item) => item.session.sessionId === 's9'));
  assert.ok(
    result.attention[0].reasons.some((reason) => reason.metric === 'cost'),
  );
});

test('单一模型渠道允许手动试算，节省为负时显示额外支出', () => {
  const sessions = [row('a', 'codex', { cacheRead: 50, cacheWrite: 10, input: 20 })];
  assert.deepEqual(manualCachePriceScope(sessions), { model: 'model', provider: 'provider', eligible: true });
  const saved = buildEfficiency(sessions, sessions, { warnings: [] }, { manualPrices: { input: 3, cacheRead: 1, cacheWrite: 2 } });
  assert.equal(saved.cache.savings, (50 * 2 + 10 * 1) / 1e6);
  const extra = buildEfficiency(sessions, sessions, { warnings: [] }, { manualPrices: { input: 1, cacheRead: 3, cacheWrite: 2 } });
  assert.ok(extra.cache.savings < 0);
  assert.match(extra.cache.reason, /手动单价试算/);
  assert.equal(buildEfficiency(sessions, sessions, { warnings: [] }, { manualPrices: { input: -1, cacheRead: 0, cacheWrite: 0 } }).cache.savings, null);
});
