import { copyFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CONFIG_PATH,
  DEFAULT_PROVIDERS,
  DEFAULT_UPDATE,
  DEFAULT_WATCH,
  loadStoredConfig,
  saveStoredConfig,
} from './config.mjs';
import { applyDiscoveredCandidates, discoverProviders } from './discover.mjs';
import { PROVIDERS } from './providers/index.mjs';
import { COLORS, DIM, RESET } from './utils.mjs';

const KEY_PROVIDER_PROMPTS = {
  kimi: '请输入 Kimi Coding API Key：',
  glm: '请输入 GLM Coding Pro API Key：',
};

const STATUS_RANK = { ready: 0, unverified: 1, failed: 2 };

export function mergeProviderConfig(existing, enabled) {
  return { ...existing, enabled };
}

// 额外账号实例（kimi-2 等）由用户手写维护，--setup 不管理但必须原样带过来，
// 否则这份整份重写会把它们连同 Key 一起抹掉
export function retainUnmanagedProviders(providers, existing) {
  for (const [key, value] of Object.entries(existing)) {
    if (providers[key]) continue;
    providers[key] = value;
  }
  return providers;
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

function pickBestBuiltinCandidate(candidates, key) {
  return (candidates || [])
    .filter(item => item.type === key && !item.willCreateNewInstance)
    .sort((a, b) => (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9))[0] || null;
}

function formatChoiceLabel(baseName, existingEntry, candidate) {
  if (!candidate) {
    return existingEntry?.enabled === true ? `${baseName} — 已启用` : baseName;
  }
  if (candidate.secretMode === 'env') {
    const detail = candidate.preview ? ` · ${candidate.preview}` : '';
    return `${baseName} — ✓ 环境变量生效 (${candidate.source}${detail})`;
  }
  if (candidate.status === 'ready') {
    const detail = candidate.preview ? ` · ${candidate.preview}` : '';
    const extra = candidate.secretMode === 'key' ? ' · 自动填入 Key' : '';
    return `${baseName} — ✓ 可用 (${candidate.source}${detail}${extra})`;
  }
  if (candidate.status === 'unverified') {
    return `${baseName} — 已发现 (${candidate.source})`;
  }
  return `${baseName} — ! 已发现但暂不可用 (${candidate.source}${candidate.error ? `: ${candidate.error}` : ''})`;
}

// 首次初始化自动预勾选全部已验通候选；已有启用渠道时仅保留既有 enabled 状态，不勾回刻意停用的渠道。
export function buildSetupChoices(stored, discovery) {
  const existing = stored?.providers || {};
  const isFirstTime = !stored || !Object.values(existing).some(item => item?.enabled === true);
  const candidates = discovery?.candidates || [];
  const keys = Object.keys(DEFAULT_PROVIDERS);

  const choices = keys.map(key => {
    const baseName = PROVIDERS[key]?.name || key;
    const candidate = pickBestBuiltinCandidate(candidates, key);
    const checked = isFirstTime
      ? Boolean(candidate && candidate.status === 'ready' && candidate.secretMode !== 'env')
      : existing[key]?.enabled === true;

    return {
      name: formatChoiceLabel(baseName, existing[key], candidate),
      value: key,
      checked,
      candidate,
      isExtraInstance: false,
    };
  });

  for (const candidate of candidates) {
    if (!candidate.willCreateNewInstance || candidate.status !== 'ready') continue;
    const detail = candidate.preview ? ` · ${candidate.preview}` : '';
    choices.push({
      name: `${candidate.typeName} [新增 ${candidate.suggestedName}] — ✓ 可用 (${candidate.source}${detail})`,
      value: `extra:${candidate.id}`,
      checked: isFirstTime,
      candidate,
      isExtraInstance: true,
    });
  }

  return choices;
}

function printDiscoveryBrief(discovery, log) {
  const candidates = discovery?.candidates || [];
  const ready = candidates.filter(item => item.status === 'ready');
  const failed = candidates.filter(item => item.status === 'failed');
  if (candidates.length === 0) {
    log(`${DIM}未在本机官方路径检测到已有凭据，请直接勾选并配置需要的 Provider。${RESET}`);
    return;
  }
  const summaryParts = [];
  if (ready.length > 0) summaryParts.push(`${COLORS.green}${ready.length} 个可用${RESET}`);
  if (failed.length > 0) summaryParts.push(`${COLORS.yellow}${failed.length} 个暂不可用${RESET}`);
  if (summaryParts.length === 0) summaryParts.push(`发现 ${candidates.length} 个本地凭据`);
  log(`扫描完成（${(discovery.durationMs / 1000).toFixed(1)}s）：${summaryParts.join('，')}`);
}

async function resolveKeyProviderConfig({ key, old, candidate, prompts, log }) {
  const cfg = mergeProviderConfig(old, true);
  if (key === 'glm') cfg.cookie = old.cookie ?? '';

  if (old.api_key) {
    cfg.api_key = old.api_key;
    return cfg;
  }

  if (candidate?.secretMode === 'env') {
    log(`  ${PROVIDERS[key]?.name || key} 已通过 ${candidate.source} 生效，未将环境变量密钥写入 config.yaml`);
    return mergeProviderConfig(old, false);
  }

  if (candidate?.secretMode === 'key' && candidate.configPatch?.api_key) {
    if (candidate.status === 'ready' || candidate.status === 'unverified') {
      cfg.api_key = candidate.configPatch.api_key;
      log(`  ${PROVIDERS[key]?.name || key} 已自动导入凭据（来源：${candidate.source}）`);
      return cfg;
    }
    const useScanned = await prompts.confirm({
      message: `扫描到 ${candidate.source} 的 ${PROVIDERS[key]?.name || key} Key（${candidate.maskedCredential}），但联网验活失败（${candidate.error || '未知错误'}），仍使用此 Key 吗？（选否将手动输入）`,
      default: false,
    });
    if (useScanned) {
      cfg.api_key = candidate.configPatch.api_key;
      return cfg;
    }
  }

  cfg.api_key = await prompts.password({
    message: KEY_PROVIDER_PROMPTS[key] || `请输入 ${key} API Key：`,
    mask: '*',
  });
  return cfg;
}

// 交互式配置 provider（自动扫描官方凭据 + 合并式写入，保留已填 Key）
export async function configureProviders({
  configPath = CONFIG_PATH,
  discover = discoverProviders,
  prompts = null,
  log = (...a) => console.log(...a),
  verify = true,
  env = process.env,
  home = homedir(),
} = {}) {
  // 动态加载：install.mjs 在依赖装好前就会 import 本模块，静态 import 会 ERR_MODULE_NOT_FOUND
  const activePrompts = prompts || await import('@inquirer/prompts');
  const stored = loadStoredConfig(configPath);
  const existing = stored?.providers || {};
  const watch = { ...DEFAULT_WATCH, ...(stored?.watch || {}) };
  const update = { ...DEFAULT_UPDATE, ...(stored?.update || {}) };

  log(`\n${DIM}正在扫描本机官方 Provider 凭据${verify ? '并验证连通性' : ''}…${RESET}`);
  let discovery;
  try {
    discovery = await discover({ configPath, stored, verify, env, home });
    printDiscoveryBrief(discovery, log);
  } catch {
    discovery = { candidates: [], configuredOnly: [], missing: [], durationMs: 0, verified: false };
  }

  const choices = buildSetupChoices(stored, discovery);
  const choiceByValue = new Map(choices.map(item => [item.value, item]));
  const selected = await activePrompts.checkbox({
    message: '选择要启用的 provider（空格选择，回车确认，已填 Key 会保留）：',
    choices: choices.map(({ name, value, checked }) => ({ name, value, checked })),
  });

  const keys = Object.keys(DEFAULT_PROVIDERS);
  const providers = {};
  for (const key of keys) {
    const enabled = selected.includes(key);
    const old = existing[key] || {};
    const candidate = choiceByValue.get(key)?.candidate || null;

    if (!enabled) {
      providers[key] = mergeProviderConfig(old, false);
      continue;
    }

    if (Object.hasOwn(KEY_PROVIDER_PROMPTS, key)) {
      providers[key] = await resolveKeyProviderConfig({ key, old, candidate, prompts: activePrompts, log });
      continue;
    }

    const cfg = mergeProviderConfig(old, true);
    if (key === 'codex') {
      cfg.auth_path = candidate?.configPatch?.auth_path || old.auth_path || join(home, '.codex/auth.json');
      log(`  Codex 将自动读取 ${cfg.auth_path}`);
    } else if (key === 'claude') {
      log('  Claude 将自动读取 macOS Keychain / ~/.claude/.credentials.json');
    } else if (key === 'grok') {
      cfg.auth_path = candidate?.configPatch?.auth_path || old.auth_path || join(home, '.grok/auth.json');
      log(`  Grok 将自动读取 ${cfg.auth_path}（如未登录或过期请运行 grok login）`);
    } else if (key === 'antigravity') {
      cfg.cli_path = candidate?.configPatch?.cli_path || old.cli_path || 'agy';
      cfg.min_interval_sec = old.min_interval_sec ?? 300;
      log(`  Antigravity 将通过官方 agy usage --json 查询配额并启用本地缓存（最小间隔 ${cfg.min_interval_sec} 秒）`);
    }
    providers[key] = cfg;
  }

  retainUnmanagedProviders(providers, existing);

  let nextStored = { providers, watch, update };
  const selectedExtraCandidates = selected
    .filter(value => String(value).startsWith('extra:'))
    .map(value => choiceByValue.get(value)?.candidate)
    .filter(Boolean);
  if (selectedExtraCandidates.length > 0) {
    nextStored = applyDiscoveredCandidates(nextStored, selectedExtraCandidates).nextStored;
  }

  if (existsSync(configPath)) {
    copyFileSync(configPath, backupPathFor(configPath));
  }
  saveStoredConfig(nextStored, configPath);
  log(`✓ 配置已写入: ${configPath}`);
}
