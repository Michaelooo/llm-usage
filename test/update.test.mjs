import { strict as assert } from 'node:assert';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildDefaultConfig, resolveConfig } from '../src/config.mjs';
import {
  PACKAGE_NAME,
  checkForUpdates,
  compareVersions,
  fetchLatestVersion,
  formatUpdateHints,
  getInstalledVersion,
  isNewerVersion,
  performUpdate,
  readUpdateCache,
  shouldCheckForUpdates,
  swapDirectories,
  tokscaleBinaryPackageName,
} from '../src/update.mjs';

function makeTempDir(prefix, t) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function metadataFetch(latestByName) {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    const name = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
    return { ok: true, json: async () => ({ 'dist-tags': { latest: latestByName[name] } }) };
  };
  return { fetchImpl, calls };
}

test('版本比较按数字段，预发布低于同号正式版', () => {
  assert.equal(compareVersions('4.21.0', '4.5.3'), 1);
  assert.equal(compareVersions('4.5.3', '4.21.0'), -1);
  assert.equal(compareVersions('v4.21.0', '4.21.0'), 0);
  assert.equal(compareVersions('1.0.0-beta', '1.0.0'), -1);
  assert.equal(compareVersions('1.0.0', '1.0.0-beta'), 1);
  assert.equal(isNewerVersion('0.3.2', '0.3.1'), true);
  assert.equal(isNewerVersion(null, '0.3.1'), false);
});

test('fetchLatestVersion 读取 dist-tags.latest 并编码 scope', async () => {
  const requested = [];
  const fetchImpl = async url => {
    requested.push(url);
    return { ok: true, json: async () => ({ 'dist-tags': { latest: '4.22.0' } }) };
  };

  assert.equal(
    await fetchLatestVersion('@tokscale/cli', { registry: 'https://registry.test', fetchImpl }),
    '4.22.0',
  );
  assert.deepEqual(requested, ['https://registry.test/@tokscale%2Fcli']);
});

test('网络异常或非 2xx 时静默返回 null', async () => {
  const offline = async () => { throw new Error('offline'); };
  const notFound = async () => ({ ok: false, status: 500, json: async () => ({}) });

  assert.equal(await fetchLatestVersion(PACKAGE_NAME, { fetchImpl: offline }), null);
  assert.equal(await fetchLatestVersion(PACKAGE_NAME, { fetchImpl: notFound }), null);
});

test('检查结果按天缓存，当天不重复请求，跨天重新请求', async t => {
  const dir = makeTempDir('llm-usage-update-', t);
  const cachePath = join(dir, '.update-check.json');
  const now = new Date('2026-11-11T10:00:00+08:00').getTime();
  const { fetchImpl, calls } = metadataFetch({
    [PACKAGE_NAME]: '0.3.2',
    '@tokscale/cli': '4.22.0',
    '@tokscale/cli-test': '4.22.0',
  });
  const base = {
    currentVersion: '0.3.1', tokscaleVersion: '4.21.0', binaryPackage: '@tokscale/cli-test', cachePath, fetchImpl,
  };

  const first = await checkForUpdates({ ...base, now });
  assert.equal(first.tool.hasUpdate, true);
  assert.equal(first.tokscale.hasUpdate, true);
  assert.equal(first.tokscale.installable, true);
  assert.equal(first.fromCache, false);
  assert.equal(calls.length, 3, '工具、主包、平台包各查一次');
  assert.equal(readUpdateCache(cachePath, now).toolLatest, '0.3.2');

  const cached = await checkForUpdates({ ...base, now: now + 1000 });
  assert.equal(cached.fromCache, true);
  assert.equal(cached.tool.hasUpdate, true);
  assert.equal(calls.length, 3);

  await checkForUpdates({ ...base, now: now + 24 * 3600 * 1000 });
  assert.equal(calls.length, 6);
});

test('平台包未同步时标记为暂不可升级', async t => {
  const dir = makeTempDir('llm-usage-update-', t);
  const cachePath = join(dir, '.update-check.json');
  const now = new Date('2026-11-11T10:00:00+08:00').getTime();
  const { fetchImpl } = metadataFetch({
    [PACKAGE_NAME]: '0.3.1',
    '@tokscale/cli': '4.22.0',
    '@tokscale/cli-test': '4.21.0',
  });

  const result = await checkForUpdates({
    currentVersion: '0.3.1',
    tokscaleVersion: '4.21.0',
    binaryPackage: '@tokscale/cli-test',
    cachePath,
    fetchImpl,
    now,
  });
  assert.equal(result.tokscale.hasUpdate, true);
  assert.equal(result.tokscale.binaryLatest, '4.21.0');
  assert.equal(result.tokscale.installable, false);
});

test('旧缓存缺少平台包字段时重新检查', async t => {
  const dir = makeTempDir('llm-usage-update-', t);
  const cachePath = join(dir, '.update-check.json');
  const now = new Date('2026-11-11T10:00:00+08:00').getTime();
  const date = new Date(now);
  const pad = value => String(value).padStart(2, '0');
  writeFileSync(cachePath, JSON.stringify({
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    checkedAt: new Date(now).toISOString(),
    toolLatest: '0.3.2',
    tokscaleLatest: '4.22.0',
  }), 'utf-8');
  const { fetchImpl, calls } = metadataFetch({
    [PACKAGE_NAME]: '0.3.2',
    '@tokscale/cli': '4.22.0',
    '@tokscale/cli-test': '4.22.0',
  });

  const result = await checkForUpdates({
    currentVersion: '0.3.1',
    tokscaleVersion: '4.21.0',
    binaryPackage: '@tokscale/cli-test',
    cachePath,
    fetchImpl,
    now,
  });
  assert.equal(result.fromCache, false);
  assert.equal(calls.length, 3);
});

test('网络不可达时降级为无更新，并把当天失败结果也缓存', async t => {
  const dir = makeTempDir('llm-usage-update-', t);
  const cachePath = join(dir, '.update-check.json');
  const now = new Date('2026-11-11T10:00:00+08:00').getTime();
  const fetchImpl = async () => { throw new Error('offline'); };

  const result = await checkForUpdates({
    currentVersion: '0.3.1', tokscaleVersion: '4.21.0', cachePath, fetchImpl, now,
  });
  assert.equal(result.tool.latest, null);
  assert.equal(result.tool.hasUpdate, false);
  assert.equal(result.tokscale.hasUpdate, false);
  assert.equal(readUpdateCache(cachePath, now).toolLatest, null);
});

test('提示文案只包含确实有新版本的组件', () => {
  const toolOnly = {
    tool: { current: '0.3.1', latest: '0.3.2', hasUpdate: true },
    tokscale: { current: '4.21.0', latest: '4.21.0', hasUpdate: false },
  };
  assert.deepEqual(formatUpdateHints(toolOnly), [
    '有新版本 0.3.2（当前 0.3.1），运行 llm-usage --update 升级',
  ]);

  assert.deepEqual(formatUpdateHints(null), []);
  assert.deepEqual(formatUpdateHints({
    tool: { current: '0.3.2', latest: '0.3.2', hasUpdate: false },
    tokscale: { current: '4.21.0', latest: '4.22.0', hasUpdate: true, binaryLatest: '4.22.0', installable: true },
  }), ['内置 tokscale 有新版本 4.22.0（当前 4.21.0），运行 llm-usage --update 升级']);

  // 主包已发布、平台包还没跟上：不能直接说“运行 --update 升级”
  assert.deepEqual(formatUpdateHints({
    tool: { current: '0.3.2', latest: '0.3.2', hasUpdate: false },
    tokscale: { current: '4.21.0', latest: '4.22.0', hasUpdate: true, binaryLatest: '4.21.0', installable: false },
  }), ['内置 tokscale 4.22.0 已发布，当前平台二进制包尚未同步（当前 4.21.0），同步后可运行 llm-usage --update 升级']);
});

test('平台包名按系统和架构映射', () => {
  assert.equal(tokscaleBinaryPackageName('darwin', 'arm64'), '@tokscale/cli-darwin-arm64');
  assert.equal(tokscaleBinaryPackageName('darwin', 'x64'), '@tokscale/cli-darwin-x64');
  assert.equal(tokscaleBinaryPackageName('win32', 'x64'), '@tokscale/cli-win32-x64-msvc');
  assert.equal(tokscaleBinaryPackageName('win32', 'arm64'), '@tokscale/cli-win32-arm64-msvc');
  assert.equal(tokscaleBinaryPackageName('linux', 'x64', true), '@tokscale/cli-linux-x64-gnu');
  assert.equal(tokscaleBinaryPackageName('linux', 'arm64', false), '@tokscale/cli-linux-arm64-musl');
  assert.equal(tokscaleBinaryPackageName('android', 'arm64'), '@tokscale/cli-android-arm64');
  assert.equal(tokscaleBinaryPackageName('freebsd', 'x64'), null);
});

test('JSON、管道、CI 和关闭开关时跳过版本检查', () => {
  const check = options => shouldCheckForUpdates(options);

  assert.equal(check({ args: {}, env: {}, stream: { isTTY: true } }), true);
  assert.equal(check({ args: { json: true }, env: {}, stream: { isTTY: true } }), false);
  assert.equal(check({ args: {}, env: {}, stream: { isTTY: false } }), false);
  assert.equal(check({ args: {}, env: { CI: 'true' }, stream: { isTTY: true } }), false);
  assert.equal(check({ args: {}, env: { LLM_USAGE_UPDATE_CHECK: '0', CI: '0' }, stream: { isTTY: true } }), true);
  assert.equal(check({ args: {}, env: { LLM_USAGE_NO_UPDATE_CHECK: '1' }, stream: { isTTY: true } }), false);
});

test('swapDirectories 成功时替换目录并清掉备份', t => {
  const root = makeTempDir('llm-usage-swap-', t);
  const appDir = join(root, 'app');
  const stageDir = join(root, 'stage');
  mkdirSync(appDir);
  mkdirSync(stageDir);
  writeFileSync(join(appDir, 'marker'), 'old');
  writeFileSync(join(stageDir, 'marker'), 'new');

  swapDirectories(appDir, stageDir, { suffix: 'test' });

  assert.equal(readFileSync(join(appDir, 'marker'), 'utf-8'), 'new');
  assert.equal(existsSync(`${appDir}.backup-test`), false);
});

test('swapDirectories 替换失败时恢复原目录', t => {
  const root = makeTempDir('llm-usage-swap-', t);
  const appDir = join(root, 'app');
  const stageDir = join(root, 'stage');
  mkdirSync(appDir);
  mkdirSync(stageDir);
  writeFileSync(join(appDir, 'marker'), 'old');
  writeFileSync(join(stageDir, 'marker'), 'new');

  let renameCalls = 0;
  const rename = (from, to) => {
    renameCalls += 1;
    // 第二次 rename 是 stage -> app，模拟交换时失败
    if (renameCalls === 2) throw new Error('rename failed');
    renameSync(from, to);
  };

  assert.throws(() => swapDirectories(appDir, stageDir, { rename, suffix: 'test' }), /rename failed/);
  assert.equal(readFileSync(join(appDir, 'marker'), 'utf-8'), 'old');
  assert.equal(readFileSync(join(stageDir, 'marker'), 'utf-8'), 'new');
});

test('performUpdate 已是最新版本时不下载、不替换', async t => {
  const root = makeTempDir('llm-usage-update-', t);
  const { fetchImpl } = metadataFetch({ [PACKAGE_NAME]: '0.3.1', '@tokscale/cli': '4.21.0' });
  let downloaded = false;

  const result = await performUpdate({
    appDir: join(root, 'app'),
    currentVersion: '0.3.1',
    fetchImpl,
    download: async () => { downloaded = true; },
  });

  assert.equal(result.updated, false);
  assert.equal(downloaded, false);
});

test('performUpdate 成功后复制旧文件、装入新入口并写版本戳', async t => {
  const root = makeTempDir('llm-usage-update-', t);
  const appDir = join(root, 'app');
  mkdirSync(appDir);
  writeFileSync(join(appDir, 'marker'), 'old');
  const { fetchImpl } = metadataFetch({ [PACKAGE_NAME]: '0.3.2', '@tokscale/cli': '4.22.0' });

  const result = await performUpdate({
    appDir,
    currentVersion: '0.3.1',
    now: Date.parse('2026-11-11T10:00:00+08:00'),
    fetchImpl,
    download: async () => join(root, 'fake.tgz'),
    extract: async ({ targetDir }) => {
      mkdirSync(join(targetDir, 'bin'), { recursive: true });
      writeFileSync(join(targetDir, 'bin/llm-usage.mjs'), '// new entry');
    },
    install: async ({ cwd }) => {
      mkdirSync(join(cwd, 'node_modules/@tokscale/cli'), { recursive: true });
    },
  });

  assert.equal(result.updated, true);
  assert.equal(result.from, '0.3.1');
  assert.equal(result.to, '0.3.2');
  assert.equal(readFileSync(join(appDir, 'marker'), 'utf-8'), 'old');
  assert.equal(readFileSync(join(appDir, 'bin/llm-usage.mjs'), 'utf-8'), '// new entry');
  assert.deepEqual(
    JSON.parse(readFileSync(join(appDir, '.install-stamp.json'), 'utf-8')),
    { version: '0.3.2', installedAt: new Date(Date.parse('2026-11-11T10:00:00+08:00')).toISOString() },
  );
  assert.equal(readdirSync(root).some(name => name.includes('.staging-')), false);
});

test('performUpdate 依赖安装失败时保留原目录可用', async t => {
  const root = makeTempDir('llm-usage-update-', t);
  const appDir = join(root, 'app');
  mkdirSync(appDir);
  writeFileSync(join(appDir, 'marker'), 'old');
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ version: '0.3.1' }));
  const { fetchImpl } = metadataFetch({ [PACKAGE_NAME]: '0.3.2', '@tokscale/cli': '4.22.0' });

  await assert.rejects(performUpdate({
    appDir,
    currentVersion: '0.3.1',
    fetchImpl,
    download: async () => join(root, 'fake.tgz'),
    extract: async () => {},
    install: async () => { throw new Error('npm install failed'); },
  }), /npm install failed/);

  assert.equal(readFileSync(join(appDir, 'marker'), 'utf-8'), 'old');
  assert.equal(JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf-8')).version, '0.3.1');
  assert.equal(readdirSync(root).some(name => name.includes('.staging-')), false);
});

test('performUpdate 在工具已最新但 tokscale 有更新时只重建依赖', async t => {
  const root = makeTempDir('llm-usage-deps-', t);
  const appDir = join(root, 'app');
  mkdirSync(join(appDir, 'bin'), { recursive: true });
  writeFileSync(join(appDir, 'bin/llm-usage.mjs'), '// current entry');
  writeFileSync(join(appDir, 'marker'), 'old');
  writeFileSync(join(appDir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
  const { fetchImpl } = metadataFetch({ [PACKAGE_NAME]: '0.3.3', '@tokscale/cli': '4.22.0' });
  const actions = { downloaded: false, extracted: false, verified: null, sawLockfile: true };

  const result = await performUpdate({
    appDir,
    currentVersion: '0.3.3',
    tokscaleVersion: '4.21.0',
    now: Date.parse('2026-11-12T15:30:00+08:00'),
    fetchImpl,
    download: async () => { actions.downloaded = true; return join(root, 'fake.tgz'); },
    extract: async () => { actions.extracted = true; },
    install: async ({ cwd }) => {
      actions.sawLockfile = existsSync(join(cwd, 'package-lock.json'));
      mkdirSync(join(cwd, 'node_modules/@tokscale/cli'), { recursive: true });
      writeFileSync(join(cwd, 'node_modules/@tokscale/cli/package.json'), JSON.stringify({ version: '4.22.0' }));
    },
    verify: async options => { actions.verified = options; },
  });

  assert.equal(result.updated, true);
  assert.equal(result.dependencyOnly, true);
  assert.equal(result.version, '0.3.3');
  assert.deepEqual(result.tokscale, { from: '4.21.0', to: '4.22.0' });
  assert.equal(actions.downloaded, false, '不重新下载工具包');
  assert.equal(actions.extracted, false);
  assert.equal(actions.sawLockfile, false, '旧锁文件不参与依赖解析');
  assert.equal(actions.verified.version, '4.22.0');
  assert.equal(readFileSync(join(appDir, 'marker'), 'utf-8'), 'old', '用户文件原样保留');
  assert.equal(readFileSync(join(appDir, 'bin/llm-usage.mjs'), 'utf-8'), '// current entry');
  assert.deepEqual(
    JSON.parse(readFileSync(join(appDir, '.install-stamp.json'), 'utf-8')),
    { version: '0.3.3', installedAt: new Date(Date.parse('2026-11-12T15:30:00+08:00')).toISOString() },
  );
  assert.equal(readdirSync(root).some(name => name.includes('.staging-')), false);
});

test('平台包未同步时直接返回暂不可升级，不做任何安装', async t => {
  const root = makeTempDir('llm-usage-deps-', t);
  const appDir = join(root, 'app');
  mkdirSync(join(appDir, 'bin'), { recursive: true });
  writeFileSync(join(appDir, 'bin/llm-usage.mjs'), '// current entry');
  writeFileSync(join(appDir, 'marker'), 'old');
  const { fetchImpl } = metadataFetch({
    [PACKAGE_NAME]: '0.3.6',
    '@tokscale/cli': '4.22.0',
    '@tokscale/cli-test': '4.21.0',
  });
  const actions = { installed: false, downloaded: false };

  const result = await performUpdate({
    appDir,
    currentVersion: '0.3.6',
    tokscaleVersion: '4.21.0',
    binaryPackage: '@tokscale/cli-test',
    fetchImpl,
    download: async () => { actions.downloaded = true; },
    install: async () => { actions.installed = true; },
  });

  assert.equal(result.updated, false);
  assert.deepEqual(result.tokscaleBlocked, { current: '4.21.0', latest: '4.22.0', binaryLatest: '4.21.0' });
  assert.equal(actions.installed, false, '平台包没同步时完全不碰 node_modules');
  assert.equal(actions.downloaded, false);
  assert.equal(readFileSync(join(appDir, 'marker'), 'utf-8'), 'old');
  assert.equal(readdirSync(root).some(name => name.includes('.staging-')), false);
});

test('依赖装完版本没有前进时中止并保留原目录', async t => {
  const root = makeTempDir('llm-usage-deps-', t);
  const appDir = join(root, 'app');
  mkdirSync(join(appDir, 'bin'), { recursive: true });
  writeFileSync(join(appDir, 'bin/llm-usage.mjs'), '// current entry');
  writeFileSync(join(appDir, 'marker'), 'old');
  const { fetchImpl } = metadataFetch({ [PACKAGE_NAME]: '0.3.3', '@tokscale/cli': '4.22.0' });

  await assert.rejects(performUpdate({
    appDir,
    currentVersion: '0.3.3',
    tokscaleVersion: '4.21.0',
    fetchImpl,
    install: async ({ cwd }) => {
      mkdirSync(join(cwd, 'node_modules/@tokscale/cli'), { recursive: true });
      writeFileSync(join(cwd, 'node_modules/@tokscale/cli/package.json'), JSON.stringify({ version: '4.21.0' }));
    },
    verify: async () => {},
  }), /依赖升级未生效/);

  assert.equal(readFileSync(join(appDir, 'marker'), 'utf-8'), 'old');
  assert.equal(readdirSync(root).some(name => name.includes('.staging-')), false);
});

test('tokscale 冒烟校验失败时中止并保留原目录', async t => {
  const root = makeTempDir('llm-usage-deps-', t);
  const appDir = join(root, 'app');
  mkdirSync(join(appDir, 'bin'), { recursive: true });
  writeFileSync(join(appDir, 'bin/llm-usage.mjs'), '// current entry');
  writeFileSync(join(appDir, 'marker'), 'old');
  const { fetchImpl } = metadataFetch({ [PACKAGE_NAME]: '0.3.3', '@tokscale/cli': '4.22.0' });

  await assert.rejects(performUpdate({
    appDir,
    currentVersion: '0.3.3',
    tokscaleVersion: '4.21.0',
    fetchImpl,
    install: async ({ cwd }) => {
      mkdirSync(join(cwd, 'node_modules/@tokscale/cli'), { recursive: true });
      writeFileSync(join(cwd, 'node_modules/@tokscale/cli/package.json'), JSON.stringify({ version: '4.22.0' }));
    },
    verify: async () => { throw new Error('tokscale 冒烟校验失败：--json 输出结构不兼容'); },
  }), /冒烟校验失败/);

  assert.equal(readFileSync(join(appDir, 'marker'), 'utf-8'), 'old');
  assert.equal(readdirSync(root).some(name => name.includes('.staging-')), false);
});

test('运行副本版本优先读安装版本戳', t => {
  const dir = makeTempDir('llm-usage-stamp-', t);

  assert.equal(getInstalledVersion(dir), null);

  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.3.1' }));
  assert.equal(getInstalledVersion(dir), '0.3.1');

  writeFileSync(join(dir, '.install-stamp.json'), JSON.stringify({ version: '0.3.2' }));
  assert.equal(getInstalledVersion(dir), '0.3.2');
});

test('update 配置默认关闭且可解析', () => {
  assert.deepEqual(buildDefaultConfig().update, { auto: false });
  assert.equal(resolveConfig({}, {}).update.auto, false);
  assert.equal(resolveConfig({ update: { auto: true } }, {}).update.auto, true);
});
