// 本地资源分析、模型目录与配置面板的 HTTP 服务。只绑 127.0.0.1，全部接口用一次性 token 鉴权——
// 页面能读写 API Key，不加这层的话同机任意进程/网页都能把 Key 拿走。
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import {
  CONFIG_PATH,
  loadStoredConfig,
  resolveConfig,
  resolveProviderType,
  saveStoredConfig,
} from '../config.mjs';
import { PROVIDERS } from '../providers/index.mjs';
import {
  fetchTokscaleAnalyticsReports,
  fetchTokscaleBuckets,
  fetchTokscaleMetadata,
  fetchTokscaleSessionReport,
} from '../tokscale.mjs';
import { redactSecrets } from '../utils.mjs';
import { createAnalyticsService, defaultAnalyticsCachePath } from './analytics.mjs';
import { createModelDirectoryService } from './models.mjs';
import { createDiagnosisController } from './diagnosis.mjs';
import { applyDiscoveredCandidates, discoverProviders } from '../discover.mjs';
import {
  applyFormToStored,
  buildConfigView,
  fieldsFor,
  isBuiltinProvider,
  validateForm,
} from './schema.mjs';

const APP_HTML = new URL('./app.html', import.meta.url);
const DASHBOARD_HTML = new URL('./dashboard.html', import.meta.url);
const MODELS_HTML = new URL('./models.html', import.meta.url);
const ANALYTICS_VIEW_MODULE = new URL('./analytics-view.mjs', import.meta.url);
const UI_CSS = new URL('./ui.css', import.meta.url);
const UI_JS = new URL('./ui.js', import.meta.url);
const MAX_BODY_BYTES = 1024 * 1024;
const TEST_TIMEOUT_MS = 20000;
const DISCOVER_CACHE_TTL_MS = 10 * 60 * 1000;
const GZIP_MIN_BYTES = 1024;

// 静态资源按需一次读盘并预压缩，避免每次 HTTP 请求同步 readFileSync
const staticAssetCache = new Map();
// 对不可变快照对象缓存序列化 JSON、gzip 缓冲与 ETag，重复命中跳过 stringify/gzip
const jsonPayloadCache = new WeakMap();

function acceptsGzip(req) {
  return /\bgzip\b/i.test(req?.headers?.['accept-encoding'] || '');
}

function buildPayloadEntry(rawBuffer) {
  const etag = `"${createHash('sha1').update(rawBuffer).digest('base64url')}"`;
  const gz = rawBuffer.length >= GZIP_MIN_BYTES ? gzipSync(rawBuffer, { level: 6 }) : null;
  return { raw: rawBuffer, gz, etag };
}

function getStaticAsset(fileUrl) {
  const key = fileUrl.href;
  let entry = staticAssetCache.get(key);
  if (!entry) {
    entry = buildPayloadEntry(readFileSync(fileUrl));
    staticAssetCache.set(key, entry);
  }
  return entry;
}

function sendAsset(req, res, fileUrl, contentType, extraHeaders = {}) {
  const asset = getStaticAsset(fileUrl);
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ETag: asset.etag,
    Vary: 'Accept-Encoding',
    ...extraHeaders,
  };
  if (req.headers['if-none-match'] === asset.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  if (asset.gz && acceptsGzip(req)) {
    res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
    res.end(asset.gz);
    return;
  }
  res.writeHead(200, headers);
  res.end(asset.raw);
}

function encodeJsonBody(body) {
  if (body && typeof body === 'object') {
    const cached = jsonPayloadCache.get(body);
    if (cached) return cached;
    const entry = buildPayloadEntry(Buffer.from(JSON.stringify(body), 'utf-8'));
    jsonPayloadCache.set(body, entry);
    return entry;
  }
  return buildPayloadEntry(Buffer.from(JSON.stringify(body), 'utf-8'));
}

function sendJson(res, status, body, req = null) {
  const entry = encodeJsonBody(body);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Vary: 'Accept-Encoding',
  };
  if (req?.method === 'GET' && status === 200) {
    headers.ETag = entry.etag;
    if (req.headers['if-none-match'] === entry.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  if (entry.gz && acceptsGzip(req)) {
    res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip' });
    res.end(entry.gz);
    return;
  }
  res.writeHead(status, headers);
  res.end(entry.raw);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

// 只认回环地址的 Host，挡住 DNS rebinding（把某个域名解析到 127.0.0.1 后来读配置）
function isLoopbackHost(hostHeader, port) {
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(hostHeader);
}

// 同源 fetch 会带 Origin，跨站页面的 Origin 必然不匹配；没有 Origin 的是非浏览器请求
function isSameOrigin(originHeader, port) {
  if (!originHeader) return true;
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(originHeader);
}

function backupPathFor(configPath) {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ].join('');
  return `${configPath}.bak-${stamp}`;
}

// 表单里敏感字段传 null 表示不改动，测试连接时要把盘上的旧值补回来，
// 否则「填好 Key 之前先点测试」和「没改 Key 直接点测试」都会误报缺少配置
export function buildTestConfig(stored, entry) {
  const name = String(entry?.name ?? '').trim();
  const type = isBuiltinProvider(name) ? name : String(entry?.type ?? '').trim();
  const merged = { ...(stored?.providers?.[entry?.originalName || name] || {}) };

  for (const field of fieldsFor(type)) {
    const value = entry?.fields?.[field.key];
    if (value === null || value === undefined) continue;
    if (String(value).trim() === '') {
      delete merged[field.key];
      continue;
    }
    merged[field.key] = field.type === 'number' ? Number(value) : String(value);
  }

  return { type, config: merged };
}

function collectSecrets(stored, extra = []) {
  const fromFile = Object.entries(stored?.providers || {}).flatMap(([name, providerConfig]) => {
    const type = resolveProviderType(name, providerConfig);
    return fieldsFor(type)
      .filter(field => field.type === 'secret')
      .map(field => providerConfig?.[field.key]);
  });
  return [...fromFile, ...extra].filter(value => typeof value === 'string' && value.length > 0);
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`请求超时（${ms}ms）`)), ms);
    }),
  ]);
}

function providerFor(context, type) {
  return context.providerOverrides[type] || PROVIDERS[type];
}

async function handleGetConfig(res, { configPath, env }) {
  const stored = loadStoredConfig(configPath);
  try {
    sendJson(res, 200, buildConfigView({ stored, env, configPath }));
  } catch (error) {
    sendJson(res, 500, { error: `读取配置失败：${error.message}` });
  }
}

function handleGetSecret(res, url, { configPath }) {
  const name = url.searchParams.get('provider') || '';
  const key = url.searchParams.get('field') || '';
  const stored = loadStoredConfig(configPath);
  const providerConfig = stored?.providers?.[name];
  if (!providerConfig) {
    sendJson(res, 404, { error: `未找到 ${name}` });
    return;
  }

  const type = resolveProviderType(name, providerConfig);
  const field = fieldsFor(type).find(item => item.key === key);
  if (field?.type !== 'secret') {
    sendJson(res, 400, { error: `${key} 不是敏感字段` });
    return;
  }
  sendJson(res, 200, { value: String(providerConfig[key] ?? '') });
}

async function handleSaveConfig(req, res, { configPath }) {
  let form;
  try {
    form = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { errors: [{ path: '', message: `请求体解析失败：${error.message}` }] });
    return;
  }

  const stored = loadStoredConfig(configPath);
  const errors = validateForm(form, stored);
  if (errors.length > 0) {
    sendJson(res, 400, { errors });
    return;
  }

  const next = applyFormToStored(stored, form);
  try {
    // 落盘前先过一遍真实的解析逻辑，避免写出一份自己都读不回来的配置
    resolveConfig(next, {});
  } catch (error) {
    sendJson(res, 400, { errors: [{ path: '', message: error.message }] });
    return;
  }

  let backup = null;
  if (existsSync(configPath)) {
    backup = backupPathFor(configPath);
    copyFileSync(configPath, backup);
  }
  saveStoredConfig(next, configPath);
  sendJson(res, 200, { ok: true, configPath, backupPath: backup });
}

async function handleTestProvider(req, res, context) {
  const { configPath } = context;
  let entry;
  try {
    entry = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { error: `请求体解析失败：${error.message}` });
    return;
  }

  const stored = loadStoredConfig(configPath);
  const { type, config } = buildTestConfig(stored, entry);
  const provider = providerFor(context, type);
  if (!provider) {
    sendJson(res, 400, { error: `未知的 provider 类型：${type || '(空)'}` });
    return;
  }

  const secrets = collectSecrets(
    stored,
    fieldsFor(type).filter(f => f.type === 'secret').map(f => config[f.key]),
  );
  try {
    const result = await withTimeout(provider.fetch(config), TEST_TIMEOUT_MS);
    sendJson(res, 200, { ok: true, meta: result.meta || '', lines: result.lines || [] });
  } catch (error) {
    sendJson(res, 200, { ok: false, error: redactSecrets(error?.message || String(error), secrets) });
  }
}

async function handleModels(req, res, url, context) {
  const refreshValue = url.searchParams.get('refresh') || '0';
  if (!['0', '1'].includes(refreshValue)) {
    sendJson(res, 400, { error: 'refresh 只能是 0 或 1' }, req);
    return;
  }
  try {
    sendJson(res, 200, await context.modelDirectoryService.get({
      provider: url.searchParams.get('provider') || 'all',
      refresh: refreshValue === '1',
    }), req);
  } catch (error) {
    if (error?.code === 'INVALID_PROVIDER') {
      sendJson(res, 400, { error: error.message }, req);
      return;
    }
    sendJson(res, 500, { error: redactSecrets(error?.message || String(error)) }, req);
  }
}

async function handleProbeModels(req, res, context) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { error: `请求体解析失败：${error.message}` }, req);
    return;
  }
  const targets = Array.isArray(body?.targets)
    ? body.targets
    : (body?.provider && body?.model ? [{ provider: body.provider, model: body.model }] : []);

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  try {
    const result = await context.modelDirectoryService.probe({ targets, signal: controller.signal });
    if (!res.writableEnded) sendJson(res, 200, result, req);
  } catch (error) {
    if (res.writableEnded) return;
    if (error?.code === 'INVALID_PROBE_TARGET') {
      sendJson(res, 400, { error: error.message }, req);
      return;
    }
    if (error?.code === 'MODEL_PROBE_ABORTED') {
      sendJson(res, 499, { error: error.message }, req);
      return;
    }
    sendJson(res, 500, { error: redactSecrets(error?.message || String(error)) }, req);
  } finally {
    res.off('close', onClose);
  }
}

async function handleDiscover(req, res, context) {
  let body = {};
  try {
    const raw = await readBody(req);
    body = raw.trim() ? JSON.parse(raw) : {};
  } catch (error) {
    sendJson(res, 400, { error: `请求体解析失败：${error.message}` }, req);
    return;
  }
  const verify = body?.verify !== false;
  const resolvedProviders = {};
  for (const [type, provider] of Object.entries(PROVIDERS)) {
    resolvedProviders[type] = context.providerOverrides[type]
      ? { ...provider, ...context.providerOverrides[type] }
      : provider;
  }

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  try {
    const result = await discoverProviders({
      configPath: context.configPath,
      env: context.env,
      providers: resolvedProviders,
      verify,
      signal: controller.signal,
      ...(context.discoverOptions || {}),
    });
    if (res.writableEnded) return;
    const scanId = randomBytes(16).toString('hex');
    context.discoverCache = {
      scanId,
      createdAt: Date.now(),
      candidatesById: new Map(result.candidates.map(item => [item.id, item])),
    };
    sendJson(res, 200, {
      scanId,
      scannedAt: result.scannedAt,
      verified: result.verified,
      durationMs: result.durationMs,
      candidates: result.publicCandidates,
      missing: result.missing,
      configuredOnly: result.configuredOnly,
    }, req);
  } catch (error) {
    if (res.writableEnded) return;
    if (controller.signal.aborted || error?.name === 'AbortError') {
      sendJson(res, 499, { error: '扫描已取消' }, req);
      return;
    }
    sendJson(res, 500, { error: redactSecrets(error?.message || String(error)) }, req);
  } finally {
    res.off('close', onClose);
  }
}

async function handleApplyDiscover(req, res, context) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { error: `请求体解析失败：${error.message}` }, req);
    return;
  }

  const cache = context.discoverCache;
  if (!cache || body?.scanId !== cache.scanId || Date.now() - cache.createdAt > DISCOVER_CACHE_TTL_MS) {
    sendJson(res, 400, { error: '扫描结果已过期，请重新扫描' }, req);
    return;
  }

  const uniqueIds = Array.isArray(body?.ids)
    ? [...new Set(body.ids.map(item => String(item ?? '').trim()).filter(Boolean))]
    : [];
  if (uniqueIds.length === 0) {
    sendJson(res, 400, { error: '请至少选择一个要添加的渠道' }, req);
    return;
  }

  const selected = [];
  for (const id of uniqueIds) {
    const candidate = cache.candidatesById.get(id);
    if (!candidate) {
      sendJson(res, 400, { error: `未找到扫描项 ${id}，请重新扫描` }, req);
      return;
    }
    selected.push(candidate);
  }

  const stored = loadStoredConfig(context.configPath);
  const { nextStored, applied, skippedEnv } = applyDiscoveredCandidates(stored, selected);
  try {
    resolveConfig(nextStored, {});
  } catch (error) {
    sendJson(res, 400, { error: error.message }, req);
    return;
  }

  let backupPath = null;
  if (applied.length > 0) {
    if (existsSync(context.configPath)) {
      backupPath = backupPathFor(context.configPath);
      copyFileSync(context.configPath, backupPath);
    }
    saveStoredConfig(nextStored, context.configPath);
  }

  context.discoverCache = null;
  const latestStored = loadStoredConfig(context.configPath);
  sendJson(res, 200, {
    ok: true,
    applied,
    skippedEnv,
    backupPath,
    configView: buildConfigView({ stored: latestStored, env: context.env, configPath: context.configPath }),
  }, req);
}

async function handleAnalytics(req, res, url, context) {
  const refreshValue = url.searchParams.get('refresh') || '0';
  if (!['0', '1'].includes(refreshValue)) {
    sendJson(res, 400, { error: 'refresh 只能是 0 或 1' }, req);
    return;
  }
  try {
    const snapshot = await context.analyticsService.get({
      since: url.searchParams.get('since') || '',
      until: url.searchParams.get('until') || '',
      refresh: refreshValue === '1',
    });
    sendJson(res, 200, snapshot, req);
  } catch (error) {
    if (error?.code === 'INVALID_ANALYTICS_RANGE') {
      sendJson(res, 400, { error: error.message }, req);
      return;
    }
    sendJson(res, 500, { error: '分析数据读取失败，请重试' }, req);
  }
}

async function handleDiagnosis(req, res, context, action) {
  try {
    if (action === 'options' && req.method === 'GET') { sendJson(res, 200, context.diagnosis.options(), req); return; }
    if (action === 'config' && req.method === 'POST') { sendJson(res, 200, context.diagnosis.save(JSON.parse(await readBody(req))), req); return; }
    if (action === 'run' && req.method === 'POST') { sendJson(res, 200, await context.diagnosis.run(JSON.parse(await readBody(req))), req); return; }
    if (action === 'cancel' && req.method === 'POST') { sendJson(res, 200, context.diagnosis.cancel(), req); return; }
    if (action === 'state' && req.method === 'POST') { sendJson(res, 200, context.diagnosis.updateResultState(JSON.parse(await readBody(req))), req); return; }
    sendJson(res, 404, { error: 'Not Found' }, req);
  } catch (error) {
    const status = /请求体解析|配置|关闭|进行中|无效|超出限制/.test(error?.message || '') ? 400 : 500;
    sendJson(res, status, { error: redactSecrets(error?.message || String(error)) }, req);
  }
}

function createHandler(context) {
  const staticAssets = {
    '/efficiency.mjs': { file: new URL('./efficiency.mjs', import.meta.url), type: 'text/javascript; charset=utf-8' },
    '/analytics-view.mjs': { file: ANALYTICS_VIEW_MODULE, type: 'text/javascript; charset=utf-8' },
    '/ui.css': { file: UI_CSS, type: 'text/css; charset=utf-8' },
    '/ui.js': { file: UI_JS, type: 'text/javascript; charset=utf-8' },
  };
  const pages = {
    '/': DASHBOARD_HTML,
    '/efficiency': DASHBOARD_HTML,
    '/models': MODELS_HTML,
    '/config': APP_HTML,
  };

  return async function handle(req, res) {
    const { port, token } = context;
    const url = new URL(req.url, `http://127.0.0.1:${port}`);

    if (!isLoopbackHost(req.headers.host, port)) {
      sendText(res, 403, '仅允许通过 127.0.0.1 访问');
      return;
    }

    const asset = req.method === 'GET' ? staticAssets[url.pathname] : null;
    if (asset) {
      sendAsset(req, res, asset.file, asset.type, { 'X-Content-Type-Options': 'nosniff' });
      return;
    }

    if (pages[url.pathname]) {
      if (url.searchParams.get('t') !== token) {
        sendText(res, 401, '链接无效或已过期，请重新运行 llm-usage web');
        return;
      }
      sendAsset(req, res, pages[url.pathname], 'text/html; charset=utf-8', {
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
      });
      return;
    }

    if (!url.pathname.startsWith('/api/')) {
      sendText(res, 404, 'Not Found');
      return;
    }

    if (req.headers['x-auth-token'] !== token) {
      sendJson(res, 401, { error: '鉴权失败' }, req);
      return;
    }
    if (req.method !== 'GET' && !isSameOrigin(req.headers.origin, port)) {
      sendJson(res, 403, { error: '来源不允许' }, req);
      return;
    }

    try {
      if (req.method === 'GET' && url.pathname === '/api/models') {
        await handleModels(req, res, url, context);
      } else if (req.method === 'POST' && url.pathname === '/api/models/probe') {
        await handleProbeModels(req, res, context);
      } else if (req.method === 'GET' && url.pathname === '/api/analytics') {
        await handleAnalytics(req, res, url, context);
      } else if (url.pathname === '/api/efficiency/diagnosis/options') {
        await handleDiagnosis(req, res, context, 'options');
      } else if (url.pathname === '/api/efficiency/diagnosis/config') {
        await handleDiagnosis(req, res, context, 'config');
      } else if (url.pathname === '/api/efficiency/diagnosis/run') {
        await handleDiagnosis(req, res, context, 'run');
      } else if (url.pathname === '/api/efficiency/diagnosis/cancel') {
        await handleDiagnosis(req, res, context, 'cancel');
      } else if (url.pathname === '/api/efficiency/diagnosis/state') {
        await handleDiagnosis(req, res, context, 'state');
      } else if (req.method === 'GET' && url.pathname === '/api/config') {
        await handleGetConfig(res, context);
      } else if (req.method === 'GET' && url.pathname === '/api/secret') {
        handleGetSecret(res, url, context);
      } else if (req.method === 'POST' && url.pathname === '/api/config') {
        await handleSaveConfig(req, res, context);
      } else if (req.method === 'POST' && url.pathname === '/api/discover') {
        await handleDiscover(req, res, context);
      } else if (req.method === 'POST' && url.pathname === '/api/discover/apply') {
        await handleApplyDiscover(req, res, context);
      } else if (req.method === 'POST' && url.pathname === '/api/test') {
        await handleTestProvider(req, res, context);
      } else {
        sendJson(res, 404, { error: 'Not Found' }, req);
      }
    } catch (error) {
      sendJson(res, 500, { error: redactSecrets(error?.message || String(error)) }, req);
    }
  };
}

export function startWebServer({
  port = 0,
  host = '127.0.0.1',
  configPath = CONFIG_PATH,
  env = process.env,
  providerOverrides = {},
  discoverOptions = null,
  analyticsService = null,
  analyticsCachePath = null,
  enableDiskCache = false,
  prewarm = false,
} = {}) {
  const resolvedCachePath = analyticsCachePath ?? (enableDiskCache ? defaultAnalyticsCachePath(env) : null);
  const resolvedAnalytics = analyticsService || createAnalyticsService({
    fetchReports: fetchTokscaleAnalyticsReports,
    fetchSessionReport: fetchTokscaleSessionReport,
    fetchMetadata: fetchTokscaleMetadata,
    fetchBuckets: fetchTokscaleBuckets,
    cachePath: resolvedCachePath,
  });
  const context = {
    token: randomBytes(24).toString('hex'),
    port,
    configPath,
    env,
    providerOverrides,
    discoverOptions,
    discoverCache: null,
    analyticsService: resolvedAnalytics,
    modelDirectoryService: null,
    diagnosis: null,
  };
  context.diagnosis = createDiagnosisController({ configPath, env, providerOverrides });
  context.modelDirectoryService = createModelDirectoryService({
    configPath,
    env,
    analyticsService: context.analyticsService,
    providerResolver: (type, provider) => providerOverrides[type] || provider,
  });
  const server = createServer(createHandler(context));

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      context.port = server.address().port;
      if (prewarm && !analyticsService) context.analyticsService.prewarm?.();
      let closePromise;
      resolve({
        server,
        port: context.port,
        token: context.token,
        url: `http://${host}:${context.port}/?t=${context.token}`,
        close: () => {
          if (closePromise) return closePromise;
          context.discoverCache = null;
          context.modelDirectoryService.close();
          context.diagnosis.close();
          context.analyticsService.close();
          closePromise = new Promise(done => server.close(done));
          return closePromise;
        },
      });
    });
  });
}

export function openBrowser(url) {
  const [command, args] = process.platform === 'darwin'
    ? ['open', [url]]
    : process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try {
    spawn(command, args, { stdio: 'ignore', detached: true }).unref();
  } catch {
    // 打不开浏览器不影响服务本身，用户还能自己复制 URL
  }
}
