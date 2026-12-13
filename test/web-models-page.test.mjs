import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';

const modelsPath = new URL('../src/web/models.html', import.meta.url);
const dashboardPath = new URL('../src/web/dashboard.html', import.meta.url);
const appPath = new URL('../src/web/app.html', import.meta.url);
const serverPath = new URL('../src/web/server.mjs', import.meta.url);

test('模型目录页面具备实时、观测、筛选、探测和安全渲染契约', () => {
  const html = readFileSync(modelsPath, 'utf8');
  for (const id of [
    'models-refresh', 'filter-provider', 'model-search', 'realtime-content',
    'observed-content', 'models-loading', 'models-error', 'models-empty',
    'models-probe-batch', 'models-probe-stop', 'probe-status-filter',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少 ${id}`);
  }
  assert.match(html, /\/api\/models/);
  assert.match(html, /\/api\/models\/probe/);
  assert.match(html, /textContent/);
  assert.match(html, /createElement\('table'\)/);
  assert.match(html, /createElement\('thead'\)/);
  assert.match(html, /node\('th'/);
  assert.match(html, /prefers-reduced-motion/);
  assert.equal(html.includes('innerHTML'), false);
  assert.equal(/<(?:script|link)[^>]+(?:src|href)="https?:/i.test(html), false);
  assert.equal(html.includes('sk-demo-not-a-real-token'), false);
});

test('模型目录导航和服务端页面都保留一次性 token', () => {
  const dashboard = readFileSync(dashboardPath, 'utf8');
  const app = readFileSync(appPath, 'utf8');
  const server = readFileSync(serverPath, 'utf8');
  assert.match(dashboard, /models-link/);
  assert.match(dashboard, /models-link[\s\S]*\/models\?t=\$\{encodeURIComponent\(TOKEN\)\}/);
  assert.match(app, /models-link/);
  assert.match(app, /models-link[\s\S]*\/models\?t=\$\{encodeURIComponent\(TOKEN\)\}/);
  assert.match(server, /['"]\/models['"]:\s*MODELS_HTML/);
});
