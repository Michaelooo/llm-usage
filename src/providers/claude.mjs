import { fetchJson, proxyDispatcher } from '../utils.mjs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { probeAnthropicMessages } from './model-probe.mjs';

const KEYCHAIN_SERVICE = 'Claude Code-credentials';
const DEFAULT_API_BASE = 'https://api.anthropic.com';
const USAGE_URL = `${DEFAULT_API_BASE}/api/oauth/usage`;
const CREDENTIALS_FILE = join(homedir(), '.claude/.credentials.json');
const OAUTH_BETA = 'oauth-2025-04-20';

// 读 OAuth accessToken 并标明命中来源：优先 macOS Keychain（新版 CC 存这里），兜底老版本 .credentials.json
export function readAccessTokenWithSource(
  run = execSync,
  username = userInfo().username,
  credentialsFile = CREDENTIALS_FILE,
) {
  if (process.platform === 'darwin' || run !== execSync) {
    try {
      const raw = run(`/usr/bin/security find-generic-password -a "${username}" -s "${KEYCHAIN_SERVICE}" -w`, {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
      const token = JSON.parse(raw)?.claudeAiOauth?.accessToken;
      if (token) return { token, source: 'keychain' };
    } catch {}
  }
  try {
    const creds = JSON.parse(readFileSync(credentialsFile, 'utf8'));
    const token = creds?.claudeAiOauth?.accessToken;
    if (token) return { token, source: 'file', path: credentialsFile };
  } catch {}
  return null;
}

export function readAccessToken(run = execSync, username = userInfo().username) {
  return readAccessTokenWithSource(run, username)?.token || null;
}

function claudeHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'anthropic-version': '2023-06-01',
    'anthropic-beta': OAUTH_BETA,
    'User-Agent': 'claude-code/2.1',
  };
}

export default {
  name: 'Claude Code',
  color: '\x1b[35m',

  async listModels(config = {}, { signal } = {}) {
    const token = config.access_token || readAccessToken();
    if (!token) {
      throw new Error('缺少 Claude Code 登录态：请设置 LLM_USAGE_CLAUDE_ACCESS_TOKEN，或登录 Claude Code');
    }
    const baseUrl = (config.base_url || DEFAULT_API_BASE).replace(/\/$/, '');
    const data = await fetchJson(`${baseUrl}/v1/models`, {
      headers: claudeHeaders(token),
      dispatcher: proxyDispatcher,
      ...(signal ? { signal } : {}),
    });
    const items = Array.isArray(data) ? data : data?.data || data?.models || [];
    return {
      models: items.map(item => ({
        id: item?.id,
        name: item?.display_name || item?.name || item?.id,
        capabilities: [],
      })),
      meta: '渠道返回',
    };
  },

  async probeModel(config = {}, modelId, { signal, fetchImpl } = {}) {
    const token = config.access_token || readAccessToken();
    if (!token) {
      throw new Error('缺少 Claude Code 登录态：请设置 LLM_USAGE_CLAUDE_ACCESS_TOKEN，或登录 Claude Code');
    }
    const baseUrl = (config.base_url || DEFAULT_API_BASE).replace(/\/$/, '');
    return probeAnthropicMessages({
      url: `${baseUrl}/v1/messages`,
      headers: claudeHeaders(token),
      model: modelId,
      dispatcher: proxyDispatcher,
      signal,
      fetchImpl,
    });
  },

  async fetch(config) {
    const token = config.access_token || readAccessToken();
    let fiveHour = null, sevenDay = null;
    let fiveHourReset = null, sevenDayReset = null;
    const planName = '';

    if (token) {
      const request = () => fetchJson(USAGE_URL, {
        headers: {
          Authorization: `Bearer ${token}`,
          'User-Agent': 'claude-code/2.1',
        },
        dispatcher: proxyDispatcher,
      });
      let data;
      try {
        data = await request();
      } catch (error) {
        // TLS 偶发 ECONNRESET 时立即报错会让 watch 闪出 fetch failed，仅网络错误重试一次
        if (error.message !== 'fetch failed') throw error;
        await new Promise(resolve => setTimeout(resolve, 200));
        data = await request();
      }
      fiveHour = data.five_hour?.utilization ?? null;
      sevenDay = data.seven_day?.utilization ?? null;
      fiveHourReset = data.five_hour?.resets_at ?? null;
      sevenDayReset = data.seven_day?.resets_at ?? null;
    }

    if (fiveHour === null && sevenDay === null) {
      throw new Error('无法获取用量：请设置 LLM_USAGE_CLAUDE_ACCESS_TOKEN，或登录 Claude Code');
    }

    const toPercent = v => (v == null ? null : Math.round(Math.max(0, Math.min(100, v))));
    const lines = [];
    if (toPercent(fiveHour) !== null) {
      lines.push({ label: '5小时', percent: toPercent(fiveHour), resetTime: fiveHourReset });
    }
    if (toPercent(sevenDay) !== null) {
      lines.push({ label: '周限额', percent: toPercent(sevenDay), resetTime: sevenDayReset });
    }

    return { meta: planName, lines };
  },
};
