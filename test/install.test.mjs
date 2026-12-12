import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installApp } from '../install.mjs';

test('重装应用目录时保留 .usage-history.json 与 .update-check.json，同时替换代码文件', t => {
  const root = mkdtempSync(join(tmpdir(), 'llm-usage-install-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sourceDir = join(root, 'repo');
  const appDir = join(root, 'app');
  mkdirSync(join(sourceDir, 'src'), { recursive: true });
  mkdirSync(join(sourceDir, 'node_modules/pkg'), { recursive: true });
  writeFileSync(join(sourceDir, 'src/week.mjs'), 'export const v = 2;\n');
  writeFileSync(join(sourceDir, 'node_modules/pkg/index.js'), 'ignored');
  // 即使源码目录里误留了同名缓存文件，也不能覆盖用户已有的真实运行数据
  writeFileSync(join(sourceDir, '.usage-history.json'), '{"stale":true}\n');

  mkdirSync(join(appDir, 'src'), { recursive: true });
  writeFileSync(join(appDir, 'src/week.mjs'), 'export const v = 1;\n');
  writeFileSync(join(appDir, 'src/obsolete.mjs'), 'should be removed');
  const realHistory = JSON.stringify({ version: 1, days: [{ date: '2026-12-03', tokens: 123456 }] });
  const realUpdateCache = JSON.stringify({ checkedAt: 1764720000000, latest: '0.3.19' });
  writeFileSync(join(appDir, '.usage-history.json'), realHistory);
  writeFileSync(join(appDir, '.update-check.json'), realUpdateCache);

  const logs = [];
  installApp({ sourceDir, appDir, log: msg => logs.push(msg) });

  assert.equal(readFileSync(join(appDir, 'src/week.mjs'), 'utf8'), 'export const v = 2;\n');
  assert.equal(existsSync(join(appDir, 'src/obsolete.mjs')), false, '旧代码文件应被清理');
  assert.equal(existsSync(join(appDir, 'node_modules')), false, '源码目录的 node_modules 不应被拷贝');
  assert.equal(readFileSync(join(appDir, '.usage-history.json'), 'utf8'), realHistory, '用量历史必须原样保留');
  assert.equal(readFileSync(join(appDir, '.update-check.json'), 'utf8'), realUpdateCache, '更新检查缓存必须原样保留');
  assert.ok(logs.some(line => line.includes('.usage-history.json')), '应提示保留了本地数据');
});

test('首次安装（目标目录不存在）时正常拷贝应用文件且不报错', t => {
  const root = mkdtempSync(join(tmpdir(), 'llm-usage-install-fresh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sourceDir = join(root, 'repo');
  const appDir = join(root, 'nested/app');
  mkdirSync(join(sourceDir, 'src'), { recursive: true });
  writeFileSync(join(sourceDir, 'src/index.mjs'), 'export const ok = true;\n');

  installApp({ sourceDir, appDir, log: () => {} });

  assert.equal(readFileSync(join(appDir, 'src/index.mjs'), 'utf8'), 'export const ok = true;\n');
});

test('源目录与目标目录相同时跳过复制，不误删本地数据', t => {
  const root = mkdtempSync(join(tmpdir(), 'llm-usage-install-same-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(join(root, '.usage-history.json'), '{"keep":true}');
  installApp({ sourceDir: root, appDir: root, log: () => {} });

  assert.equal(readFileSync(join(root, '.usage-history.json'), 'utf8'), '{"keep":true}');
});
