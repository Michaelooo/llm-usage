import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const TOKSCALE_CLI_PATH = require.resolve('@tokscale/cli/bin.js');

export function createTokscaleEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('LLM_USAGE_')),
  );
}

export async function fetchTodayTokenUsage() {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [TOKSCALE_CLI_PATH, '--json', '--today', '--no-spinner'],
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
export async function fetchUsageHistory() {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [TOKSCALE_CLI_PATH, 'graph', '--no-spinner'],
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

async function readAnalyticsJson({ stage, args, execFileImpl, signal }) {
  throwAnalyticsAbort(signal);
  try {
    const { stdout, stderr = '' } = await execFileImpl(
      process.execPath,
      [TOKSCALE_CLI_PATH, ...args],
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
}

export async function fetchTokscaleAnalyticsReports({
  since, until, execFileImpl = execFileAsync, signal,
}) {
  const startedAt = Date.now();
  const common = ['--since', since, '--until', until];
  const session = await readAnalyticsJson({
    stage: '会话模型报告',
    args: [...common, '--group-by', 'client,session,model', '--json', '--no-spinner', '--offline'],
    execFileImpl, signal,
  });
  if (!Array.isArray(session.data?.entries)) throw new Error('Tokscale 会话模型报告缺少 entries 数组');

  throwAnalyticsAbort(signal);
  const raw = await readAnalyticsJson({
    stage: '原始会话报告',
    args: ['report', ...common, '--no-summarize', '--json', '--offline'],
    execFileImpl, signal,
  });
  if (!Array.isArray(raw.data)) throw new Error('Tokscale 原始会话报告必须是数组');

  throwAnalyticsAbort(signal);
  const workspace = await readAnalyticsJson({
    stage: '项目聚合报告',
    args: ['models', ...common, '--group-by', 'workspace,model', '--merge-worktrees', '--json', '--no-spinner', '--offline'],
    execFileImpl, signal,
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
    const child = spawn(process.execPath, [TOKSCALE_CLI_PATH, ...args], {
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
