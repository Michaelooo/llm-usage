import { execFile, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const TOKSCALE_CLI_PATH = require.resolve('@tokscale/cli/bin.js');

function detectLinuxLibc() {
  const override = process.env.TOKSCALE_LIBC?.trim().toLowerCase();
  if (override === 'musl') return 'musl';
  if (override === 'gnu' || override === 'glibc') return 'gnu';
  const report = process.report?.getReport?.();
  if (report?.header?.glibcVersionRuntime) return 'gnu';
  if (Array.isArray(report?.sharedObjects) && report.sharedObjects.some(obj => obj.toLowerCase().includes('musl'))) {
    return 'musl';
  }
  return existsSync('/etc/alpine-release') ? 'musl' : 'gnu';
}

function platformBinaryPackage() {
  const { platform, arch } = process;
  if (platform === 'darwin') return arch === 'arm64' ? 'cli-darwin-arm64' : arch === 'x64' ? 'cli-darwin-x64' : null;
  if (platform === 'win32') return arch === 'arm64' ? 'cli-win32-arm64-msvc' : arch === 'x64' ? 'cli-win32-x64-msvc' : null;
  if (platform === 'linux') {
    const libc = detectLinuxLibc();
    if (arch === 'arm64') return libc === 'musl' ? 'cli-linux-arm64-musl' : 'cli-linux-arm64-gnu';
    if (arch === 'x64') return libc === 'musl' ? 'cli-linux-x64-musl' : 'cli-linux-x64-gnu';
  }
  return null;
}

function safeRealpath(filePath) {
  try { return realpathSync(filePath); } catch { return filePath; }
}

// 直接解析 @tokscale/cli-<platform> 下的原生 Rust 二进制，省去每次再启动一层 Node.js 包装进程（约 350ms/次）。
// 解析不到时自动回退到 node bin.js，保证跨平台与打包兼容。
export function resolveTokscaleCommand() {
  const pkg = platformBinaryPackage();
  if (pkg) {
    const binaryName = process.platform === 'win32' ? 'tokscale.exe' : 'tokscale';
    const cliDir = dirname(TOKSCALE_CLI_PATH);
    const scopeDir = resolve(cliDir, '..');
    const selfPath = safeRealpath(TOKSCALE_CLI_PATH);
    const candidates = [
      join(scopeDir, pkg, 'bin', binaryName),
      join(cliDir, 'node_modules', '@tokscale', pkg, 'bin', binaryName),
      join(scopeDir, 'node_modules', '@tokscale', pkg, 'bin', binaryName),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate) && safeRealpath(candidate) !== selfPath) {
        return { command: candidate, prefixArgs: [] };
      }
    }
  }
  return { command: process.execPath, prefixArgs: [TOKSCALE_CLI_PATH] };
}

const NATIVE_TOKSCALE = resolveTokscaleCommand();
const TASKPOLICY_PATH = '/usr/sbin/taskpolicy';
const HAS_TASKPOLICY = process.platform === 'darwin' && existsSync(TASKPOLICY_PATH);
const DEFAULT_ANALYTICS_CONCURRENCY = 2;

// macOS 后台任务通过 taskpolicy -c background 仅将 CPU 调度到能效 E 核（不附加
// PRIO_DARWIN_BG 的磁盘 I/O 限速），实测 tokscale 单次能耗可降 ~83%-86% 且输出字节完全一致；
// 前台交互查询与非 macOS 环境保持原命令直跑。
export function wrapBackgroundCommand(
  command,
  args,
  { background = false, platform = process.platform, hasTaskpolicy = HAS_TASKPOLICY } = {},
) {
  if (background && platform === 'darwin' && hasTaskpolicy) {
    return { command: TASKPOLICY_PATH, args: ['-c', 'background', command, ...args] };
  }
  return { command, args };
}

export function createConcurrencyGate(limit = DEFAULT_ANALYTICS_CONCURRENCY) {
  let active = 0;
  const queue = [];

  const drain = () => {
    while (active < limit && queue.length > 0) {
      const waiter = queue.shift();
      active++;
      waiter.grant();
    }
  };

  const acquire = ({ priority = false, signal } = {}) => {
    throwAnalyticsAbort(signal);
    if (active < limit) {
      active++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        grant() {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        reject(new Error('Tokscale 分析查询已中止'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (priority) queue.unshift(waiter);
      else queue.push(waiter);
    });
  };

  return {
    async run(fn, { priority = false, signal } = {}) {
      await acquire({ priority, signal });
      try {
        throwAnalyticsAbort(signal);
        return await fn();
      } finally {
        active--;
        drain();
      }
    },
  };
}

const ANALYTICS_GATE = createConcurrencyGate(DEFAULT_ANALYTICS_CONCURRENCY);

export function createTokscaleEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('LLM_USAGE_')),
  );
}

export async function fetchTodayTokenUsage({ offline = false, background = false } = {}) {
  try {
    const rawArgs = [...NATIVE_TOKSCALE.prefixArgs, '--json', '--today', '--no-spinner'];
    if (offline) rawArgs.push('--offline');
    const { command, args } = wrapBackgroundCommand(NATIVE_TOKSCALE.command, rawArgs, { background });
    const { stdout } = await execFileAsync(
      command,
      args,
      {
        maxBuffer: 20 * 1024 * 1024,
        env: createTokscaleEnv(),
      },
    );
    return JSON.parse(stdout);
  } catch (error) {
    const detail = error.stderr?.trim() || error.message;
    throw new Error(`tokscale 查询失败: ${detail}`);
  }
}

// 一次取回全部历史的每日明细，范围切换都在本地算，不为 7 天/本月/今年各查一遍
export async function fetchUsageHistory({ offline = false, background = false } = {}) {
  try {
    const rawArgs = [...NATIVE_TOKSCALE.prefixArgs, 'graph', '--no-spinner'];
    if (offline) rawArgs.push('--offline');
    const { command, args } = wrapBackgroundCommand(NATIVE_TOKSCALE.command, rawArgs, { background });
    const { stdout } = await execFileAsync(
      command,
      args,
      {
        maxBuffer: 64 * 1024 * 1024,
        env: createTokscaleEnv(),
      },
    );
    return JSON.parse(stdout);
  } catch (error) {
    const detail = error.stderr?.trim() || error.message;
    throw new Error(`tokscale 历史查询失败: ${detail}`);
  }
}

function throwAnalyticsAbort(signal) {
  if (signal?.aborted) throw new Error('Tokscale 分析查询已中止');
}

function analyticsWarnings(stderrs) {
  const text = stderrs.join('\n');
  const warnings = [];
  if (/partial|unpriced|stale pricing/i.test(text)) {
    warnings.push({ code: 'cost-partial', message: '部分用量未定价或价格已过期，费用为不完整的本地估算' });
  }
  if (/omit(?:ted)?|no supported usage|without usage/i.test(text)) {
    warnings.push({ code: 'usage-incomplete', message: '部分本地记录缺少可用 usage，Token 为当前可统计量' });
  }
  return warnings;
}

async function readAnalyticsJson({ stage, args, execFileImpl, signal, background = false, gate = ANALYTICS_GATE }) {
  throwAnalyticsAbort(signal);
  const useCustom = Boolean(execFileImpl);
  const run = execFileImpl || execFileAsync;
  const wrapped = useCustom
    ? { command: process.execPath, args: [TOKSCALE_CLI_PATH, ...args] }
    : wrapBackgroundCommand(NATIVE_TOKSCALE.command, [...NATIVE_TOKSCALE.prefixArgs, ...args], { background });
  const execute = async () => {
    try {
      const { stdout, stderr = '' } = await run(
        wrapped.command,
        wrapped.args,
        {
          maxBuffer: 64 * 1024 * 1024,
          env: createTokscaleEnv(),
          timeout: 120_000,
          signal,
        },
      );
      return { data: JSON.parse(stdout), stderr };
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw new Error('Tokscale 分析查询已中止');
      if (error instanceof SyntaxError) throw new Error(`Tokscale ${stage}不是有效 JSON`);
      throw new Error(`Tokscale ${stage}执行失败`);
    }
  };
  return gate.run(execute, { priority: !background, signal });
}

export async function fetchTokscaleGraphReport({
  since, until, execFileImpl, signal, background = false,
} = {}) {
  const args = ['graph', '--no-spinner', '--offline'];
  if (since) args.push('--since', since);
  if (until) args.push('--until', until);
  const graph = await readAnalyticsJson({
    stage: '每日精确趋势报告',
    args,
    execFileImpl,
    signal,
    background,
  });
  if (!Array.isArray(graph.data?.contributions)) throw new Error('Tokscale 每日趋势报告缺少 contributions 数组');
  return {
    graphReport: graph.data,
    warnings: analyticsWarnings([graph.stderr]),
  };
}

export async function fetchTokscaleHourlyReport({
  since, until, execFileImpl, signal, background = false,
} = {}) {
  const args = ['hourly', '--json', '--no-spinner', '--offline'];
  if (since) args.push('--since', since);
  if (until) args.push('--until', until);
  const hourly = await readAnalyticsJson({
    stage: '小时分布报告',
    args,
    execFileImpl,
    signal,
    background,
  });
  if (!Array.isArray(hourly.data?.entries)) throw new Error('Tokscale 小时分布报告缺少 entries 数组');
  return {
    hourlyReport: hourly.data,
    warnings: analyticsWarnings([hourly.stderr]),
  };
}

// 每日与小时分桶报告按全量拉取一次后可跨全部日期范围在内存按 since/until 切片复用
export async function fetchTokscaleBuckets({
  execFileImpl, signal, background = false,
} = {}) {
  const startedAt = Date.now();
  const [graphRes, hourlyRes] = await Promise.all([
    fetchTokscaleGraphReport({ execFileImpl, signal, background }).catch(error => {
      if (signal?.aborted || /中止/.test(error?.message || '')) throw error;
      return { graphReport: null, warnings: [] };
    }),
    fetchTokscaleHourlyReport({ execFileImpl, signal, background }).catch(error => {
      if (signal?.aborted || /中止/.test(error?.message || '')) throw error;
      return { hourlyReport: null, warnings: [] };
    }),
  ]);
  return {
    graphReport: graphRes.graphReport,
    hourlyReport: hourlyRes.hourlyReport,
    warnings: graphRes.warnings.concat(hourlyRes.warnings),
    processingTimeMs: Date.now() - startedAt,
  };
}

export async function fetchTokscaleSessionReport({
  since, until, execFileImpl, signal, background = false, includeBuckets = true,
}) {
  const startedAt = Date.now();
  const sessionPromise = readAnalyticsJson({
    stage: '会话模型报告',
    args: ['--since', since, '--until', until, '--group-by', 'client,session,model', '--json', '--no-spinner', '--offline'],
    execFileImpl, signal, background,
  });
  if (!includeBuckets) {
    const session = await sessionPromise;
    if (!Array.isArray(session.data?.entries)) throw new Error('Tokscale 会话模型报告缺少 entries 数组');
    return {
      sessionReport: session.data,
      graphReport: null,
      hourlyReport: null,
      warnings: analyticsWarnings([session.stderr]),
      processingTimeMs: Date.now() - startedAt,
    };
  }
  // 会话统计与按消息日期/小时分桶精确报告并行拉取（受全局并发上限节流，避免多子进程峰值飙高）
  const [session, graphRes, hourlyRes] = await Promise.all([
    sessionPromise,
    fetchTokscaleGraphReport({ since, until, execFileImpl, signal, background }).catch(error => {
      if (signal?.aborted || /中止/.test(error?.message || '')) throw error;
      return { graphReport: null, warnings: [] };
    }),
    fetchTokscaleHourlyReport({ since, until, execFileImpl, signal, background }).catch(error => {
      if (signal?.aborted || /中止/.test(error?.message || '')) throw error;
      return { hourlyReport: null, warnings: [] };
    }),
  ]);
  if (!Array.isArray(session.data?.entries)) throw new Error('Tokscale 会话模型报告缺少 entries 数组');
  return {
    sessionReport: session.data,
    graphReport: graphRes.graphReport,
    hourlyReport: hourlyRes.hourlyReport,
    warnings: analyticsWarnings([session.stderr]).concat(graphRes.warnings, hourlyRes.warnings),
    processingTimeMs: Date.now() - startedAt,
  };
}

// 原始会话元数据与项目目录与日期范围无关，独立并行拉取后可跨全部日期范围复用
export async function fetchTokscaleMetadata({
  execFileImpl, signal, background = false,
} = {}) {
  const startedAt = Date.now();
  const [raw, workspace] = await Promise.all([
    readAnalyticsJson({
      stage: '原始会话报告',
      args: ['report', '--no-summarize', '--json', '--offline'],
      execFileImpl, signal, background,
    }),
    readAnalyticsJson({
      stage: '项目聚合报告',
      args: ['models', '--group-by', 'workspace,model', '--merge-worktrees', '--json', '--no-spinner', '--offline'],
      execFileImpl, signal, background,
    }),
  ]);
  if (!Array.isArray(raw.data)) throw new Error('Tokscale 原始会话报告必须是数组');
  if (!Array.isArray(workspace.data?.entries)) throw new Error('Tokscale 项目聚合报告缺少 entries 数组');
  return {
    rawSessions: raw.data,
    workspaceReport: workspace.data,
    warnings: analyticsWarnings([raw.stderr, workspace.stderr]),
    processingTimeMs: Date.now() - startedAt,
  };
}

export async function fetchTokscaleAnalyticsReports({
  since, until, execFileImpl, signal, background = false,
}) {
  const startedAt = Date.now();
  const common = ['--since', since, '--until', until];
  const session = await readAnalyticsJson({
    stage: '会话模型报告',
    args: [...common, '--group-by', 'client,session,model', '--json', '--no-spinner', '--offline'],
    execFileImpl, signal, background,
  });
  if (!Array.isArray(session.data?.entries)) throw new Error('Tokscale 会话模型报告缺少 entries 数组');

  throwAnalyticsAbort(signal);
  const raw = await readAnalyticsJson({
    stage: '原始会话报告',
    args: ['report', ...common, '--no-summarize', '--json', '--offline'],
    execFileImpl, signal, background,
  });
  if (!Array.isArray(raw.data)) throw new Error('Tokscale 原始会话报告必须是数组');

  throwAnalyticsAbort(signal);
  const workspace = await readAnalyticsJson({
    stage: '项目聚合报告',
    args: ['models', ...common, '--group-by', 'workspace,model', '--merge-worktrees', '--json', '--no-spinner', '--offline'],
    execFileImpl, signal, background,
  });
  if (!Array.isArray(workspace.data?.entries)) throw new Error('Tokscale 项目聚合报告缺少 entries 数组');

  return {
    sessionReport: session.data,
    rawSessions: raw.data,
    workspaceReport: workspace.data,
    warnings: analyticsWarnings([session.stderr, raw.stderr, workspace.stderr]),
    processingTimeMs: Date.now() - startedAt,
  };
}

export function runTokscale(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(NATIVE_TOKSCALE.command, [...NATIVE_TOKSCALE.prefixArgs, ...args], {
      env: createTokscaleEnv(),
      stdio: 'inherit',
    });

    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (signal) {
        reject(new Error(`tokscale 被信号 ${signal} 终止`));
        return;
      }
      resolve(code ?? 1);
    });
  });
}
