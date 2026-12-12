import { execFile } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { isCiEnvironment } from './config.mjs';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

export const PACKAGE_NAME = '@michaelooo/llm-usage';
export const TOKSCALE_PACKAGE_NAME = '@tokscale/cli';
export const DEFAULT_REGISTRY = process.env.LLM_USAGE_REGISTRY || 'https://registry.npmjs.org';
export const APP_DIR = join(homedir(), '.local/share/llm-usage');
export const UPDATE_CACHE_PATH = join(APP_DIR, '.update-check.json');
export const INSTALL_STAMP_FILENAME = '.install-stamp.json';

// 启动路径上的检查必须短：网络异常时宁可跳过，不能拖住 TUI
export const CHECK_TIMEOUT_MS = 2000;

function localDayKey(now = Date.now()) {
  const date = new Date(now);
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function splitVersion(value) {
  // 按 SemVer 2.0 忽略 +build 元数据，仅在首个连字符切分预发布段
  const normalized = String(value || '').replace(/^v/, '').split('+')[0];
  const dash = normalized.indexOf('-');
  const base = dash === -1 ? normalized : normalized.slice(0, dash);
  const prerelease = dash === -1 ? null : normalized.slice(dash + 1) || null;
  return {
    parts: base.split('.').map(part => Number(part) || 0),
    prerelease: prerelease ? prerelease.split('.') : null,
  };
}

function comparePrerelease(a, b) {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    if (a[i] === b[i]) continue;
    const aNum = /^\d+$/.test(a[i]);
    const bNum = /^\d+$/.test(b[i]);
    if (aNum && bNum) return Number(a[i]) > Number(b[i]) ? 1 : -1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

// 遵循 SemVer 2.0：主版本逐段按数字比较，预发布版本低于同号正式版，预发布数字段按数值比较
export function compareVersions(left, right) {
  const a = splitVersion(left);
  const b = splitVersion(right);
  const length = Math.max(a.parts.length, b.parts.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a.parts[index] || 0) - (b.parts[index] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

export function isNewerVersion(latest, current) {
  if (!latest || !current) return false;
  return compareVersions(latest, current) > 0;
}

export function getCurrentVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')).version;
  } catch {
    return null;
  }
}

// 运行副本自己的版本：优先读安装时写的版本戳，避免从源码目录运行时反复复制
export function getInstalledVersion(appDir = APP_DIR) {
  for (const file of [INSTALL_STAMP_FILENAME, 'package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(join(appDir, file), 'utf-8'));
      if (parsed.version) return parsed.version;
    } catch {}
  }
  return null;
}

function readPackageVersion(packagePath) {
  try {
    return JSON.parse(readFileSync(packagePath, 'utf-8')).version || null;
  } catch {
    return null;
  }
}

export function getBundledTokscaleVersion() {
  try {
    const binPath = require.resolve('@tokscale/cli/bin.js');
    return readPackageVersion(join(dirname(binPath), 'package.json'));
  } catch {
    return null;
  }
}

// tokscale 的主体包只是个壳，真正的二进制在各平台的 optionalDependency 里。
// registry 或镜像可能出现主包已发布、平台包尚未同步的情况，提示升级前必须核对后者
function detectGlibc() {
  try {
    return Boolean(process.report?.getReport()?.header?.glibcVersionRuntime);
  } catch {
    return true;
  }
}

export function tokscaleBinaryPackageName(
  platform = process.platform,
  arch = process.arch,
  glibc = detectGlibc(),
) {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return `@tokscale/cli-darwin-${arch}`;
  }
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    return `@tokscale/cli-win32-${arch}-msvc`;
  }
  if (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) {
    return `@tokscale/cli-linux-${arch}-${glibc ? 'gnu' : 'musl'}`;
  }
  if (platform === 'android' && arch === 'arm64') {
    return '@tokscale/cli-android-arm64';
  }
  return null;
}

function packageMetadataUrl(name, registry) {
  return `${String(registry).replace(/\/+$/, '')}/${name.replace('/', '%2F')}`;
}

async function fetchJson(url, { fetchImpl = fetch, timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      headers: { accept: 'application/vnd.npm.install-v1+json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

// 检查路径吞掉所有异常：网络或源抖动只降级为「跳过检查」
export async function fetchLatestVersion(name, options = {}) {
  try {
    const metadata = await fetchJson(
      packageMetadataUrl(name, options.registry || DEFAULT_REGISTRY),
      options,
    );
    return metadata?.['dist-tags']?.latest || null;
  } catch {
    return null;
  }
}

async function fetchPackageMetadata(name, options = {}) {
  return fetchJson(packageMetadataUrl(name, options.registry || DEFAULT_REGISTRY), options);
}

function readCacheFile(cachePath) {
  try {
    return JSON.parse(readFileSync(cachePath, 'utf-8'));
  } catch {
    return null;
  }
}

export function readUpdateCache(cachePath = UPDATE_CACHE_PATH, now = Date.now()) {
  const cached = readCacheFile(cachePath);
  if (!cached || cached.date !== localDayKey(now)) return null;
  return cached;
}

export function writeUpdateCache(cachePath, patch) {
  const next = { ...(readCacheFile(cachePath) || {}), ...patch };
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
  return next;
}

function buildResult(currentVersion, tokscaleVersion, latest) {
  const current = currentVersion || '0.0.0';
  const tokscaleCurrent = tokscaleVersion || '0.0.0';
  const tokscaleLatest = latest.tokscaleLatest || null;
  const binaryLatest = latest.tokscaleBinaryLatest || null;
  const hasUpdate = isNewerVersion(tokscaleLatest, tokscaleCurrent);
  return {
    currentVersion: current,
    tool: {
      current,
      latest: latest.toolLatest,
      hasUpdate: isNewerVersion(latest.toolLatest, current),
    },
    tokscale: {
      current: tokscaleCurrent,
      latest: tokscaleLatest,
      hasUpdate,
      binaryLatest,
      // 主包有新版本不代表能装：本机平台包未同步时会缺二进制
      installable: hasUpdate && binaryLatest !== null
        && compareVersions(binaryLatest, tokscaleLatest) >= 0,
    },
  };
}

export async function checkForUpdates({
  currentVersion = getCurrentVersion(),
  tokscaleVersion = getBundledTokscaleVersion(),
  binaryPackage = tokscaleBinaryPackageName(),
  cachePath = UPDATE_CACHE_PATH,
  registry = DEFAULT_REGISTRY,
  fetchImpl = fetch,
  timeoutMs = CHECK_TIMEOUT_MS,
  now = Date.now(),
} = {}) {
  const cached = readUpdateCache(cachePath, now);
  // 旧缓存没有平台包字段，无法判断能否升级，直接重查
  if (cached && 'tokscaleBinaryLatest' in cached) {
    return { ...buildResult(currentVersion, tokscaleVersion, cached), fromCache: true };
  }

  const [toolLatest, tokscaleLatest, tokscaleBinaryLatest] = await Promise.all([
    fetchLatestVersion(PACKAGE_NAME, { registry, fetchImpl, timeoutMs }),
    fetchLatestVersion(TOKSCALE_PACKAGE_NAME, { registry, fetchImpl, timeoutMs }),
    binaryPackage
      ? fetchLatestVersion(binaryPackage, { registry, fetchImpl, timeoutMs })
      : Promise.resolve(null),
  ]);
  const record = {
    date: localDayKey(now),
    checkedAt: new Date(now).toISOString(),
    toolLatest,
    tokscaleLatest,
    tokscaleBinaryLatest,
  };
  // 缓存写不进去不影响本次展示，只是下次启动会重新检查
  try {
    writeUpdateCache(cachePath, record);
  } catch {}
  return { ...buildResult(currentVersion, tokscaleVersion, record), fromCache: false };
}

export function formatUpdateHints(result) {
  if (!result) return [];
  const hints = [];
  if (result.tool?.hasUpdate) {
    hints.push(`有新版本 ${result.tool.latest}（当前 ${result.tool.current}），运行 llm-usage --update 升级`);
  }
  if (result.tokscale?.hasUpdate) {
    hints.push(result.tokscale.installable
      ? `内置 tokscale 有新版本 ${result.tokscale.latest}（当前 ${result.tokscale.current}），运行 llm-usage --update 升级`
      : `内置 tokscale ${result.tokscale.latest} 已发布，当前平台二进制包尚未同步（当前 ${result.tokscale.binaryLatest || '缺失'}），同步后可运行 llm-usage --update 升级`);
  }
  return hints;
}

// 只对交互式的主视图做检查：JSON、管道、CI、子命令都不碰网络
export function shouldCheckForUpdates({ args = {}, env = process.env, stream = process.stdout } = {}) {
  if (args.json || args.update) return false;
  if (env.LLM_USAGE_NO_UPDATE_CHECK) return false;
  if (isCiEnvironment(env)) return false;
  return Boolean(stream?.isTTY);
}

function removeDirectory(path) {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {}
}

// 先完整装到同级暂存目录再 rename 交换：任何一步失败都不动正在用的目录
export function swapDirectories(appDir, stageDir, {
  exists = existsSync,
  rename = renameSync,
  remove = removeDirectory,
  suffix = `${process.pid}-${Date.now()}`,
} = {}) {
  const backupDir = `${appDir}.backup-${suffix}`;
  const hadApp = exists(appDir);
  if (hadApp) rename(appDir, backupDir);

  try {
    rename(stageDir, appDir);
  } catch (error) {
    if (hadApp) {
      try {
        rename(backupDir, appDir);
      } catch (restoreError) {
        throw new Error(`更新失败且无法恢复原目录：${restoreError.message}（备份在 ${backupDir}）`);
      }
    }
    throw error;
  }

  if (hadApp) {
    try {
      remove(backupDir);
    } catch {}
  }
  return appDir;
}

async function downloadPackage({ version, registry, workDir }) {
  const { stdout } = await execFileAsync(
    'npm',
    [
      'pack', `${PACKAGE_NAME}@${version}`,
      '--registry', registry,
      '--pack-destination', workDir,
      '--silent',
    ],
    { maxBuffer: 20 * 1024 * 1024 },
  );
  const filename = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  if (!filename) throw new Error('npm pack 未返回安装包文件名');
  const tarballPath = join(workDir, filename);
  if (!existsSync(tarballPath)) throw new Error(`安装包不存在：${filename}`);
  return tarballPath;
}

async function extractPackage({ tarballPath, targetDir }) {
  await execFileAsync(
    'tar',
    ['-xzf', tarballPath, '-C', targetDir, '--strip-components=1'],
    { maxBuffer: 20 * 1024 * 1024 },
  );
}

async function installDependencies({ cwd, registry = DEFAULT_REGISTRY }) {
  await execFileAsync(
    'npm',
    ['install', '--omit=dev', '--no-audit', '--no-fund', '--registry', registry],
    { cwd, maxBuffer: 20 * 1024 * 1024 },
  );
}

function hasNodeModulesSegment(path) {
  return path.split(sep).includes('node_modules');
}

// 依赖可以在 llm-usage 不发版的情况下升级，切换前必须确认新版 tokscale 的输出仍能解析
async function verifyTokscale({ cwd }) {
  const binPath = join(cwd, 'node_modules/@tokscale/cli/bin.js');
  if (!existsSync(binPath)) throw new Error('依赖安装不完整：缺少 @tokscale/cli');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('LLM_USAGE_')),
  );

  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      process.execPath,
      [binPath, '--json', '--today', '--no-spinner'],
      { maxBuffer: 20 * 1024 * 1024, env },
    ));
  } catch (error) {
    throw new Error(`tokscale 冒烟校验失败: ${error.stderr?.trim() || error.message}`);
  }

  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw new Error('tokscale 冒烟校验失败：--json 输出不是合法 JSON');
  }
  if (!report || typeof report !== 'object' || !Array.isArray(report.entries)) {
    throw new Error('tokscale 冒烟校验失败：--json 输出结构不兼容');
  }
  return report;
}

export async function performUpdate({
  appDir = APP_DIR,
  registry = DEFAULT_REGISTRY,
  fetchImpl = fetch,
  currentVersion = getInstalledVersion() || getCurrentVersion(),
  tokscaleVersion = getBundledTokscaleVersion(),
  binaryPackage = tokscaleBinaryPackageName(),
  timeoutMs = 30_000,
  now = Date.now(),
  log = () => {},
  download = downloadPackage,
  extract = extractPackage,
  install = installDependencies,
  verify = verifyTokscale,
} = {}) {
  const metadata = await fetchPackageMetadata(PACKAGE_NAME, { registry, fetchImpl, timeoutMs });
  const latest = metadata?.['dist-tags']?.latest;
  if (!latest) throw new Error('无法从 npm 源获取最新版本');

  const toolUpdate = isNewerVersion(latest, currentVersion);
  let dependencyUpdate = null;
  if (!toolUpdate) {
    // 工具已最新时，依赖仍可能单独有新版本；没有已安装副本就没有可替换的目标
    const [tokscaleLatest, binaryLatest] = await Promise.all([
      fetchLatestVersion(TOKSCALE_PACKAGE_NAME, { registry, fetchImpl, timeoutMs }),
      binaryPackage
        ? fetchLatestVersion(binaryPackage, { registry, fetchImpl, timeoutMs })
        : Promise.resolve(null),
    ]);
    if (!isNewerVersion(tokscaleLatest, tokscaleVersion) || !existsSync(join(appDir, 'bin/llm-usage.mjs'))) {
      return { updated: false, version: currentVersion, latest };
    }
    // 平台包没同步时装也是坏的，直接按“暂不可升级”返回，不做任何替换
    if (binaryLatest && compareVersions(binaryLatest, tokscaleLatest) < 0) {
      return {
        updated: false,
        version: currentVersion,
        latest,
        tokscaleBlocked: {
          current: tokscaleVersion,
          latest: tokscaleLatest,
          binaryLatest,
        },
      };
    }
    dependencyUpdate = { from: tokscaleVersion, latest: tokscaleLatest };
  }

  const workDir = mkdtempSync(join(tmpdir(), 'llm-usage-download-'));
  const stageDir = `${appDir}.staging-${process.pid}-${Date.now()}`;
  let installedTokscale = null;

  try {
    log('→ 准备暂存目录');
    mkdirSync(dirname(appDir), { recursive: true });
    if (existsSync(appDir)) {
      cpSync(appDir, stageDir, {
        recursive: true,
        filter: source => !hasNodeModulesSegment(source),
      });
    } else {
      mkdirSync(stageDir, { recursive: true });
    }

    if (toolUpdate) {
      log(`→ 下载 ${PACKAGE_NAME}@${latest}`);
      const tarballPath = await download({ version: latest, registry, workDir });
      await extract({ tarballPath, targetDir: stageDir });
    } else {
      log(`→ 保留 ${PACKAGE_NAME}@${currentVersion} 代码，仅升级依赖`);
      // 依赖级升级的目标就是拿新版本：删掉旧锁文件，按 package.json 的范围重新解析
      rmSync(join(stageDir, 'package-lock.json'), { force: true });
    }

    log('→ 安装依赖');
    await install({ cwd: stageDir, registry });

    if (!existsSync(join(stageDir, 'bin/llm-usage.mjs'))) {
      throw new Error('更新包缺少入口文件 bin/llm-usage.mjs');
    }
    if (!existsSync(join(stageDir, 'node_modules/@tokscale/cli'))) {
      throw new Error('依赖安装不完整：缺少 @tokscale/cli');
    }

    if (dependencyUpdate) {
      installedTokscale = readPackageVersion(join(stageDir, 'node_modules/@tokscale/cli/package.json'));
      if (!isNewerVersion(installedTokscale, tokscaleVersion)) {
        throw new Error(`依赖升级未生效：tokscale 仍为 ${installedTokscale || '未知版本'}`);
      }
      // 平台包缺失、JSON 结构变化都在切换前拦住，失败保留原目录
      log(`→ 校验 tokscale ${installedTokscale} 输出`);
      await verify({ cwd: stageDir, version: installedTokscale });
    }

    swapDirectories(appDir, stageDir);

    const installedAt = new Date(now).toISOString();
    const installedVersion = toolUpdate ? latest : currentVersion;
    try {
      writeFileSync(
        join(appDir, INSTALL_STAMP_FILENAME),
        `${JSON.stringify({ version: installedVersion, installedAt }, null, 2)}\n`,
        'utf-8',
      );
      writeUpdateCache(join(appDir, '.update-check.json'), {
        installedVersion,
        installedAt,
      });
    } catch {} // 代码已替换成功，版本戳写失败不让更新整体失败

    if (!toolUpdate) {
      return {
        updated: true,
        dependencyOnly: true,
        version: currentVersion,
        tokscale: { from: tokscaleVersion, to: installedTokscale },
      };
    }
    return { updated: true, from: currentVersion, to: latest };
  } finally {
    removeDirectory(workDir);
    removeDirectory(stageDir);
  }
}
