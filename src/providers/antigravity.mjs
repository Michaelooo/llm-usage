import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_CLI_PATH = 'agy';
export const DEFAULT_MIN_INTERVAL_SEC = 300;
export const MIN_ALLOWED_INTERVAL_SEC = 60;
const DEFAULT_TIMEOUT_MS = 15_000;
const ERROR_COOLDOWN_MS = 60_000;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;

const AUTH_PATTERN = /login|sign[\s-]?in|unauthenticated|not logged in|credentials/i;
const NO_QUOTA_ACCOUNT_PATTERN = /api key|vertex|google cloud|enterprise|pay[- ]as[- ]you[- ]go/i;
const DOMAIN_ERROR = Symbol('antigravityDomainError');

const cache = new Map();
const inflight = new Map();

function domainError(message) {
  const error = new Error(message);
  error[DOMAIN_ERROR] = true;
  return error;
}

function createCleanEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('LLM_USAGE_')),
  );
}

export function resetAntigravityCache() {
  cache.clear();
  inflight.clear();
}

export function resolveAgyBinary(cliPath = DEFAULT_CLI_PATH, { home = homedir(), env = process.env } = {}) {
  const trimmed = typeof cliPath === 'string' && cliPath.trim() ? cliPath.trim() : DEFAULT_CLI_PATH;
  const expanded = trimmed === '~'
    ? home
    : trimmed.startsWith('~/')
      ? join(home, trimmed.slice(2))
      : trimmed;

  if (expanded.includes('/') || expanded.includes('\\')) {
    return existsSync(expanded) ? expanded : null;
  }

  const pathValue = typeof env?.PATH === 'string' ? env.PATH : '';
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, expanded);
    if (existsSync(candidate)) return candidate;
  }

  const fallback = join(home, '.local/bin', expanded);
  return existsSync(fallback) ? fallback : null;
}

function formatGroupPrefix(groupName, bucketId) {
  const name = typeof groupName === 'string' ? groupName.trim() : '';
  const id = typeof bucketId === 'string' ? bucketId.trim() : '';
  if (/gemini/i.test(name) || id.startsWith('gemini-')) return 'Gemini';
  if (/claude|gpt|third[- ]party/i.test(name) || id.startsWith('3p-')) return '三方';
  return name.replace(/\s*models?\s*$/i, '').trim().slice(0, 14) || '配额';
}

function windowRank(bucket) {
  const windowValue = typeof bucket?.window === 'string' ? bucket.window.trim().toLowerCase() : '';
  const name = typeof bucket?.name === 'string' ? bucket.name : '';
  if (windowValue === '5h' || /five\s*hour|5h/i.test(name)) return 0;
  if (windowValue === 'weekly' || /week/i.test(name)) return 1;
  return 2;
}

function formatWindowSuffix(bucket) {
  const rank = windowRank(bucket);
  if (rank === 0) return '5小时';
  if (rank === 1) return '周限额';
  const windowValue = typeof bucket?.window === 'string' ? bucket.window.trim() : '';
  const name = typeof bucket?.name === 'string' ? bucket.name.trim() : '';
  return windowValue || name || '限额';
}

function classifyFailureText(text) {
  if (AUTH_PATTERN.test(text)) {
    return domainError('Antigravity 未登录或登录已失效，请运行 agy login');
  }
  if (NO_QUOTA_ACCOUNT_PATTERN.test(text)) {
    return domainError('当前 Antigravity 账号类型不提供配额进度条（如 API Key 或按量计费账号）');
  }
  return domainError('Antigravity 未返回可识别的额度信息');
}

export function parseAntigravityUsage(rawStdout) {
  let data;
  try {
    data = JSON.parse(String(rawStdout ?? ''));
  } catch {
    throw domainError('Antigravity 未返回可识别的额度信息');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw domainError('Antigravity 未返回可识别的额度信息');
  }

  const commandData = data.command?.data;
  const groups = commandData?.groups;
  if (data.status !== 'SUCCESS' || !Array.isArray(groups) || groups.length === 0) {
    const text = [data.error, data.message, data.response, commandData?.description]
      .filter(value => typeof value === 'string' && value.trim())
      .join(' ');
    throw classifyFailureText(text);
  }

  const lines = [];
  for (const group of groups) {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    const sorted = buckets
      .map((bucket, index) => ({ bucket, index }))
      .sort((a, b) => windowRank(a.bucket) - windowRank(b.bucket) || a.index - b.index);

    for (const { bucket } of sorted) {
      if (typeof bucket?.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) {
        continue;
      }
      const remainingFraction = Math.max(0, Math.min(1, bucket.remaining_fraction));
      const prefix = formatGroupPrefix(group?.name, bucket?.id);
      const suffix = formatWindowSuffix(bucket);
      const line = {
        label: `${prefix} ${suffix}`,
        unit: '%',
        percent: Math.round((1 - remainingFraction) * 1000) / 10,
        remaining: Math.round(remainingFraction * 100),
      };
      if (
        typeof bucket.reset_time === 'string'
        && bucket.reset_time.trim()
        && Number.isFinite(Date.parse(bucket.reset_time))
      ) {
        line.resetTime = bucket.reset_time.trim();
      }
      lines.push(line);
    }
  }

  if (lines.length === 0) {
    throw domainError('Antigravity 未返回可识别的额度信息');
  }

  const plan = typeof commandData?.plan === 'string' ? commandData.plan.trim() : '';
  return {
    meta: plan ? `${plan} · agy CLI` : 'agy CLI',
    lines,
  };
}

function mapExecError(error) {
  if (error?.[DOMAIN_ERROR]) return error;
  if (error?.code === 'ENOENT') {
    return new Error('未找到 agy CLI，请先安装 Antigravity CLI 或在配置中指定 cli_path');
  }
  if (error?.killed || error?.code === 'ETIMEDOUT') {
    return new Error('agy usage 执行超时，请检查本机 Antigravity CLI 状态');
  }
  const output = `${error?.stderr || ''} ${error?.stdout || ''}`;
  if (AUTH_PATTERN.test(output)) {
    return new Error('Antigravity 未登录，请先运行 agy login');
  }
  return new Error('agy usage 执行失败（请确认已安装并登录 agy CLI）');
}

export default {
  name: 'Antigravity',
  color: '\x1b[34m',

  async fetch(config = {}, {
    execFileImpl,
    now = Date.now,
    home = homedir(),
    env = process.env,
    force = false,
  } = {}) {
    const configuredPath = (typeof config?.cli_path === 'string' && config.cli_path.trim()) || DEFAULT_CLI_PATH;
    const resolvedPath = resolveAgyBinary(configuredPath, { home, env });
    if (!resolvedPath && !execFileImpl) {
      throw new Error('未找到 agy CLI，请先安装 Antigravity CLI 或在配置中指定 cli_path');
    }

    const binary = resolvedPath || configuredPath;
    const minIntervalMs = Math.max(
      MIN_ALLOWED_INTERVAL_SEC,
      Number(config?.min_interval_sec) || DEFAULT_MIN_INTERVAL_SEC,
    ) * 1000;
    const cacheKey = binary;
    const cached = cache.get(cacheKey);
    const currentNow = now();

    if (!force) {
      if (cached?.result && currentNow - cached.fetchedAt < minIntervalMs) {
        return cached.result;
      }
      if (cached?.error && currentNow - cached.failedAt < Math.min(minIntervalMs, ERROR_COOLDOWN_MS)) {
        throw cached.error;
      }
      if (inflight.has(cacheKey)) {
        return inflight.get(cacheKey);
      }
    }

    const run = execFileImpl || execFileAsync;
    const promise = (async () => {
      try {
        const { stdout } = await run(binary, ['usage', '--json'], {
          timeout: DEFAULT_TIMEOUT_MS,
          maxBuffer: MAX_BUFFER_BYTES,
          env: createCleanEnv(env),
        });
        const result = parseAntigravityUsage(stdout);
        cache.set(cacheKey, { result, fetchedAt: now() });
        return result;
      } catch (error) {
        const mapped = mapExecError(error);
        cache.set(cacheKey, { error: mapped, failedAt: now() });
        throw mapped;
      }
    })();

    if (!force) {
      inflight.set(cacheKey, promise);
      promise.finally(() => {
        if (inflight.get(cacheKey) === promise) inflight.delete(cacheKey);
      }).catch(() => {});
    }

    return promise;
  },
};
