import { strict as assert } from 'node:assert';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import antigravity, {
  parseAntigravityUsage,
  resetAntigravityCache,
  resolveAgyBinary,
} from '../src/providers/antigravity.mjs';

beforeEach(() => {
  resetAntigravityCache();
});

const SAMPLE_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: '',
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.6863905191421509,
              reset_time: '2026-12-28T02:24:06Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.3788487911224365,
              reset_time: '2026-12-25T12:24:05Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 1,
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
});

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-antigravity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('parseAntigravityUsage: 解析 Gemini 与三方分组并按 5h 优先排序', () => {
  const parsed = parseAntigravityUsage(SAMPLE_USAGE_JSON);
  assert.equal(parsed.meta, 'agy CLI');
  assert.deepEqual(parsed.lines, [
    {
      label: 'Gemini 5小时',
      unit: '%',
      percent: 62.1,
      remaining: 38,
      resetTime: '2026-12-25T12:24:05Z',
    },
    {
      label: 'Gemini 周限额',
      unit: '%',
      percent: 31.4,
      remaining: 69,
      resetTime: '2026-12-28T02:24:06Z',
    },
    {
      label: '三方 5小时',
      unit: '%',
      percent: 0,
      remaining: 100,
    },
    {
      label: '三方 周限额',
      unit: '%',
      percent: 0,
      remaining: 100,
    },
  ]);

  const withPlan = JSON.parse(SAMPLE_USAGE_JSON);
  withPlan.command.data.plan = 'Google AI Pro';
  assert.equal(parseAntigravityUsage(JSON.stringify(withPlan)).meta, 'Google AI Pro · agy CLI');
});

test('parseAntigravityUsage: 处理未登录、API Key/按量账号、非法 JSON 和空分组', () => {
  assert.throws(
    () => parseAntigravityUsage(JSON.stringify({ status: 'ERROR', error: 'Not logged in, please sign in' })),
    /agy login/,
  );
  assert.throws(
    () => parseAntigravityUsage(JSON.stringify({ status: 'ERROR', response: 'Unavailable when using a Gemini API key' })),
    /API Key/,
  );
  assert.throws(
    () => parseAntigravityUsage(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [] } } })),
    /未返回可识别的额度信息/,
  );
  assert.throws(
    () => parseAntigravityUsage('not-json'),
    /未返回可识别的额度信息/,
  );
});

test('resolveAgyBinary: 优先 env.PATH、回退 home/.local/bin、支持 ~/ 展开且严格隔离', t => {
  const home = makeTempDir(t);
  const pathBin = join(home, 'custom-bin');
  const localBin = join(home, '.local/bin');
  mkdirSync(pathBin, { recursive: true });
  mkdirSync(localBin, { recursive: true });

  const localAgy = join(localBin, 'agy');
  writeFileSync(localAgy, '#!/bin/sh\n');
  chmodSync(localAgy, 0o755);

  assert.equal(resolveAgyBinary('agy', { home, env: { PATH: '' } }), localAgy);
  assert.equal(resolveAgyBinary('~/.local/bin/agy', { home, env: { PATH: '' } }), localAgy);
  assert.equal(resolveAgyBinary('agy', { home: join(home, 'empty'), env: { PATH: '' } }), null);

  const pathAgy = join(pathBin, 'agy');
  writeFileSync(pathAgy, '#!/bin/sh\n');
  chmodSync(pathAgy, 0o755);
  assert.equal(resolveAgyBinary('agy', { home, env: { PATH: pathBin } }), pathAgy);
});

test('fetch: 按 min_interval_sec 缓存、夹紧 60s 下限、支持 force 且剥离 LLM_USAGE_* 环境变量', async () => {
  let currentTime = 1_000_000;
  let calls = 0;
  let capturedEnv = null;
  let capturedArgs = null;

  const execFileImpl = async (_bin, args, opts) => {
    calls += 1;
    capturedArgs = args;
    capturedEnv = opts.env;
    return { stdout: SAMPLE_USAGE_JSON, stderr: '' };
  };

  const env = { PATH: '', LLM_USAGE_KIMI_API_KEY: 'secret-should-strip', HOME: '/tmp/home' };
  const opts = { execFileImpl, now: () => currentTime, home: '/nonexistent-home', env };

  const first = await antigravity.fetch({ cli_path: 'agy', min_interval_sec: 10 }, opts);
  assert.equal(calls, 1);
  assert.deepEqual(capturedArgs, ['usage', '--json']);
  assert.equal('LLM_USAGE_KIMI_API_KEY' in capturedEnv, false);
  assert.equal(capturedEnv.HOME, '/tmp/home');
  assert.equal(first.lines.length, 4);

  // 即使传入 min_interval_sec: 10，下限也被夹紧为 60s
  currentTime += 59_000;
  const cached = await antigravity.fetch({ cli_path: 'agy', min_interval_sec: 10 }, opts);
  assert.equal(calls, 1);
  assert.deepEqual(cached, first);

  currentTime += 2_000;
  await antigravity.fetch({ cli_path: 'agy', min_interval_sec: 10 }, opts);
  assert.equal(calls, 2);

  await antigravity.fetch({ cli_path: 'agy', min_interval_sec: 300 }, { ...opts, force: true });
  assert.equal(calls, 3);
});

test('fetch: 并发请求合并为一次子进程调用', async () => {
  let calls = 0;
  let release;
  const execFileImpl = () => {
    calls += 1;
    return new Promise(resolve => {
      release = () => resolve({ stdout: SAMPLE_USAGE_JSON, stderr: '' });
    });
  };
  const opts = { execFileImpl, home: '/nonexistent-home', env: { PATH: '' } };

  const p1 = antigravity.fetch({ cli_path: 'agy' }, opts);
  const p2 = antigravity.fetch({ cli_path: 'agy' }, opts);
  assert.equal(calls, 1);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, r2);
  assert.equal(calls, 1);
});

test('fetch: 失败冷却防连续重试，并准确映射 ENOENT、超时和未登录错误', async () => {
  let currentTime = 2_000_000;
  let calls = 0;
  let mode = 'enoent';
  const execFileImpl = async () => {
    calls += 1;
    if (mode === 'enoent') {
      const err = new Error('spawn ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
    if (mode === 'timeout') {
      const err = new Error('killed');
      err.killed = true;
      throw err;
    }
    const err = new Error('exit 1');
    err.stderr = 'Error: unauthenticated, please run login';
    throw err;
  };
  const opts = { execFileImpl, now: () => currentTime, home: '/nonexistent-home', env: { PATH: '' } };

  await assert.rejects(antigravity.fetch({ cli_path: 'agy' }, opts), /未找到 agy CLI/);
  assert.equal(calls, 1);

  // 冷却窗口内不重复调用
  currentTime += 30_000;
  await assert.rejects(antigravity.fetch({ cli_path: 'agy' }, opts), /未找到 agy CLI/);
  assert.equal(calls, 1);

  // 冷却到期后重试并映射超时
  currentTime += 31_000;
  mode = 'timeout';
  await assert.rejects(antigravity.fetch({ cli_path: 'agy' }, opts), /超时/);
  assert.equal(calls, 2);

  // force 绕过冷却并映射未登录
  mode = 'auth';
  await assert.rejects(antigravity.fetch({ cli_path: 'agy' }, { ...opts, force: true }), /agy login/);
  assert.equal(calls, 3);
});

test('antigravity provider 不暴露 listModels 或 probeModel', () => {
  assert.equal(antigravity.listModels, undefined);
  assert.equal(antigravity.probeModel, undefined);
});
