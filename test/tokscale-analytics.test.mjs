import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  createConcurrencyGate,
  fetchTokscaleAnalyticsReports,
  fetchTokscaleBuckets,
  fetchTokscaleMetadata,
  fetchTokscaleSessionReport,
  resolveTokscaleCommand,
  wrapBackgroundCommand,
} from '../src/tokscale.mjs';

const sessionReport = {
  entries: [{ sessionId: 'session-1', client: 'claude', model: 'sonnet', input: 10 }],
  totalInput: 10,
  processingTimeMs: 12,
};
const rawSessions = [{ session_id: 'session-1', client: 'claude', workspace_label: 'project' }];
const workspaceReport = { entries: [{ workspaceKey: '/work/project', workspaceLabel: 'project' }] };

function fakeExecutor(overrides = {}) {
  const calls = [];
  const execFileImpl = async (command, args, options) => {
    calls.push({ command, args, options });
    if (calls.length === 1) {
      return { stdout: JSON.stringify(sessionReport), stderr: overrides.firstStderr || '' };
    }
    if (calls.length === 2) {
      return { stdout: JSON.stringify(rawSessions), stderr: overrides.secondStderr || '' };
    }
    return { stdout: JSON.stringify(workspaceReport), stderr: overrides.thirdStderr || '' };
  };
  return { calls, execFileImpl };
}

test('分析查询使用固定离线与无摘要参数并顺序执行', async () => {
  const { calls, execFileImpl } = fakeExecutor();
  const controller = new AbortController();
  const result = await fetchTokscaleAnalyticsReports({
    since: '2026-11-03', until: '2026-12-02', execFileImpl, signal: controller.signal,
  });

  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].args.slice(1), [
    '--since', '2026-11-03', '--until', '2026-12-02',
    '--group-by', 'client,session,model', '--json', '--no-spinner', '--offline',
  ]);
  assert.deepEqual(calls[1].args.slice(1), [
    'report', '--since', '2026-11-03', '--until', '2026-12-02',
    '--no-summarize', '--json', '--offline',
  ]);
  assert.deepEqual(calls[2].args.slice(1), [
    'models', '--since', '2026-11-03', '--until', '2026-12-02',
    '--group-by', 'workspace,model', '--merge-worktrees', '--json', '--no-spinner', '--offline',
  ]);
  assert.equal(calls[2].options.signal, controller.signal);
  assert.equal(calls[0].options.signal, controller.signal);
  assert.equal(calls[1].options.signal, controller.signal);
  assert.equal(calls[0].options.env.LLM_USAGE_TOKEN, undefined);
  assert.deepEqual(result.sessionReport, sessionReport);
  assert.deepEqual(result.rawSessions, rawSessions);
  assert.deepEqual(result.workspaceReport, workspaceReport);
  assert.equal(typeof result.processingTimeMs, 'number');
});

test('已知 Tokscale 警告映射为安全代码，不透出原始 stderr', async () => {
  const rawWarning = 'tokscale: partial pricing at /Users/private/project\nWarning: 121 rollout files omit usage';
  const { execFileImpl } = fakeExecutor({ firstStderr: rawWarning, secondStderr: rawWarning });
  const result = await fetchTokscaleAnalyticsReports({
    since: '2026-11-03', until: '2026-12-02', execFileImpl,
  });

  assert.deepEqual(result.warnings.map(item => item.code).sort(), ['cost-partial', 'usage-incomplete']);
  assert.equal(JSON.stringify(result.warnings).includes('/Users/private'), false);
  assert.equal(JSON.stringify(result.warnings).includes(rawWarning), false);
});

test('报告 JSON 或原始会话结构非法时指出失败阶段', async () => {
  const badJson = async () => ({ stdout: '{bad', stderr: '' });
  await assert.rejects(
    fetchTokscaleAnalyticsReports({ since: '2026-11-03', until: '2026-12-02', execFileImpl: badJson }),
    /会话模型报告.*JSON/,
  );

  const badRaw = async (command, args) => args[1] === 'report'
    ? { stdout: '{}', stderr: '' }
    : { stdout: JSON.stringify(sessionReport), stderr: '' };
  await assert.rejects(
    fetchTokscaleAnalyticsReports({ since: '2026-11-03', until: '2026-12-02', execFileImpl: badRaw }),
    /原始会话报告.*数组/,
  );
});

test('首个报告后中止不会再启动原始会话扫描', async () => {
  const controller = new AbortController();
  let calls = 0;
  const execFileImpl = async () => {
    calls++;
    controller.abort();
    return { stdout: JSON.stringify(sessionReport), stderr: '' };
  };

  await assert.rejects(
    fetchTokscaleAnalyticsReports({
      since: '2026-11-03', until: '2026-12-02', execFileImpl, signal: controller.signal,
    }),
    /中止/,
  );
  assert.equal(calls, 1);
});

test('原生二进制解析可用且拆分元数据查询并行执行', async () => {
  const resolved = resolveTokscaleCommand();
  assert.equal(typeof resolved.command, 'string');
  assert.ok(resolved.command.length > 0);
  assert.ok(Array.isArray(resolved.prefixArgs));

  const seen = [];
  const execFileImpl = async (_cmd, args) => {
    seen.push(args.slice(1));
    if (args[1] === 'report') return { stdout: JSON.stringify(rawSessions), stderr: '' };
    if (args[1] === 'models') return { stdout: JSON.stringify(workspaceReport), stderr: '' };
    if (args[1] === 'graph') return { stdout: JSON.stringify({ contributions: [{ date: '2026-12-02', totals: { tokens: 10, cost: 0, messages: 1 }, clients: [] }] }), stderr: '' };
    if (args[1] === 'hourly') return { stdout: JSON.stringify({ entries: [{ hour: '2026-12-02 10:00', input: 10, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, messageCount: 1 }] }), stderr: '' };
    return { stdout: JSON.stringify(sessionReport), stderr: '' };
  };

  const [session, meta] = await Promise.all([
    fetchTokscaleSessionReport({ since: '2026-11-03', until: '2026-12-02', execFileImpl }),
    fetchTokscaleMetadata({ execFileImpl }),
  ]);
  assert.deepEqual(session.sessionReport, sessionReport);
  assert.equal(session.graphReport.contributions.length, 1);
  assert.equal(session.hourlyReport.entries.length, 1);
  assert.deepEqual(meta.rawSessions, rawSessions);
  assert.deepEqual(meta.workspaceReport, workspaceReport);
  assert.equal(seen.length, 5);
});

test('后台命令封装仅在 macOS 且可用 taskpolicy 时走 E 核调度', () => {
  const darwinBg = wrapBackgroundCommand('/bin/tokscale', ['--today'], {
    background: true, platform: 'darwin', hasTaskpolicy: true,
  });
  assert.equal(darwinBg.command, '/usr/sbin/taskpolicy');
  assert.deepEqual(darwinBg.args, ['-c', 'background', '/bin/tokscale', '--today']);

  const darwinFg = wrapBackgroundCommand('/bin/tokscale', ['--today'], {
    background: false, platform: 'darwin', hasTaskpolicy: true,
  });
  assert.deepEqual(darwinFg, { command: '/bin/tokscale', args: ['--today'] });

  const linuxBg = wrapBackgroundCommand('/bin/tokscale', ['--today'], {
    background: true, platform: 'linux', hasTaskpolicy: true,
  });
  assert.deepEqual(linuxBg, { command: '/bin/tokscale', args: ['--today'] });

  const noTool = wrapBackgroundCommand('/bin/tokscale', ['--today'], {
    background: true, platform: 'darwin', hasTaskpolicy: false,
  });
  assert.deepEqual(noTool, { command: '/bin/tokscale', args: ['--today'] });
});

test('并发限流门控限制同时执行数、优先放行前台任务且排队期支持中止', async () => {
  const gate = createConcurrencyGate(2);
  let active = 0;
  let peak = 0;
  const order = [];
  const releases = [];

  const startTask = (name, opts = {}) => gate.run(async () => {
    active++;
    peak = Math.max(peak, active);
    order.push(name);
    await new Promise(resolve => releases.push(resolve));
    active--;
    return name;
  }, opts);

  const t1 = startTask('bg-1');
  const t2 = startTask('bg-2');
  const abortedController = new AbortController();
  const tAborted = startTask('bg-aborted', { signal: abortedController.signal });
  const tBg3 = startTask('bg-3');
  const tFg = startTask('fg-priority', { priority: true });

  await Promise.resolve();
  assert.equal(peak, 2, '同时运行数不能超过上限 2');

  abortedController.abort();
  await assert.rejects(tAborted, /中止/);

  releases.shift()();
  await t1;
  await Promise.resolve();
  assert.deepEqual(order.slice(0, 3), ['bg-1', 'bg-2', 'fg-priority'], '前台任务应插队先于普通后台任务执行');

  while (releases.length > 0 || active > 0) {
    if (releases.length > 0) releases.shift()();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(await Promise.all([t2, tBg3, tFg]), ['bg-2', 'bg-3', 'fg-priority']);
  assert.equal(peak, 2);
});

test('includeBuckets=false 仅拉取会话报告，fetchTokscaleBuckets 拉取全量精确分桶', async () => {
  const seen = [];
  const execFileImpl = async (_cmd, args) => {
    seen.push(args.slice(1));
    if (args[1] === 'graph') return { stdout: JSON.stringify({ contributions: [{ date: '2026-12-02', totals: { tokens: 10, cost: 0, messages: 1 }, clients: [] }] }), stderr: '' };
    if (args[1] === 'hourly') return { stdout: JSON.stringify({ entries: [{ hour: '2026-12-02 10:00', input: 10, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, messageCount: 1 }] }), stderr: '' };
    return { stdout: JSON.stringify(sessionReport), stderr: '' };
  };

  const sessionOnly = await fetchTokscaleSessionReport({
    since: '2026-11-26', until: '2026-12-02', execFileImpl, includeBuckets: false,
  });
  assert.equal(seen.length, 1);
  assert.equal(sessionOnly.graphReport, null);
  assert.equal(sessionOnly.hourlyReport, null);

  const buckets = await fetchTokscaleBuckets({ execFileImpl });
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[1], ['graph', '--no-spinner', '--offline']);
  assert.deepEqual(seen[2], ['hourly', '--json', '--no-spinner', '--offline']);
  assert.equal(buckets.graphReport.contributions.length, 1);
  assert.equal(buckets.hourlyReport.entries.length, 1);
});
