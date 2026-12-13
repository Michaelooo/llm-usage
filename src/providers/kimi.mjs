import { fetchJson } from '../utils.mjs';
import { probeOpenAiChat } from './model-probe.mjs';

const DEFAULT_BASE_URL = 'https://api.kimi.com/coding';

function kimiCapabilities(item) {
  const caps = [];
  if (item?.supports_reasoning) caps.push('推理');
  if (item?.supports_image_in) caps.push('图像');
  if (item?.supports_video_in) caps.push('视频');
  return caps;
}

function windowLabel(window) {
  const duration = Number(window.duration ?? 0);
  const unit = window.timeUnit ?? '';
  if (unit === 'TIME_UNIT_MINUTE' && duration > 0) {
    if (duration % 60 === 0) return `${duration / 60}小时`;
    return `${duration}分钟`;
  }
  if (unit === 'TIME_UNIT_HOUR' && duration > 0) return `${duration}小时`;
  if (unit === 'TIME_UNIT_DAY' && duration > 0) return `${duration}天`;
  if (unit === 'TIME_UNIT_SECOND' && duration > 0) return `${duration}秒`;
  return '窗口';
}

export default {
  name: 'Kimi Coding',
  color: '\x1b[35m',

  async listModels(config, { signal } = {}) {
    const apiKey = config?.api_key;
    if (!apiKey) {
      throw new Error('缺少配置：LLM_USAGE_KIMI_API_KEY 或 providers.kimi.api_key');
    }
    const baseUrl = (config.base_url || DEFAULT_BASE_URL).replace(/\/$/, '');
    const data = await fetchJson(`${baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      ...(signal ? { signal } : {}),
    });
    const items = Array.isArray(data) ? data : data?.data || data?.models || [];
    return {
      models: items.map(item => ({
        id: item?.id,
        name: item?.display_name || item?.name || item?.id,
        capabilities: kimiCapabilities(item),
      })),
      meta: '渠道返回',
    };
  },

  async probeModel(config, modelId, { signal, fetchImpl } = {}) {
    const apiKey = config?.api_key;
    if (!apiKey) {
      throw new Error('缺少配置：LLM_USAGE_KIMI_API_KEY 或 providers.kimi.api_key');
    }
    const baseUrl = (config.base_url || DEFAULT_BASE_URL).replace(/\/$/, '');
    return probeOpenAiChat({
      url: `${baseUrl}/v1/chat/completions`,
      headers: { Authorization: `Bearer ${apiKey}`, 'User-Agent': 'claude-code/2.1' },
      model: modelId,
      signal,
      fetchImpl,
    });
  },

  async fetch(config) {
    const url = 'https://api.kimi.com/coding/v1/usages';
    const apiKey = config.api_key;
    if (!apiKey) {
      throw new Error('缺少配置：LLM_USAGE_KIMI_API_KEY 或 providers.kimi.api_key');
    }

    const data = await fetchJson(url, { headers: { Authorization: `Bearer ${apiKey}` } });
    const usage = data.usage || {};
    const limitItem = (data.limits || [])[0] || {};
    const windowMeta = limitItem.window || {};
    const window = limitItem.detail || {};

    const mainLimit = Number(usage.limit ?? 0);
    const mainUsed = Number(usage.used ?? 0);
    const mainRemaining = Number(usage.remaining ?? 0);
    const mainPercent = mainLimit > 0 ? (mainUsed / mainLimit) * 100 : 0;

    const winLimit = Number(window.limit ?? 0);
    const winUsed = Number(window.used ?? 0);
    const winRemaining = Number(window.remaining ?? 0);
    const winPercent = winLimit > 0 ? (winUsed / winLimit) * 100 : 0;

    return {
      lines: [
        { label: '周限额', used: mainUsed, limit: mainLimit, unit: '次', percent: mainPercent, remaining: mainRemaining, resetTime: usage.resetTime },
        { label: `${windowLabel(windowMeta)}限额`, used: winUsed, limit: winLimit, unit: '次', percent: winPercent, remaining: winRemaining, resetTime: window.resetTime },
      ],
    };
  },
};
