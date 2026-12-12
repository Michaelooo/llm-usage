#!/usr/bin/env node
import {
  existsSync, mkdirSync, mkdtempSync, writeFileSync, chmodSync, readFileSync,
  appendFileSync, cpSync, realpathSync, rmSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { CONFIG_PATH } from './src/config.mjs';
import { configureProviders } from './src/setup.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const HOME = homedir();
const BIN_DIR = join(HOME, '.local/bin');
const BIN_TARGET = join(BIN_DIR, 'llm-usage');
const APP_DIR = join(HOME, '.local/share/llm-usage');

// bootstrap 重启时带 --resume：第二次进程跳过版本检查/复制/重启，直接续接安装
const RESUME = process.argv.includes('--resume');

function log(...args) {
  console.log(...args);
}

function checkNodeVersion() {
  const v = process.version;
  const major = Number(v.slice(1).split('.')[0]);
  if (major < 18) {
    throw new Error(`需要 Node.js >= 18，当前 ${v}`);
  }
  log(`✓ Node.js ${v}`);
}

// 安装目录里由运行期写入的本地状态文件，重装时不能随整目录替换一起删掉
const PRESERVED_RUNTIME_FILES = ['.usage-history.json', '.update-check.json'];

export function installApp({ sourceDir = __dirname, appDir = APP_DIR, log: writeLog = log } = {}) {
  // 防御：如果 install.mjs 已经在目标目录运行，不要自毁复制
  if (sourceDir === appDir || sourceDir.startsWith(`${appDir}/`)) {
    writeLog(`✓ 应用目录已经是当前目录: ${appDir}`);
    return;
  }

  // 把当前项目完整拷贝到 ~/.local/share/llm-usage，同时保留已有运行期数据
  const preserved = [];
  let backupDir = null;
  if (existsSync(appDir)) {
    for (const name of PRESERVED_RUNTIME_FILES) {
      const src = join(appDir, name);
      if (!existsSync(src)) continue;
      if (!backupDir) backupDir = mkdtempSync(join(tmpdir(), 'llm-usage-preserve-'));
      cpSync(src, join(backupDir, name), { preserveTimestamps: true });
      preserved.push(name);
    }
    rmSync(appDir, { recursive: true, force: true });
  }

  const skippedRootFiles = new Set(PRESERVED_RUNTIME_FILES.map(name => join(sourceDir, name)));
  try {
    mkdirSync(appDir, { recursive: true });
    cpSync(sourceDir, appDir, {
      recursive: true,
      filter: (src) => !src.includes('node_modules') && !skippedRootFiles.has(src),
    });
    if (backupDir) {
      for (const name of preserved) {
        cpSync(join(backupDir, name), join(appDir, name), { force: true, preserveTimestamps: true });
      }
    }
  } catch (err) {
    if (backupDir) {
      err.message = `${err.message}（本地数据备份仍保留在 ${backupDir}）`;
    }
    throw err;
  }

  if (backupDir) {
    rmSync(backupDir, { recursive: true, force: true });
    writeLog(`✓ 已保留本地数据: ${preserved.join(', ')}`);
  }
  writeLog(`✓ 已安装应用目录: ${appDir}`);
}

function bootstrapToAppDir() {
  // 如果当前不在 APP_DIR，复制过去后重新在 APP_DIR 运行 install.mjs
  // 这样 npm install 和 import 依赖都在 APP_DIR 上下文
  if (__dirname === APP_DIR || __dirname.startsWith(`${APP_DIR}/`)) {
    return;
  }
  log('→ 切换到应用目录继续安装...');
  execSync(`node "${APP_DIR}/install.mjs" --resume`, { stdio: 'inherit' });
  process.exit(0);
}

function installDeps() {
  const requiredDeps = [
    'node_modules/@inquirer/prompts',
    'node_modules/@tokscale/cli',
  ];
  const hasDeps = requiredDeps.every(path => existsSync(join(APP_DIR, path)));
  if (hasDeps) {
    log('✓ 依赖已安装');
    return;
  }
  log('→ 安装依赖...');
  execSync('npm install --omit=dev', {
    cwd: APP_DIR,
    stdio: 'inherit',
  });
}

// 版本戳用于让启动时的更新检查判断副本是否已经是最新，失败不影响安装
function writeVersionStamp() {
  try {
    const { version } = JSON.parse(readFileSync(join(APP_DIR, 'package.json'), 'utf-8'));
    writeFileSync(
      join(APP_DIR, '.install-stamp.json'),
      `${JSON.stringify({ version, installedAt: new Date().toISOString() }, null, 2)}\n`,
      'utf-8',
    );
  } catch (error) {
    log(`! 版本戳写入失败: ${error.message}`);
  }
}

function installBinary() {
  mkdirSync(BIN_DIR, { recursive: true });
  const wrapper = `#!/usr/bin/env sh
exec node "${APP_DIR}/bin/llm-usage.mjs" "$@"
`;
  writeFileSync(BIN_TARGET, wrapper, 'utf-8');
  chmodSync(BIN_TARGET, 0o755);
  log(`✓ 已安装可执行文件: ${BIN_TARGET}`);
}

function ensureShellAlias() {
  const shells = [
    { file: join(HOME, '.zshrc'), name: 'zsh' },
    { file: join(HOME, '.bashrc'), name: 'bash' },
  ];

  const aliasLine = `alias llm-usage='${BIN_TARGET}'`;

  for (const { file, name } of shells) {
    if (!existsSync(file)) continue;
    let content = readFileSync(file, 'utf-8');
    if (content.includes('llm-usage=')) {
      content = content.replace(/alias\s+llm-usage=.*/g, aliasLine);
      writeFileSync(file, content, 'utf-8');
      log(`✓ 已更新 ${name} 中的 llm-usage alias`);
      continue;
    }
    appendFileSync(file, `\n# llm-usage\n${aliasLine}\n`);
    log(`✓ 已添加 alias 到 ${file}`);
  }
}

async function main() {
  if (!RESUME) {
    checkNodeVersion();
    installApp();
    bootstrapToAppDir();
  }
  installDeps();
  writeVersionStamp();
  installBinary();
  ensureShellAlias();
  // 仅首次安装（无 config）才交互配置；重装不覆盖已有 config
  if (!existsSync(CONFIG_PATH)) {
    await configureProviders();
  }

  log('\n安装完成。请重新加载 shell 配置或新建终端窗口：');
  log('  source ~/.zshrc');
  log('  # 或');
  log('  source ~/.bashrc');
  log('\n然后运行: llm-usage');
  log('如需添加/修改 provider: llm-usage web（资源分析与配置面板）或 llm-usage --setup（终端交互）');
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return resolve(process.argv[1]) === __filename;
  }
}

if (isExecutedDirectly()) {
  main().catch((err) => {
    console.error(`\n安装失败: ${err.message}`);
    process.exit(1);
  });
}
