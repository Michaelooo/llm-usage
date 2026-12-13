import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';

const dashboardPath = new URL('../src/web/dashboard.html', import.meta.url);
const appPath = new URL('../src/web/app.html', import.meta.url);
const serverPath = new URL('../src/web/server.mjs', import.meta.url);

test('生产分析页具备完整真实功能入口且不含演示数据或外部资源', () => {
  const html = readFileSync(dashboardPath, 'utf8');
  for (const id of [
    'range-today', 'range-week', 'range-month', 'range-custom',
    'filter-client', 'filter-workspace', 'filter-model', 'filter-reset',
    'metric-tokens', 'metric-cost', 'trend-chart', 'trend-table',
    'hourly-plot', 'project-list', 'model-rows', 'session-rows',
    'session-dialog', 'session-search', 'session-sort', 'session-export',
    'analytics-loading', 'analytics-error', 'analytics-retry', 'analytics-refresh',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少 ${id}`);
  }
  assert.match(html, /from '\/analytics-view\.mjs'/);
  for (const name of [
    'filterAnalyticsEntries', 'groupAnalyticsSessions', 'summarizeAnalyticsEntries',
    'buildAnalyticsTrend', 'buildAnalyticsHours', 'buildProjectRows', 'buildModelRows', 'analyticsSessionsToCsv',
  ]) {
    assert.match(html, new RegExp(`\\b${name}\\b`));
  }
  assert.match(html, /按会话最近活跃时间归集/);
  assert.match(html, /未归期/);
  assert.match(html, /累计会话跨度/);
  assert.match(html, /textContent/);
  assert.match(html, /\/api\/analytics/);
  assert.match(html, /id="config-link"/);

  for (const forbidden of [
    'buildAnalysisSessions', 'SYNTHETIC / DEMO', 'fonts.googleapis.com',
    'autosubmit', 'tokscale submit', 'sk-demo-not-a-real-token',
  ]) {
    assert.equal(html.includes(forbidden), false, `生产页不得包含 ${forbidden}`);
  }
  assert.equal(/<(?:script|link)[^>]+(?:src|href)="https?:/i.test(html), false);
});

test('stale 快照会在后台刷新完成后自动更新，而不是永久停留', () => {
  const html = readFileSync(dashboardPath, 'utf8');
  assert.match(html, /function pollFreshSnapshot\(/);
  assert.match(html, /if\s*\(snapshot\.stale\)\s*pollFreshSnapshot\(range,\s*requestId\)/);
  assert.match(html, /STALE \/ 刷新失败，可手动重试/);
});

test('主导航与配置链接始终保留一次性 token', () => {
  const html = readFileSync(dashboardPath, 'utf8');
  assert.match(html, /id="home-link"/);
  assert.match(html, /home-link[\s\S]*\/\?t=\$\{encodeURIComponent\(TOKEN\)\}/);
  assert.match(html, /data-config-link[\s\S]*\/config\?t=\$\{encodeURIComponent\(TOKEN\)\}/);
});

test('范围切换失败保留旧范围标识，且不请求新范围的上一周期', () => {
  const html = readFileSync(dashboardPath, 'utf8');
  assert.match(html, /loadedSelection/);
  assert.match(html, /previousBaseRange/);
  assert.match(html, /if\s*\(!previousBaseRange\s*\|\|\s*requestId\s*!==\s*state\.requestId\)\s*return/);
  assert.match(html, /旧快照/);
});

test('配置页可返回分析，服务端主入口切换到 dashboard', () => {
  const app = readFileSync(appPath, 'utf8');
  const server = readFileSync(serverPath, 'utf8');
  assert.match(app, /id="back-dashboard"/);
  assert.match(app, /back-dashboard[\s\S]*\/\?t=/);
  assert.match(server, /const DASHBOARD_HTML/);
  assert.match(server, /['"]\/['"]:\s*DASHBOARD_HTML/);
});

test('生产页面的内联模块脚本语法有效', () => {
  const html = readFileSync(dashboardPath, 'utf8');
  const match = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(match, '应有内联模块脚本');
  const withoutImports = match[1].replace(/import\s*\{[\s\S]*?\}\s*from\s*'\/[^']+';/g, '');
  assert.doesNotThrow(() => new Function(withoutImports));
});

test('配置校验错误边框不被统一输入样式覆盖', () => {
  const app = readFileSync(appPath, 'utf8');
  const badRule = app.lastIndexOf('input.bad');
  const unifiedInputRule = app.lastIndexOf('input[type=text],input[type=password],input[type=number],select');
  assert.ok(badRule > unifiedInputRule, 'input.bad 必须位于统一输入样式之后');
});

test('全部主页面共享统一 /ui.css、响应式顶栏导航和主题', () => {
  const app = readFileSync(appPath, 'utf8');
  const dashboard = readFileSync(dashboardPath, 'utf8');
  const models = readFileSync(new URL('../src/web/models.html', import.meta.url), 'utf8');
  for (const page of [dashboard, models, app]) {
    assert.ok(page.includes('href="/ui.css"'), '页面缺少共享样式 /ui.css');
    assert.ok(page.includes('llm-usage-theme'), '页面缺少共享主题键');
    assert.equal(/<(?:script|link)[^>]+(?:src|href)="https?:/i.test(page), false);
  }
  for (const token of ['class="topbar"', 'class="topnav"', 'id="config-theme-toggle"', 'id="config-home-link"']) {
    assert.ok(app.includes(token), `配置页缺少 ${token}`);
  }
  for (const id of ['app', 'banner', 'save', 'status', 'config-path', 'back-dashboard']) {
    assert.match(app, new RegExp(`id="${id}"`), `现有配置 DOM id ${id} 被移除`);
  }
});

test('分析页顶部进度条按周一到周五 5 个工作日计算并渲染 5 格', () => {
  const html = readFileSync(dashboardPath, 'utf8');
  assert.match(html, /\.week-track\s*\{[^}]*repeat\(5,\s*1fr\)/);
  assert.match(html, /工作日进度/);
  assert.match(html, /for\s*\(let i\s*=\s*0;\s*i\s*<\s*5;\s*i\+\+\)/);
  assert.match(html, /day\s*>=\s*5\s*\?\s*1\s*:/);
});
