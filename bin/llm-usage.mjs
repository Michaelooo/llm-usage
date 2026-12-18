#!/usr/bin/env node
import { statSync, watch as watchFs } from 'node:fs';
import { dirname } from 'node:path';
import {
  loadConfig,
  ensureConfig,
  CONFIG_PATH,
  getProviderSecrets,
  resolveWatchIntervals,
} from '../src/config.mjs';
import { getEnabledProviders, listProviderNames } from '../src/providers/index.mjs';
import {
  printOverviewHeader, printWeekSection, printTokenHeader, printProvider, computeColumnWidths, computeMetaWidths,
  renderJson,
  printError, printQuotaHeading, printTokenUsage, printTokenError,
} from '../src/renderer.mjs';
import { fetchTodayTokenUsage, fetchUsageHistory, runTokscale } from '../src/tokscale.mjs';
import { createLoadingIndicator } from '../src/progress.mjs';
import { redactSecrets, oneLine, visualPadEnd, COLORS, BOLD, DIM, RESET } from '../src/utils.mjs';
import { canRunInteractiveSetup } from '../src/runtime.mjs';
import { WEEK_TRACK_FRAME_MS } from '../src/week.mjs';
import {
  shouldCheckForUpdates, checkForUpdates, formatUpdateHints, performUpdate,
  getInstalledVersion, isNewerVersion,
} from '../src/update.mjs';

function parsePositiveInt(value, flag) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    console.error(`\n${flag} 必须是大于 0 的数字`);
    process.exit(1);
  }
  return number;
}

function parseArgs(argv) {
  const args = {
    json: false,
    config: false,
    providers: [],
    help: false,
    setup: false,
    tokenCommand: false,
    tokscaleArgs: [],
    watch: false,
    quotaIntervalSec: undefined,
    tokenIntervalSec: undefined,
    webCommand: false,
    webPort: 0,
    webOpen: true,
    discoverCommand: false,
    discoverVerify: true,
    update: false,
  };

  if (argv[0] === 'discover') {
    args.discoverCommand = true;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '--no-verify') args.discoverVerify = false;
      else if (argv[i] === '--json' || argv[i] === '-j') args.json = true;
      else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
    }
    return args;
  }

  if (argv[0] === 'token') {
    args.tokenCommand = true;
    args.tokscaleArgs = argv.slice(1);
    return args;
  }

  if (argv[0] === 'web') {
    args.webCommand = true;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '--port') args.webPort = parsePositiveInt(argv[++i], '--port');
      else if (argv[i] === '--no-open') args.webOpen = false;
    }
    return args;
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json' || arg === '-j') args.json = true;
    else if (arg === '--config' || arg === '-c') args.config = true;
    else if (arg === '--provider' || arg === '-p') {
      const next = argv[++i];
      if (next) args.providers = next.split(',').map(s => s.trim()).filter(Boolean);
    }
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--setup') args.setup = true;
    else if (arg === '--watch' || arg === '-w') args.watch = true;
    else if (arg === '--interval') {
      args.quotaIntervalSec = parsePositiveInt(argv[++i], '--interval');
    }
    else if (arg === '--token-interval') {
      args.tokenIntervalSec = parsePositiveInt(argv[++i], '--token-interval');
    }
    else if (arg === '--update') args.update = true;
    else if (arg === '--list-providers') {
      console.log(listProviderNames().join('\n'));
      process.exit(0);
    }
  }

  return args;
}

function printHelp() {
  console.log(`
用法: llm-usage [选项]

选项:
  -p, --provider <names>   只查询指定 provider，多个用逗号分隔
  -j, --json              输出 JSON 格式
  -c, --config            显示配置文件路径
  -w, --watch             定时刷新模式，原地重绘并显示变化量（Ctrl-C 退出）
                          ←/→ 或 1-4 切换 今日/近7天/本月/今年，↑/↓ 选择某一天，q 退出
      --interval <秒>     watch 下额度刷新间隔（默认 60，最小 10）
      --token-interval <秒> watch 下 Token 统计间隔（默认 900，最小 60）
      --setup             交互式配置 provider（启用/填 Key，保留已填值）
      --update            检查并升级到最新版（保留配置）
      --list-providers    列出所有支持的 provider
  -h, --help              显示帮助

子命令:
  token                   查看本机 Token 消耗；其余参数交给 Tokscale
  web [--port N]          打开本地资源分析工作台与配置面板（--no-open 只打印地址，不拉起浏览器）
  discover [--no-verify]  只读扫描本机官方 Provider 凭据并验证可用性（支持 --json）

直接运行 llm-usage 时，会同时显示工作日进度、模型额度和今天的 Token 消耗。

配置热重载：config.yaml 改动后，正在运行的 watch 会自动重载，无需重启。
网页面板保存、llm-usage --setup、手工编辑文件都算改动。

配置文件: ${CONFIG_PATH}
`);
}

// 非阻塞版本检查：网络异常返回 null，调用方按「无结果」处理
function startUpdateCheck(args, config) {
  if (!shouldCheckForUpdates({ args })) return null;
  return checkForUpdates()
    .then(result => {
      const installed = getInstalledVersion();
      const installedIsLatest = installed ? !isNewerVersion(result?.tool?.latest, installed) : false;
      if (config?.update?.auto && result?.tool?.hasUpdate && !installedIsLatest) {
        void performUpdate({ currentVersion: installed || result.currentVersion }).catch(() => {});
        return { ...result, autoUpdating: true };
      }
      return result;
    })
    .catch(() => null);
}

function printUpdateHints(result) {
  if (!result || result.autoUpdating) return;
  for (const hint of formatUpdateHints(result)) {
    console.log(`\n${COLORS.yellow}↑${RESET} ${hint}`);
  }
}

async function runUpdateCommand() {
  try {
    const result = await performUpdate({ log: line => console.log(line) });
    if (!result.updated) {
      if (result.tokscaleBlocked) {
        const blocked = result.tokscaleBlocked;
        console.log(`\n${COLORS.yellow}↑${RESET} 内置 tokscale ${blocked.latest} 已发布，当前平台二进制包尚未同步（当前 ${blocked.binaryLatest}），暂不可升级。`);
        console.log(`${DIM}平台包同步后再运行 llm-usage --update 即可。${RESET}`);
        return;
      }
      console.log(`\n已是最新版本 ${result.latest}。`);
      return;
    }
    if (result.dependencyOnly) {
      console.log(`\n${COLORS.green}✓${RESET} 已升级依赖 @tokscale/cli ${result.tokscale.from} → ${result.tokscale.to}（llm-usage 保持 ${result.version}），重新运行 llm-usage 生效。`);
      console.log(`${DIM}配置文件未改动: ${CONFIG_PATH}${RESET}`);
      return;
    }
    console.log(`\n${COLORS.green}✓${RESET} 已升级 ${result.from} → ${result.to}，重新运行 llm-usage 生效。`);
    console.log(`${DIM}配置文件未改动: ${CONFIG_PATH}${RESET}`);
  } catch (error) {
    console.error(`\n更新失败: ${redactSecrets(error?.message || error)}`);
    process.exitCode = 1;
  }
}

async function printTokenSummary() {
  printTokenHeader();
  const loading = createLoadingIndicator({ tasks: ['tokens'] });
  let report;
  let error;
  try {
    report = await fetchTodayTokenUsage();
    loading.complete('tokens');
  } catch (reason) {
    error = reason;
    loading.fail('tokens');
  } finally {
    loading.stop();
  }

  if (error) {
    printTokenError(error);
    process.exitCode = 1;
    return;
  }
  printTokenUsage(report);
}

async function runFirstTimeSetup(message) {
  console.log(`\n${message}`);
  const { configureProviders } = await import('../src/setup.mjs');
  await configureProviders();
  return loadConfig();
}

async function printOverview(args) {
  const interactive = canRunInteractiveSetup(args);
  let config = loadConfig();
  if (!config && interactive) {
    config = await runFirstTimeSetup('首次使用 llm-usage，请先选择并配置需要的 Provider。');
  }

  if (!config) {
    ensureConfig();
    console.error(`\n配置文件不存在，已生成默认配置: ${CONFIG_PATH}`);
    console.error('当前环境不支持交互配置，请编辑该文件，或在终端中运行 llm-usage --setup。');
    process.exitCode = 1;
    return;
  }

  let enabled = getEnabledProviders(config, args.providers);
  if (enabled.length === 0 && interactive && args.providers.length === 0) {
    config = await runFirstTimeSetup('当前没有启用的 Provider，请先完成配置。');
    enabled = getEnabledProviders(config, args.providers);
  }

  if (enabled.length === 0) {
    console.error('\n没有启用的 provider。');
    console.error(`请设置 LLM_USAGE_* 环境变量、编辑 ${CONFIG_PATH}，或运行 llm-usage --setup。`);
    process.exitCode = 1;
    return;
  }

  const updateCheck = startUpdateCheck(args, config);
  if (!args.json) {
    printOverviewHeader();
    printWeekSection();
  }
  const configSecrets = getProviderSecrets(config);
  const loading = createLoadingIndicator({
    tasks: [...enabled.map(({ name }) => name), 'tokens'],
    disabled: args.json,
  });
  const quotaPromise = Promise.allSettled(
    enabled.map(({ name, provider, label, config: providerConfig }) =>
      provider.fetch(providerConfig).then(result => {
        loading.complete(name);
        return { provider, label, result };
      })
        .catch(err => {
          loading.fail(name);
          const safeError = new Error(redactSecrets(err?.message || err, configSecrets));
          safeError.providerName = label;
          throw safeError;
        })
    )
  );
  const tokenPromise = fetchTodayTokenUsage()
    .then(value => {
      loading.complete('tokens');
      return { status: 'fulfilled', value };
    })
    .catch(reason => {
      loading.fail('tokens');
      return {
        status: 'rejected',
        reason: new Error(redactSecrets(reason?.message || reason, configSecrets)),
      };
    });

  let results;
  let tokenResult;
  try {
    [results, tokenResult] = await Promise.all([quotaPromise, tokenPromise]);
  } finally {
    loading.stop();
  }

  if (args.json) {
    const output = JSON.parse(renderJson(results));
    if (tokenResult.status === 'fulfilled') output.tokenUsage = tokenResult.value;
    else output.tokenUsage = { error: tokenResult.reason.message };
    console.log(JSON.stringify(output, null, 2));
    if (results.some(r => r.status === 'rejected') || tokenResult.status === 'rejected') {
      process.exitCode = 1;
    }
    return;
  }

  printQuotaHeading();

  let hasError = false;
  const widths = computeColumnWidths(results);
  // results 与 enabled 同序，metaWidths 按下标取
  const metaWidths = computeMetaWidths(enabled);
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      hasError = true;
      printError(result.reason);
      return;
    }
    const { provider, label, result: quota } = result.value;
    printProvider({ name: label, color: provider.color }, quota, widths, metaWidths[index]);
  });

  if (tokenResult.status === 'fulfilled') printTokenUsage(tokenResult.value);
  else {
    hasError = true;
    printTokenError(tokenResult.reason);
  }

  if (updateCheck) void updateCheck.then(printUpdateHints);
  if (hasError) process.exitCode = 1;
}

function loadEnabledOrExit(args) {
  const config = loadConfig();
  if (!config) {
    console.error(`\n配置文件不存在，请先运行 llm-usage --setup 或设置 LLM_USAGE_* 环境变量。`);
    process.exitCode = 1;
    return null;
  }
  const enabled = getEnabledProviders(config, args.providers);
  if (enabled.length === 0) {
    console.error('\n没有启用的 provider。');
    console.error(`请设置 LLM_USAGE_* 环境变量、编辑 ${CONFIG_PATH}，或运行 llm-usage --setup。`);
    process.exitCode = 1;
    return null;
  }
  return { config, enabled };
}

async function runDiscoverCommand(args) {
  const { discoverProviders } = await import('../src/discover.mjs');
  const loading = createLoadingIndicator({
    tasks: [args.discoverVerify ? '扫描并验活本机官方凭据' : '扫描本机官方凭据'],
    disabled: args.json,
  });
  let result;
  try {
    result = await discoverProviders({ verify: args.discoverVerify });
    loading.complete(args.discoverVerify ? '扫描并验活本机官方凭据' : '扫描本机官方凭据');
  } catch (error) {
    loading.fail(args.discoverVerify ? '扫描并验活本机官方凭据' : '扫描本机官方凭据');
    loading.stop();
    console.error(`\n扫描失败: ${redactSecrets(error?.message || error)}`);
    process.exitCode = 1;
    return;
  }
  loading.stop();

  if (args.json) {
    console.log(JSON.stringify({
      scannedAt: result.scannedAt,
      verified: result.verified,
      durationMs: result.durationMs,
      candidates: result.publicCandidates,
      configuredOnly: result.configuredOnly,
      missing: result.missing,
    }, null, 2));
    return;
  }

  const seconds = (result.durationMs / 1000).toFixed(2);
  console.log(`\n${BOLD}扫描本机官方 Provider 凭据${RESET}${DIM}（耗时 ${seconds}s${result.verified ? '' : ' · 未联网验活'}）${RESET}`);

  const candidates = result.publicCandidates;
  const available = candidates.filter(c => !c.alreadyEnabled && (c.status === 'ready' || c.status === 'unverified'));
  const enabled = candidates.filter(c => c.alreadyEnabled);
  const failed = candidates.filter(c => !c.alreadyEnabled && c.status === 'failed');

  const printRow = (icon, color, item, detail) => {
    const nameCol = visualPadEnd(item.typeName, 16);
    const sourceCol = visualPadEnd(item.source, 38);
    const extra = item.willCreateNewInstance ? `${DIM} [将新增 ${item.suggestedName}]${RESET}` : '';
    console.log(`  ${color}${icon}${RESET} ${nameCol} ${DIM}${sourceCol}${RESET} ${detail}${extra}`);
  };

  if (available.length > 0) {
    console.log(`\n  ${BOLD}${result.verified ? '可用（可一键添加）' : '已发现（未联网验活）'}${RESET}`);
    for (const item of available) {
      const detail = item.preview || (item.error ? `${COLORS.yellow}${item.error}${RESET}` : item.maskedCredential);
      printRow('✓', COLORS.green, item, detail);
    }
  }

  if (enabled.length > 0 || result.configuredOnly.length > 0) {
    console.log(`\n  ${BOLD}已启用${RESET}`);
    for (const item of enabled) {
      const detail = item.preview || (item.error ? `${COLORS.yellow}${item.error}${RESET}` : '已生效');
      printRow('·', COLORS.cyan, item, detail);
    }
    for (const item of result.configuredOnly) {
      const nameCol = visualPadEnd(item.typeName, 16);
      console.log(`  ${COLORS.cyan}·${RESET} ${nameCol} ${DIM}已在 config.yaml 启用（${item.name}）${RESET}`);
    }
  }

  if (failed.length > 0) {
    console.log(`\n  ${BOLD}已发现但暂不可用${RESET}`);
    for (const item of failed) {
      printRow('!', COLORS.yellow, item, item.error || '验活失败');
    }
  }

  if (candidates.length === 0 && result.configuredOnly.length === 0) {
    console.log(`\n  ${DIM}未在本机官方路径检测到已有凭据。${RESET}`);
  }

  if (result.missing.length > 0) {
    console.log(`\n  ${DIM}未检测到凭据：${result.missing.map(m => m.typeName).join('、')}${RESET}`);
  }

  console.log(`\n${DIM}运行 llm-usage --setup 或 llm-usage web 选择并添加以上渠道。${RESET}\n`);
}

async function runWebCommand(args) {
  ensureConfig();
  const { startWebServer, openBrowser } = await import('../src/web/server.mjs');

  let session;
  try {
    session = await startWebServer({ port: args.webPort, enableDiskCache: true, prewarm: true });
  } catch (error) {
    console.error(`\n配置面板启动失败: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  console.log(`\n${COLORS.green}✓${RESET} 资源分析与配置面板: ${session.url}`);
  console.log(`${DIM}链接里的令牌是本次运行专用的，仅本机可访问；按 Ctrl-C 停止${RESET}`);
  if (args.webOpen) openBrowser(session.url);

  const stop = () => { session.close().finally(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  await new Promise(() => {});
}

function readFileSignature(path) {
  try {
    const stats = statSync(path);
    return `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
  } catch {
    return null;
  }
}

async function runWatch(args) {
  const { createWatcher, pushEvent } = await import('../src/watch.mjs');
  const { renderDashboard } = await import('../src/renderer.mjs');
  const {
    createAdaptiveFrameLoop, createFrameWriter, isInteractiveStream,
    HIDE_CURSOR, SHOW_CURSOR, ENABLE_FOCUS_REPORTING, DISABLE_FOCUS_REPORTING,
    IDLE_FRAME_INTERVAL_MS,
  } = await import('../src/tty.mjs');
  const {
    createHistoryState, readHistoryCache, writeHistoryCache, normalizeGraph, dayKey,
    parseKeys, applyKey, transitionProgress,
  } = await import('../src/history.mjs');

  const stream = process.stdout;
  if (!isInteractiveStream(stream)) {
    console.error('\n--watch 需要交互式终端（当前是管道 / CI / TERM=dumb）。');
    process.exitCode = 1;
    return;
  }
  if (args.json) {
    console.error('\n--watch 与 --json 不能同时使用。');
    process.exitCode = 1;
    return;
  }

  // 在读配置前同步记录盘上文件签名，避免异步监听器初始化晚于外部写入导致漏掉首轮变更
  let lastConfigSignature = readFileSignature(CONFIG_PATH);
  const loaded = loadEnabledOrExit(args);
  if (!loaded) return;

  let intervals = resolveWatchIntervals(loaded.config, args);
  let frameLoop = null;
  let focused = true;

  // 每天首轮走前台调度并允许刷新一次本地价格缓存；同日后续定时轮询改走 macOS E 核 + --offline，
  // 实测单次能耗下降 ~86% 且输出字节完全一致。
  let tokenPricingDay = null;
  const fetchWatchTokenUsage = async () => {
    const today = dayKey(new Date());
    const background = tokenPricingDay === today;
    const report = await fetchTodayTokenUsage({ background, offline: background });
    tokenPricingDay = today;
    return report;
  };

  const watcher = createWatcher({
    entries: loaded.enabled,
    secrets: getProviderSecrets(loaded.config),
    quotaIntervalSec: intervals.quotaIntervalSec,
    tokenIntervalSec: intervals.tokenIntervalSec,
    fetchTokenUsage: fetchWatchTokenUsage,
    onChange: () => frameLoop?.wake(),
  });

  const history = createHistoryState(readHistoryCache());
  const writer = createFrameWriter(stream);
  const draw = () => writer.write(
    renderDashboard(watcher.state, {
      columns: stream.columns || 100,
      rows: stream.rows || 0,
      history,
      animateWeek: focused,
    }),
  );

  // 历史天数不会再变，今天的数字由今日轮询覆盖，所以历史查询每天最多跑一次
  let historyCheckedDay = null;
  const refreshHistory = async () => {
    const today = dayKey(new Date());
    if (history.pending || history.fetchedDay === today || historyCheckedDay === today) return;
    historyCheckedDay = today;
    history.pending = true;
    draw();
    try {
      history.days = normalizeGraph(await fetchUsageHistory({ background: true, offline: true }));
      history.fetchedDay = today;
      history.error = null;
      try {
        writeHistoryCache(history.days);
      } catch {} // 缓存写不进去只影响下次启动的首屏速度
    } catch (error) {
      history.error = { message: oneLine(error.message) };
    }
    history.pending = false;
    draw();
  };
  // 排在今日统计之后，避免两个 tokscale 进程同时扫盘
  const refreshTokenAndHistory = () => watcher.refreshToken().then(refreshHistory);

  // 过渡动画只在按键后的几百毫秒内加密重绘，放完就停，不留常驻定时器
  let transitionTimer;
  const playTransition = () => {
    clearTimeout(transitionTimer);
    draw();
    if (transitionProgress(history) < 1) transitionTimer = setTimeout(playTransition, 40);
  };

  const updateCheck = startUpdateCheck(args, loaded.config);
  if (updateCheck) {
    void updateCheck.then(result => {
      if (!result || result.autoUpdating) return;
      const hints = formatUpdateHints(result);
      for (const hint of hints) pushEvent(watcher.state, hint, Date.now(), 'warn');
      if (hints.length > 0) draw();
    });
  }

  const isBusy = () => watcher.state.quota.pending || watcher.state.token.pending || history.pending;
  stream.write(HIDE_CURSOR);
  if (process.stdin.isTTY) stream.write(ENABLE_FOCUS_REPORTING);
  frameLoop = createAdaptiveFrameLoop({
    draw,
    isActive: isBusy,
    // 窗口获焦或拉取中保持 140ms 流畅动效；终端失焦且空闲时退回 1s（保留倒计时、冻结流光），
    // 大幅降低后台中断唤醒与宿主终端/GPU 无意义重绘。
    getIntervalMs: () => (isBusy() || focused) ? WEEK_TRACK_FRAME_MS : IDLE_FRAME_INTERVAL_MS,
  });
  let quotaTimer = setInterval(() => { watcher.refreshQuota(); }, intervals.quotaIntervalSec * 1000);
  let tokenTimer = setInterval(refreshTokenAndHistory, intervals.tokenIntervalSec * 1000);

  // 配置文件改动后就地重载，不必重启 watch。网页面板保存、--setup、手工编辑都走这条路径。
  const reloadConfig = () => {
    let next;
    try {
      const config = loadConfig();
      if (!config) throw new Error('配置文件不存在');
      const enabled = getEnabledProviders(config, args.providers);
      if (enabled.length === 0) throw new Error('没有启用的 provider');
      next = { config, enabled };
    } catch (error) {
      // 配置写坏时保留旧配置继续跑，比把看板打空更有用
      pushEvent(watcher.state, `配置重载失败，沿用旧配置：${oneLine(error.message)}`, Date.now(), 'error');
      draw();
      return;
    }

    watcher.updateEntries(next.enabled, getProviderSecrets(next.config));

    const nextIntervals = resolveWatchIntervals(next.config, args);
    if (nextIntervals.quotaIntervalSec !== intervals.quotaIntervalSec) {
      clearInterval(quotaTimer);
      quotaTimer = setInterval(() => { watcher.refreshQuota(); }, nextIntervals.quotaIntervalSec * 1000);
    }
    if (nextIntervals.tokenIntervalSec !== intervals.tokenIntervalSec) {
      clearInterval(tokenTimer);
      tokenTimer = setInterval(refreshTokenAndHistory, nextIntervals.tokenIntervalSec * 1000);
    }
    intervals = nextIntervals;

    pushEvent(watcher.state, '配置已重载', Date.now(), 'success');
    draw();
    watcher.refreshQuota();
  };

  const checkConfigChange = () => {
    const nextSignature = readFileSignature(CONFIG_PATH);
    // 文件此刻不存在是保存过程中的中间态，保留旧签名等下一轮
    if (!nextSignature || nextSignature === lastConfigSignature) return;
    lastConfigSignature = nextSignature;
    reloadConfig();
  };

  // 监听配置父目录而非单个文件：编辑器「写临时文件再 rename」不改变目录 inode，句柄不会失效；
  // 叠加 30s 低频 stat 兜底防极端文件系统漏事件，目录监听不可用时回退 2s 轮询。
  let configWatcher = null;
  let configDebounceTimer;
  const scheduleConfigCheck = () => {
    clearTimeout(configDebounceTimer);
    configDebounceTimer = setTimeout(checkConfigChange, 50);
    configDebounceTimer.unref?.();
  };
  try {
    configWatcher = watchFs(dirname(CONFIG_PATH), { persistent: false }, scheduleConfigCheck);
    configWatcher.on('error', () => {
      configWatcher?.close();
      configWatcher = null;
    });
  } catch {
    configWatcher = null;
  }
  const configPollTimer = setInterval(checkConfigChange, configWatcher ? 30_000 : 2000);
  configPollTimer.unref?.();

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    frameLoop.stop();
    clearTimeout(transitionTimer);
    clearTimeout(configDebounceTimer);
    configWatcher?.close();
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    clearInterval(quotaTimer);
    clearInterval(tokenTimer);
    clearInterval(configPollTimer);
    writer.clear();
    if (process.stdin.isTTY) stream.write(DISABLE_FOCUS_REPORTING);
    stream.write(SHOW_CURSOR);
    process.exit(0);
  };

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  // raw 模式下 Ctrl+C 不再产生 SIGINT，由按键处理接管退出
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      const now = Date.now();
      const keys = parseKeys(chunk);
      if (keys.includes('quit')) {
        stop();
        return;
      }
      let focusChanged = false;
      for (const key of keys) {
        if (key === 'focus:in' && !focused) {
          focused = true;
          focusChanged = true;
        } else if (key === 'focus:out' && focused) {
          focused = false;
          focusChanged = true;
        }
      }
      if (keys.map(key => applyKey(history, key, now)).some(Boolean)) playTransition();
      else if (focusChanged) frameLoop.wake();
    });
  }

  draw();
  watcher.refreshQuota();
  void refreshTokenAndHistory();

  // 定时器保持进程存活，直到 SIGINT
  await new Promise(() => {});
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.update) {
    await runUpdateCommand();
    return;
  }

  if (args.discoverCommand) {
    if (args.help) {
      printHelp();
      return;
    }
    await runDiscoverCommand(args);
    return;
  }

  if (args.webCommand) {
    await runWebCommand(args);
    return;
  }

  if (args.tokenCommand) {
    if (args.tokscaleArgs.length > 0) process.exitCode = await runTokscale(args.tokscaleArgs);
    else await printTokenSummary();
    return;
  }

  if (args.help) {
    printHelp();
    return;
  }

  if (args.config) {
    ensureConfig();
    console.log(CONFIG_PATH);
    return;
  }

  if (args.setup) {
    const { configureProviders } = await import('../src/setup.mjs');
    await configureProviders();
    return;
  }

  if (args.watch) {
    await runWatch(args);
    return;
  }

  await printOverview(args);
}

main().catch(err => {
  console.error(`\n意外错误: ${redactSecrets(err.message)}`);
  process.exit(1);
});
