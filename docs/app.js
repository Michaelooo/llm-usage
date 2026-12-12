const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svgEl(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function compactNum(value) {
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(Math.round(value));
}

function fmtUsd(value) {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDuration(minutes) {
  if (minutes >= 60) return `${(minutes / 60).toFixed(1)}h`;
  return `${Math.round(minutes)}m`;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// ============================================================================
// 1. CENTRALIZED POLITE TOAST & CLIPBOARD
// ============================================================================
let toastTimer = null;

function showToast(message) {
  const toast = $('#toast');
  if (!toast) return;
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 2400);
}

async function copyText(text, triggerButton) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }

  if (triggerButton) {
    triggerButton.classList.add('is-copied');
    const labelTarget = triggerButton.querySelector('.cmd-copy-hint') || triggerButton.querySelector('span:last-child') || triggerButton;
    const prev = labelTarget.textContent;
    labelTarget.textContent = '已复制';
    setTimeout(() => {
      triggerButton.classList.remove('is-copied');
      labelTarget.textContent = prev;
    }, 1600);
  }
  showToast(`已复制：${text.length > 48 ? `${text.slice(0, 48)}…` : text}`);
}

// ============================================================================
// 2. DARK MODE TWO-STATE TOGGLE (dark-mode-toggle guide)
// ============================================================================
function initThemeToggle() {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const toggleBtn = $('#theme-toggle');
  if (!meta || !toggleBtn) return;

  const mqDark = window.matchMedia('(prefers-color-scheme: dark)');

  function getStored() {
    try {
      const val = localStorage.getItem('color-scheme');
      return val === 'light' || val === 'dark' ? val : null;
    } catch {
      return null;
    }
  }

  function applyMeta(value) {
    document.documentElement.classList.add('theme-switching');
    if (value === 'light' || value === 'dark') {
      meta.content = value;
      document.documentElement.dataset.colorScheme = value;
    } else {
      meta.content = 'light dark';
      delete document.documentElement.dataset.colorScheme;
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        document.documentElement.classList.remove('theme-switching');
      });
    });
  }

  toggleBtn.addEventListener('click', () => {
    const systemScheme = mqDark.matches ? 'dark' : 'light';
    const currentRendered = getStored() ?? systemScheme;
    const target = currentRendered === 'dark' ? 'light' : 'dark';

    try {
      if (target === systemScheme) {
        localStorage.removeItem('color-scheme');
        applyMeta(null);
        showToast(`已跟随系统主题（${target === 'dark' ? '深色' : '浅色'}）`);
      } else {
        localStorage.setItem('color-scheme', target);
        applyMeta(target);
        showToast(`已切换到${target === 'dark' ? '深色碳黑' : '浅色图纸'}主题`);
      }
    } catch {
      applyMeta(target);
    }
  });

  window.addEventListener('storage', (event) => {
    if (event.key === 'color-scheme') {
      applyMeta(event.newValue);
    }
  });
}

// ============================================================================
// 3. SCROLL PROGRESS INDICATOR FALLBACK (scroll-progress-indicator guide)
// ============================================================================
function initScrollProgressFallback() {
  const bar = $('#scroll-progress');
  if (!bar) return;
  if (CSS.supports('animation-timeline', 'scroll()') || prefersReducedMotion()) return;

  const update = () => {
    const scrollable = document.documentElement.scrollHeight - window.innerHeight;
    const ratio = scrollable > 0 ? clamp(window.scrollY / scrollable, 0, 1) : 0;
    bar.style.transform = `scaleX(${ratio})`;
  };
  window.addEventListener('scroll', update, { passive: true });
  window.addEventListener('resize', update, { passive: true });
  update();
}

// ============================================================================
// 4. ACCESSIBLE TABS CONTROLLER (tabs guide: focusgroup + keyboard + beforematch)
// ============================================================================
function initTabs(onTabActivate) {
  const tablists = $$('[role="tablist"]');

  for (const list of tablists) {
    const tabs = $$('[role="tab"]', list);
    const panels = tabs.map((tab) => document.getElementById(tab.dataset.panel)).filter(Boolean);

    function activate(targetTab, { focus = false } = {}) {
      for (const tab of tabs) {
        const selected = tab === targetTab;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        tab.toggleAttribute('focusgroupstart', selected);

        const panel = document.getElementById(tab.dataset.panel);
        if (!panel) continue;
        if (selected) {
          panel.hidden = false;
        } else {
          panel.hidden = 'until-found';
        }
      }

      if (focus) {
        targetTab.focus();
      }
      targetTab.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
      onTabActivate?.(list, targetTab);
    }

    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => activate(tab));

      // Selection follows focus on arrow / Home / End navigation
      tab.addEventListener('keydown', (event) => {
        let nextIndex = null;
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = tabs.length - 1;
        if (nextIndex === null) return;
        event.preventDefault();
        activate(tabs[nextIndex], { focus: true });
      });
    });

    // Keep tabs synced when browser find-in-page matches hidden="until-found" content
    panels.forEach((panel) => {
      panel.addEventListener('beforematch', () => {
        const owner = tabs.find((tab) => tab.dataset.panel === panel.id);
        if (owner) activate(owner);
      });
    });

    // Fallback horizontal overflow fade hints when scroll-driven animations unsupported
    if (!CSS.supports('animation-timeline', 'scroll()') && tabs.length >= 2) {
      const first = tabs[0];
      const last = tabs[tabs.length - 1];
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.target === first) {
              list.classList.toggle('more-start', entry.intersectionRatio < 1);
            } else if (entry.target === last) {
              list.classList.toggle('more-end', entry.intersectionRatio < 1);
            }
          }
        },
        { root: list, threshold: 1, rootMargin: '1px' },
      );
      observer.observe(first);
      observer.observe(last);
    }
  }
}

// ============================================================================
// 5. WORKDAY PROGRESS ENGINE (ported from src/week.mjs)
// ============================================================================
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const EIGHTHS = '▏▎▍▌▋▊▉█';
const FLOW_PERIOD_MS = 4000;
const FLOW_SHADES = [
  '#1f5b63', '#236b73', '#287e84', '#2e9396', '#37aab0',
  '#46c1c4', '#5fd6c5', '#82e6ba', '#a9f37f', '#c7ff3d',
];

function computeWeekProgress(mode = 'live', nowMs = Date.now()) {
  if (mode === 'mon') {
    return { fraction: 0.11, percent: 11, dayIndex: 0, weekday: '周一', remainingText: '4天11小时', isWeekend: false };
  }
  if (mode === 'wed') {
    return { fraction: 0.52, percent: 52, dayIndex: 2, weekday: '周三', remainingText: '2天9小时', isWeekend: false };
  }
  if (mode === 'fri') {
    return { fraction: 0.91, percent: 91, dayIndex: 4, weekday: '周五', remainingText: '10小时', isWeekend: false };
  }
  if (mode === 'weekend') {
    return { fraction: 1, percent: 100, dayIndex: 5, weekday: '周六', remainingText: '周末愉快', isWeekend: true };
  }

  const now = new Date(nowMs);
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  const dayIndex = (now.getDay() + 6) % 7;
  const isWeekend = dayIndex >= 5;
  const start = new Date(y, m, d - dayIndex).getTime();
  const end = new Date(y, m, d - dayIndex + 5).getTime();
  const fraction = isWeekend ? 1 : clamp((nowMs - start) / (end - start), 0, 1);
  const remainingMs = Math.max(0, end - nowMs);
  const minutes = Math.floor(remainingMs / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  let remainingText = '不足1分钟';
  if (isWeekend) remainingText = '周末愉快';
  else if (days > 0 && hours > 0) remainingText = `${days}天${hours}小时`;
  else if (days > 0) remainingText = `${days}天`;
  else if (hours > 0) remainingText = `${hours}小时`;
  else if (minutes > 0) remainingText = `${minutes}分钟`;

  return {
    fraction,
    percent: Math.floor(fraction * 100),
    dayIndex,
    weekday: WEEKDAYS[dayIndex],
    remainingText,
    isWeekend,
  };
}

function renderFlowTrack(container, progress, { width = 24, nowMs = Date.now(), animated = true } = {}) {
  const filled = progress.fraction * width;
  const solid = Math.floor(filled);
  const partial = Math.round((filled - solid) * 8);
  const phase = animated ? (((nowMs % FLOW_PERIOD_MS) + FLOW_PERIOD_MS) % FLOW_PERIOD_MS) / FLOW_PERIOD_MS : 0.25;
  const phaseRad = phase * 2 * Math.PI;
  const filledEnd = partial > 0 ? Math.min(width, solid + 1) : Math.min(width, solid);
  const invSolid = 1 / Math.max(1, solid);

  const trackSpan = el('span', 'week-flow-cells');
  for (let i = 0; i < filledEnd; i += 1) {
    const ch = i < solid ? '█' : EIGHTHS[partial - 1];
    const wave = 0.5 + 0.5 * Math.sin(i / 2.6 - phaseRad);
    const toward = i < solid ? i * invSolid : 1;
    const shadeIdx = Math.min(FLOW_SHADES.length - 1, Math.floor(wave * 5.6 + toward * 3.6));
    const cell = el('span', '', ch);
    cell.style.color = FLOW_SHADES[shadeIdx];
    trackSpan.append(cell);
  }
  if (filledEnd < width) {
    const empty = el('span', 'term-dim', '░'.repeat(width - filledEnd));
    trackSpan.append(empty);
  }

  const pct = el('span', 'week-pct', `${progress.percent}%`);
  const detail = el('span', 'term-dim', progress.isWeekend ? `${progress.weekday} · 周末愉快` : `${progress.weekday} · 剩 ${progress.remainingText}`);
  container.replaceChildren(trackSpan, pct, detail);
}

// ============================================================================
// 6. HERO TERMINAL SIMULATOR (OVERVIEW / WATCH+RACE / HISTORY / JSON)
// ============================================================================
const BASE_PROVIDERS = [
  {
    id: 'claude',
    name: 'Claude Code',
    color: '#d89bff',
    meta: 'Pro / Max · Keychain',
    lines: [
      { label: '5小时', percent: 38.0, extra: '重置 2h14m' },
      { label: '周限额', percent: 54.0, extra: '重置 周一 08:00' },
    ],
  },
  {
    id: 'codex',
    name: 'Codex',
    color: '#ffc247',
    meta: '重置券 2 · auth.json',
    lines: [
      { label: '5小时', percent: 66.0, extra: '重置 3h40m' },
      { label: '周限额', percent: 42.0, extra: '重置 4天6小时' },
    ],
  },
  {
    id: 'kimi',
    name: 'Kimi Coding',
    color: '#c7ff3d',
    meta: 'API Key',
    lines: [
      { label: '周限额', used: 312, limit: 1000, unit: '次', percent: 31.2, extraPrefix: '剩余' },
      { label: '5小时限额', used: 24, limit: 60, unit: '次', percent: 40.0, extraPrefix: '剩余' },
    ],
  },
  {
    id: 'glm',
    name: 'GLM Coding Pro',
    color: '#76baff',
    meta: 'API Key',
    lines: [
      { label: '5小时Token', percent: 72.0, extra: '重置 1h52m' },
      { label: '月度 MCP', used: 48, limit: 200, unit: '次', percent: 24.0, extraPrefix: '剩余' },
    ],
  },
  {
    id: 'grok',
    name: 'Grok',
    color: '#5be2d8',
    meta: 'SuperGrok · auth.json',
    lines: [
      { label: '周额度', percent: 86.0, isRemainingPct: true, extra: '重置 周日 00:00' },
    ],
  },
];

const TODAY_TOKENS = [
  { client: 'Claude Code', model: 'claude-opus-4-6', input: 428000, output: 196000, cache: 21400000, cost: 9.84 },
  { client: 'Codex', model: 'gpt-5.3-codex', input: 362000, output: 148000, cache: 13200000, cost: 5.12 },
  { client: 'Cursor', model: 'claude-sonnet-4-6', input: 245000, output: 98000, cache: 8900000, cost: 3.16 },
  { client: 'Kimi', model: 'kimi-k2.5', input: 192000, output: 74000, cache: 3360000, cost: 1.30 },
];

const termState = {
  multiplier: 1,
  simDay: 'live',
  motionPaused: prefersReducedMotion(),
  watchCountdown: 58,
  watchCycle: 0,
  deltas: {},
  racing: false,
  historyRange: '7d',
  historyCursor: null,
};

function computeScaledProviders() {
  const boost = termState.watchCycle * 1.4;
  return BASE_PROVIDERS.map((provider) => ({
    ...provider,
    lines: provider.lines.map((line, lineIdx) => {
      const key = `${provider.id}:${lineIdx}`;
      const rawPct = line.percent * termState.multiplier + (termState.deltas[key] ? boost : 0);
      const percent = Number(clamp(rawPct, 1, 100).toFixed(1));
      const next = { ...line, percent, key };
      if (line.limit !== undefined) {
        const used = Math.min(line.limit, Math.round((percent / 100) * line.limit));
        next.used = used;
        next.remaining = Math.max(0, line.limit - used);
      }
      if (line.isRemainingPct) {
        next.remainingPct = Number(Math.max(0, 100 - percent).toFixed(1));
      }
      return next;
    }),
  }));
}

function barLevelClass(percent) {
  if (percent >= 85) return 'level-danger';
  if (percent >= 60) return 'level-warning';
  return 'level-good';
}

function makeAsciiBar(percent, width = 16) {
  const clamped = clamp(percent, 0, 100);
  let filled = Math.round((clamped / 100) * width);
  if (clamped > 0 && filled === 0) filled = 1;
  if (clamped < 100 && filled === width) filled = width - 1;
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

function renderQuotaList(container, providers, { showDeltas = false } = {}) {
  container.replaceChildren();
  const barWidth = window.innerWidth <= 640 ? 12 : 16;

  for (const provider of providers) {
    const block = el('div', 'quota-provider');
    const head = el('div', 'quota-provider-head');
    const dot = el('span', 'quota-dot', '●');
    dot.style.color = provider.color;
    const name = el('span', '', provider.name);
    name.style.color = provider.color;
    head.append(dot, name);
    if (provider.meta) {
      head.append(el('span', 'quota-meta', `· ${provider.meta}`));
    }
    block.append(head);

    for (const line of provider.lines) {
      const row = el('div', 'quota-row');
      row.append(el('span', 'quota-label', `[${line.label}]`));

      const usageText = line.limit !== undefined ? `${line.used} / ${line.limit}${line.unit}` : '—';
      row.append(el('span', 'quota-usage', usageText));

      const bar = el('span', `quota-bar ${barLevelClass(line.percent)}`, makeAsciiBar(line.percent, barWidth));
      row.append(bar);

      row.append(el('span', 'quota-pct', `${line.percent.toFixed(1)}%`));

      const extraWrap = el('span', 'quota-extra');
      const parts = [];
      if (line.remaining !== undefined) parts.push(`剩余 ${line.remaining}${line.unit}`);
      if (line.remainingPct !== undefined) parts.push(`剩余 ${line.remainingPct.toFixed(1)}%`);
      if (line.extra) parts.push(line.extra);
      extraWrap.textContent = parts.length ? `(${parts.join(' · ')})` : '';

      if (showDeltas && termState.deltas[line.key]) {
        extraWrap.append(el('span', 'delta-tag', `+${termState.deltas[line.key]}%`));
      }
      row.append(extraWrap);
      block.append(row);
    }

    container.append(block);
  }
}

function renderOverviewTokens() {
  const container = $('#overview-tokens');
  if (!container) return;
  container.replaceChildren();

  const head = el('div', 'term-token-row is-head');
  ['客户端', '模型', '输入', '输出', '缓存', '费用'].forEach((label, idx) => {
    head.append(el('span', idx >= 2 ? 'num' : '', label));
  });
  container.append(head);

  let totalInput = 0;
  let totalOutput = 0;
  let totalCache = 0;
  let totalCost = 0;
  const costFactor = 0.7 + termState.multiplier * 0.3;

  for (const row of TODAY_TOKENS) {
    const input = Math.round(row.input * costFactor);
    const output = Math.round(row.output * costFactor);
    const cache = Math.round(row.cache * costFactor);
    const cost = row.cost * costFactor;
    totalInput += input;
    totalOutput += output;
    totalCache += cache;
    totalCost += cost;

    const line = el('div', 'term-token-row');
    line.append(
      el('span', '', row.client),
      el('span', 'term-dim', row.model),
      el('span', 'num', compactNum(input)),
      el('span', 'num', compactNum(output)),
      el('span', 'num', compactNum(cache)),
      el('span', 'num', fmtUsd(cost)),
    );
    container.append(line);
  }

  const totalTokens = totalInput + totalOutput + totalCache;
  const totalRow = el('div', 'term-token-row is-total');
  totalRow.append(
    el('span', '', '今日合计'),
    el('span', '', `${compactNum(totalTokens)} Token`),
    el('span', 'num', compactNum(totalInput)),
    el('span', 'num', compactNum(totalOutput)),
    el('span', 'num', compactNum(totalCache)),
    el('span', 'num', fmtUsd(totalCost)),
  );
  container.append(totalRow);
}

function renderJsonPanel(providers) {
  const target = $('#term-json-output');
  if (!target) return;

  const payload = {};
  for (const p of providers) {
    payload[p.name] = {
      ...(p.meta ? { meta: p.meta.split(' · ')[0] } : {}),
      lines: p.lines.map((line) => ({
        label: line.label,
        ...(line.used !== undefined ? { used: line.used, limit: line.limit, unit: line.unit } : {}),
        percent: line.percent,
        ...(line.remaining !== undefined ? { remaining: line.remaining } : {}),
      })),
    };
  }
  payload.tokens_today = {
    source: 'tokscale-local-offline',
    total_tokens: Math.round(48_600_000 * (0.7 + termState.multiplier * 0.3)),
    estimated_cost_usd: Number((19.42 * (0.7 + termState.multiplier * 0.3)).toFixed(2)),
  };

  const jsonText = JSON.stringify(payload, null, 2);
  target.dataset.rawJson = jsonText;
  target.replaceChildren();

  // Safe syntax highlighting using DOM text nodes (zero innerHTML)
  const tokenRegex = /("(?:\\u[\da-fA-F]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?)/g;
  let lastIndex = 0;
  for (const match of jsonText.matchAll(tokenRegex)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      target.append(document.createTextNode(jsonText.slice(lastIndex, idx)));
    }
    const token = match[0];
    let cls = 'tok-num';
    if (token.startsWith('"')) {
      cls = token.endsWith(':') ? 'tok-key' : 'tok-str';
    } else if (token === 'true' || token === 'false' || token === 'null') {
      cls = 'tok-bool';
    }
    target.append(el('span', cls, token));
    lastIndex = idx + token.length;
  }
  if (lastIndex < jsonText.length) {
    target.append(document.createTextNode(jsonText.slice(lastIndex)));
  }
}

function updateStressUI(providers) {
  const consoleEl = $('.terminal-console');
  const slider = $('#stress-slider');
  const readout = $('#stress-multiplier');
  const badge = $('#stress-status-text');
  const label = $('#stress-status-label');
  const glyph = badge?.querySelector('.status-glyph');

  const allPercents = providers.flatMap((p) => p.lines.map((l) => l.percent));
  const dangerCount = allPercents.filter((p) => p >= 85).length;
  const warnCount = allPercents.filter((p) => p >= 60 && p < 85).length;

  let level = 'good';
  let statusText = '全线健康 (<60%)';
  let glyphChar = '●';
  let accentHex = '#8ed6ae';

  if (dangerCount >= 3) {
    level = 'danger';
    statusText = `${dangerCount} 项告急 (≥85%)`;
    glyphChar = '◆';
    accentHex = '#ff7356';
  } else if (dangerCount >= 1 || warnCount >= 1) {
    level = 'warning';
    statusText = dangerCount > 0 ? `${dangerCount} 告急 / ${warnCount} 预警` : `${warnCount} 项预警 (≥60%)`;
    glyphChar = '▲';
    accentHex = '#ffc247';
  }

  if (readout) readout.textContent = `${termState.multiplier.toFixed(2)}×`;
  if (badge) badge.dataset.level = level;
  if (label) label.textContent = statusText;
  if (glyph) glyph.textContent = glyphChar;
  if (consoleEl) consoleEl.style.setProperty('--slider-accent', accentHex);

  if (slider) {
    const pct = ((Number(slider.value) - Number(slider.min)) / (Number(slider.max) - Number(slider.min))) * 100;
    slider.style.setProperty('--progress', `${pct.toFixed(1)}%`);
  }
}

function renderTerminalQuotas() {
  const providers = computeScaledProviders();
  updateStressUI(providers);
  renderQuotaList($('#overview-quotas'), providers, { showDeltas: false });
  renderQuotaList($('#watch-quotas'), providers, { showDeltas: true });
  renderOverviewTokens();
  renderJsonPanel(providers);
}

// Authentic Emoji Horse-Race Refresh Animation (ported from src/progress.mjs)
const RACERS = [
  { id: 'claude', label: 'Claude', emoji: '🐱', stepMs: 210, finishMs: 740 },
  { id: 'codex', label: 'Codex', emoji: '🦊', stepMs: 195, finishMs: 920 },
  { id: 'kimi', label: 'Kimi', emoji: '🐰', stepMs: 170, finishMs: 650 },
  { id: 'glm', label: 'GLM', emoji: '🐼', stepMs: 240, finishMs: 1180 },
  { id: 'grok', label: 'Grok', emoji: '⚡', stepMs: 185, finishMs: 1050 },
  { id: 'tokens', label: 'Tokens', emoji: '🤖', stepMs: 255, finishMs: 1380 },
];

function triggerEmojiRace() {
  if (termState.racing) return;
  termState.racing = true;

  const btn = $('#watch-refresh-btn');
  const stage = $('#race-stage');
  const output = $('#race-output');
  const elapsedEl = $('#race-elapsed');
  if (btn) btn.disabled = true;
  if (stage) stage.hidden = false;

  const trackWidth = window.innerWidth <= 640 ? 12 : 22;
  const startedAt = performance.now();

  const finishRace = (elapsedSec) => {
    termState.racing = false;
    termState.watchCountdown = 60;
    termState.watchCycle += 1;
    termState.deltas = {
      'claude:0': (1.4 + (termState.watchCycle % 3) * 0.6).toFixed(1),
      'codex:0': (1.8 + (termState.watchCycle % 2) * 0.5).toFixed(1),
      'glm:0': (1.2 + (termState.watchCycle % 4) * 0.3).toFixed(1),
      'grok:0': (0.9 + (termState.watchCycle % 3) * 0.4).toFixed(1),
    };
    if (btn) btn.disabled = false;
    const syncLabel = $('#watch-last-sync');
    if (syncLabel) {
      syncLabel.textContent = `✓ 数据加载完成 · ${elapsedSec}s · 已捕获增量 Delta（+$${(0.32 + (termState.watchCycle % 4) * 0.14).toFixed(2)}）`;
    }
    renderTerminalQuotas();
    setTimeout(() => {
      if (!termState.racing && stage) stage.hidden = true;
    }, 900);
  };

  if (termState.motionPaused || prefersReducedMotion()) {
    const lines = RACERS.map((r) => `${r.label.padEnd(7)} ${'━'.repeat(trackWidth)} 🏁 ${r.emoji}  ✓ 完成`);
    lines.push(`${RACERS.length}/${RACERS.length} 已结束 · 1.2s`);
    if (output) output.textContent = lines.join('\n');
    if (elapsedEl) elapsedEl.textContent = '1.2s';
    setTimeout(() => finishRace('1.2'), 320);
    return;
  }

  const timer = setInterval(() => {
    const elapsed = performance.now() - startedAt;
    const elapsedSec = (elapsed / 1000).toFixed(1);
    let done = 0;

    const lines = RACERS.map((r) => {
      const finished = elapsed >= r.finishMs;
      if (finished) done += 1;
      const track = finished
        ? `${'━'.repeat(trackWidth)} 🏁 ${r.emoji}`
        : (() => {
            const pos = Math.min(trackWidth - 1, Math.floor(elapsed / r.stepMs));
            return `${'━'.repeat(pos)}${r.emoji}${'━'.repeat(trackWidth - pos - 1)} 🏁`;
          })();
      const status = finished ? '✓ 完成' : '奔跑中';
      return `${r.label.padEnd(7)} ${track}  ${status}`;
    });

    lines.push(`${done}/${RACERS.length} 已结束 · ${elapsedSec}s`);
    if (output) output.textContent = lines.join('\n');
    if (elapsedEl) elapsedEl.textContent = `${elapsedSec}s`;

    if (done === RACERS.length) {
      clearInterval(timer);
      finishRace(elapsedSec);
    }
  }, 110);
}

// ============================================================================
// 7. TERMINAL ASCII HISTORY VIEW (ported from src/history-view.mjs)
// ============================================================================
const HEAT_COLORS = [
  '#2388ff', '#28a9e0', '#31c7c0', '#4ad9a6', '#72e68c',
  '#9ef25d', '#c7ff3d', '#e5e843', '#ffc247', '#ff9e4a', '#ff7f4f', '#ff5b56',
];
const BAR_CHARS = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

function heatHex(ratio) {
  const idx = clamp(Math.floor(ratio * HEAT_COLORS.length), 0, HEAT_COLORS.length - 1);
  return HEAT_COLORS[idx];
}

function generateTerminalHistoryData() {
  const today = new Date();
  const days = [];
  const clients = ['Claude Code', 'Codex', 'Cursor', 'Kimi'];

  for (let offset = 181; offset >= 0; offset -= 1) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
    const weekday = d.getDay();
    const isWeekend = weekday === 0 || weekday === 6;
    const wave = Math.sin((181 - offset) * 0.37) * 0.42 + Math.cos((181 - offset) * 0.14) * 0.32 + 0.56;
    const sprint = offset % 23 < 4 ? 1.75 : offset % 13 === 2 ? 1.35 : 0.78;
    const quiet = isWeekend ? 0.16 : (offset % 17 === 0 ? 0.25 : 1);
    const tokens = Math.max(950_000, Math.round(28_000_000 * Math.max(0.12, wave) * sprint * quiet));
    const cost = Number(((tokens / 1e6) * 0.39).toFixed(2));
    const topClient = clients[(offset * 3 + weekday) % clients.length];
    days.push({
      date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      short: `${d.getMonth() + 1}/${d.getDate()}`,
      tokens,
      cost,
      topClient,
      sessions: Math.max(1, Math.round(tokens / 4_800_000)),
    });
  }
  return days;
}

const TERM_HISTORY_DAYS = generateTerminalHistoryData();

function renderTerminalHistory() {
  const kpiWrap = $('#term-history-kpis');
  const stage = $('#term-ascii-stage');
  const readout = $('#term-history-readout');
  if (!kpiWrap || !stage || !readout) return;

  const slice = termState.historyRange === '7d'
    ? TERM_HISTORY_DAYS.slice(-7)
    : termState.historyRange === 'month'
      ? TERM_HISTORY_DAYS.slice(-18)
      : TERM_HISTORY_DAYS;

  const totalTokens = slice.reduce((sum, item) => sum + item.tokens, 0);
  const totalCost = slice.reduce((sum, item) => sum + item.cost, 0);
  const peak = slice.reduce((best, item) => (item.tokens > best.tokens ? item : best), slice[0]);

  kpiWrap.replaceChildren();
  [
    ['周期总 Token', compactNum(totalTokens)],
    ['估算总费用', fmtUsd(totalCost)],
    ['峰值单日', `${peak.short} · ${compactNum(peak.tokens)}`],
  ].forEach(([label, value]) => {
    const box = el('div', 'term-hkpi');
    box.append(el('span', '', label), el('strong', '', value));
    kpiWrap.append(box);
  });

  if (termState.historyCursor === null || termState.historyCursor >= slice.length) {
    termState.historyCursor = slice.length - 1;
  }

  const updateReadout = (idx) => {
    termState.historyCursor = idx;
    const item = slice[idx];
    readout.replaceChildren(
      el('strong', '', `${item.date}  `),
      document.createTextNode(`${compactNum(item.tokens)} Token · 估算 ${fmtUsd(item.cost)} · ${item.sessions} 个会话 · 主力客户端 ${item.topClient}`),
    );
  };

  stage.replaceChildren();

  if (termState.historyRange === 'year') {
    const wrap = el('div', 'year-heatmap-wrap');
    const grid = el('div', 'year-heatmap-grid');
    const max = Math.max(...slice.map((d) => d.tokens), 1);

    slice.forEach((item, idx) => {
      const cell = el('button', `heat-cell${idx === termState.historyCursor ? ' active' : ''}`);
      cell.type = 'button';
      cell.style.background = heatHex(Math.sqrt(item.tokens / max));
      cell.setAttribute('aria-label', `${item.date}，${compactNum(item.tokens)} Token，估算 ${fmtUsd(item.cost)}`);
      cell.addEventListener('click', () => {
        $$('.heat-cell', grid).forEach((b, i) => { b.classList.toggle('active', i === idx); });
        updateReadout(idx);
      });
      cell.addEventListener('pointerenter', () => {
        $$('.heat-cell', grid).forEach((b, i) => { b.classList.toggle('active', i === idx); });
        updateReadout(idx);
      });
      grid.append(cell);
    });

    const legend = el('div', 'year-heatmap-legend');
    legend.append(el('span', '', '近 26 周日活跃密度（开方缩放防峰值压平）'));
    const scale = el('span', 'heat-scale');
    scale.append(document.createTextNode('低 '));
    [0.05, 0.3, 0.55, 0.8, 0.98].forEach((r) => {
      const sw = el('span', 'heat-swatch');
      sw.style.background = heatHex(r);
      scale.append(sw);
    });
    scale.append(document.createTextNode(' 高'));
    legend.append(scale);
    wrap.append(grid, legend);
    stage.append(wrap);
    updateReadout(termState.historyCursor);
    return;
  }

  // 5-row Unicode block vertical bar chart (7D / Month)
  const max = Math.max(...slice.map((d) => d.tokens), 1);
  const rows = 5;
  const levels = rows * 8;
  const barsGrid = el('div', 'ascii-bars-grid');

  const axis = el('div', 'ascii-axis');
  axis.append(el('span', '', compactNum(max)), el('span', '', compactNum(max / 2)), el('span', '', '0'));
  barsGrid.append(axis);

  const cols = el('div', 'ascii-cols');
  cols.style.gridTemplateColumns = `repeat(${slice.length}, minmax(26px, 1fr))`;

  slice.forEach((item, idx) => {
    const btn = el('button', `ascii-col-btn${idx === termState.historyCursor ? ' active' : ''}`);
    btn.type = 'button';
    btn.setAttribute('aria-label', `${item.date}，${compactNum(item.tokens)} Token，${fmtUsd(item.cost)}`);

    const stack = el('span', 'ascii-stack');
    const ratio = item.tokens / max;
    const filled = Math.max(1, Math.round(ratio * levels));
    const color = heatHex(ratio);

    for (let r = 0; r < rows; r += 1) {
      const base = (rows - 1 - r) * 8;
      const char = BAR_CHARS[clamp(filled - base, 0, 8)];
      const rowSpan = el('span', '', char === ' ' ? ' ' : `${char}${char}`);
      rowSpan.style.color = color;
      stack.append(rowSpan);
    }

    const showLabel = slice.length <= 7 || idx % 3 === 0 || idx === slice.length - 1;
    const label = el('span', 'ascii-col-label', showLabel ? item.short : '·');
    btn.append(stack, label);

    const select = () => {
      $$('.ascii-col-btn', cols).forEach((b, i) => { b.classList.toggle('active', i === idx); });
      updateReadout(idx);
    };
    btn.addEventListener('click', select);
    btn.addEventListener('pointerenter', select);
    btn.addEventListener('focus', select);
    cols.append(btn);
  });

  barsGrid.append(cols);
  stage.append(barsGrid);
  updateReadout(termState.historyCursor);
}

// ============================================================================
// 8. TOKSCALE INTERACTIVE WORKBENCH (100% SANITIZED MOCK SESSIONS)
// ============================================================================
function buildMockSessions() {
  const now = Date.now();
  const dayMs = 86_400_000;

  const blueprints = [
    { id: 'ses_9a41c', title: '重构流式状态机与取消信号传播', client: 'Claude Code', project: 'web-studio', model: 'claude-opus-4-6', daysAgo: 0, hour: 15, min: 20, input: 184000, output: 72000, cacheRead: 9850000, cacheWrite: 640000, reasoning: 58000, cost: 4.86, messages: 42, duration: 58 },
    { id: 'ses_8f20b', title: '新增多账号配置校验与权限测试', client: 'Codex', project: 'cli-kit', model: 'gpt-5.3-codex', daysAgo: 0, hour: 11, min: 10, input: 142000, output: 54000, cacheRead: 6420000, cacheWrite: 380000, reasoning: 44000, cost: 2.74, messages: 29, duration: 36 },
    { id: 'ses_7d12e', title: '修复边缘网关限流桶并发竞争', client: 'Cursor', project: 'api-gateway', model: 'claude-sonnet-4-6', daysAgo: 0, hour: 17, min: 45, input: 118000, output: 46000, cacheRead: 4920000, cacheWrite: 290000, reasoning: 21000, cost: 1.98, messages: 24, duration: 28 },
    { id: 'ses_6c84a', title: '优化静态文档构建索引与暗色对比', client: 'Kimi', project: 'docs-site', model: 'kimi-k2.5', daysAgo: 0, hour: 21, min: 15, input: 96000, output: 39000, cacheRead: 2680000, cacheWrite: 165000, reasoning: 18000, cost: 0.94, messages: 19, duration: 22 },
    { id: 'ses_5b30f', title: '实现键盘无障碍导航与焦点回归', client: 'Claude Code', project: 'web-studio', model: 'claude-opus-4-6', daysAgo: 1, hour: 14, min: 35, input: 212000, output: 88000, cacheRead: 11400000, cacheWrite: 720000, reasoning: 76000, cost: 5.62, messages: 51, duration: 74 },
    { id: 'ses_4a19d', title: '拆分 OpenAPI schema 校验中间件', client: 'Codex', project: 'api-gateway', model: 'gpt-5.3-codex', daysAgo: 1, hour: 10, min: 40, input: 165000, output: 61000, cacheRead: 7180000, cacheWrite: 410000, reasoning: 52000, cost: 3.08, messages: 33, duration: 45 },
    { id: 'ses_3e91c', title: '补充 CLI 参数解析边界用例', client: 'Cursor', project: 'cli-kit', model: 'claude-sonnet-4-6', daysAgo: 1, hour: 19, min: 5, input: 94000, output: 38000, cacheRead: 3840000, cacheWrite: 215000, reasoning: 16000, cost: 1.54, messages: 21, duration: 26 },
    { id: 'ses_2c75a', title: '排查 SVG 趋势图缩放与视口裁切', client: 'Claude Code', project: 'web-studio', model: 'claude-sonnet-4-6', daysAgo: 2, hour: 16, min: 12, input: 156000, output: 64000, cacheRead: 6950000, cacheWrite: 440000, reasoning: 31000, cost: 2.88, messages: 35, duration: 49 },
    { id: 'ses_1b64e', title: '重写上游健康探测退避重试策略', client: 'Codex', project: 'api-gateway', model: 'gpt-5.3-codex', daysAgo: 2, hour: 13, min: 50, input: 190000, output: 74000, cacheRead: 8240000, cacheWrite: 495000, reasoning: 64000, cost: 3.64, messages: 38, duration: 54 },
    { id: 'ses_0a53b', title: '编写迁移指南与快速启动示例', client: 'Kimi', project: 'docs-site', model: 'kimi-k2.5', daysAgo: 3, hour: 15, min: 5, input: 112000, output: 49000, cacheRead: 3150000, cacheWrite: 210000, reasoning: 22000, cost: 1.18, messages: 26, duration: 31 },
    { id: 'ses_9e42d', title: '压测 JSONL 解析内存峰值优化', client: 'Claude Code', project: 'cli-kit', model: 'claude-opus-4-6', daysAgo: 3, hour: 11, min: 25, input: 228000, output: 91000, cacheRead: 12600000, cacheWrite: 810000, reasoning: 84000, cost: 6.14, messages: 57, duration: 82 },
    { id: 'ses_8d31f', title: '设计高对比度数据表与固定表头', client: 'Cursor', project: 'web-studio', model: 'claude-sonnet-4-6', daysAgo: 4, hour: 18, min: 30, input: 128000, output: 52000, cacheRead: 5420000, cacheWrite: 325000, reasoning: 24000, cost: 2.24, messages: 28, duration: 39 },
    { id: 'ses_7c20a', title: '引入签名校验与回环端口绑定', client: 'Codex', project: 'api-gateway', model: 'gpt-5.3-codex', daysAgo: 5, hour: 14, min: 15, input: 174000, output: 68000, cacheRead: 7620000, cacheWrite: 460000, reasoning: 59000, cost: 3.38, messages: 36, duration: 51 },
    { id: 'ses_6b18c', title: '整理版本发布流水线 OIDC 校验', client: 'Kimi', project: 'docs-site', model: 'kimi-k2.5', daysAgo: 5, hour: 22, min: 10, input: 84000, output: 33000, cacheRead: 2240000, cacheWrite: 145000, reasoning: 15000, cost: 0.82, messages: 16, duration: 19 },
    { id: 'ses_5a07e', title: '搭建双主题设计令牌自动对照', client: 'Claude Code', project: 'web-studio', model: 'claude-opus-4-6', daysAgo: 6, hour: 16, min: 45, input: 196000, output: 79000, cacheRead: 10300000, cacheWrite: 680000, reasoning: 68000, cost: 5.18, messages: 46, duration: 67 },
    { id: 'ses_4f96b', title: '修复终端宽字符对齐与截断抖动', client: 'Codex', project: 'cli-kit', model: 'gpt-5.3-codex', daysAgo: 9, hour: 10, min: 30, input: 148000, output: 58000, cacheRead: 6780000, cacheWrite: 390000, reasoning: 46000, cost: 2.92, messages: 31, duration: 42 },
    { id: 'ses_3e85d', title: '实现服务端连接池超时熔断器', client: 'Claude Code', project: 'api-gateway', model: 'claude-opus-4-6', daysAgo: 12, hour: 15, min: 20, input: 244000, output: 96000, cacheRead: 13200000, cacheWrite: 860000, reasoning: 92000, cost: 6.58, messages: 61, duration: 88 },
    { id: 'ses_2d74c', title: '重构交互式筛选器状态同步层', client: 'Cursor', project: 'web-studio', model: 'claude-sonnet-4-6', daysAgo: 15, hour: 13, min: 10, input: 136000, output: 55000, cacheRead: 5890000, cacheWrite: 345000, reasoning: 27000, cost: 2.41, messages: 30, duration: 41 },
    { id: 'ses_1c63a', title: '新增离线快照增量缓存与失效标记', client: 'Codex', project: 'cli-kit', model: 'gpt-5.3-codex', daysAgo: 19, hour: 17, min: 0, input: 162000, output: 64000, cacheRead: 7240000, cacheWrite: 430000, reasoning: 51000, cost: 3.16, messages: 34, duration: 47 },
    { id: 'ses_0b52f', title: '补充多语言文档搜索与目录锚点', client: 'Kimi', project: 'docs-site', model: 'kimi-k2.5', daysAgo: 23, hour: 20, min: 40, input: 106000, output: 44000, cacheRead: 2980000, cacheWrite: 192000, reasoning: 20000, cost: 1.09, messages: 23, duration: 29 },
    { id: 'ses_9a40e', title: '审计 HTTP 头安全策略与 CSP 收敛', client: 'Claude Code', project: 'api-gateway', model: 'claude-sonnet-4-6', daysAgo: 26, hour: 11, min: 50, input: 172000, output: 69000, cacheRead: 7940000, cacheWrite: 480000, reasoning: 38000, cost: 3.28, messages: 39, duration: 53 },
  ];

  return blueprints.map((item) => {
    const date = new Date(now - item.daysAgo * dayMs);
    date.setHours(item.hour, item.min, 0, 0);
    const tokens = item.input + item.output + item.cacheRead + item.cacheWrite + item.reasoning;
    const dateKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    return {
      ...item,
      tokens,
      timestamp: date.getTime(),
      createdAt: date.getTime() - item.duration * 60_000,
      dateKey,
      displayTime: `${date.getMonth() + 1}/${date.getDate()} ${String(item.hour).padStart(2, '0')}:${String(item.min).padStart(2, '0')}`,
    };
  });
}

const WB_SESSIONS = buildMockSessions();

const wbState = {
  range: '7d',
  client: 'all',
  project: 'all',
  model: 'all',
  metric: 'tokens',
  query: '',
  showTrendTable: false,
  trendCursor: null,
  activeSessionId: null,
};

function getRangeDays(range) {
  return range === 'today' ? 1 : range === '7d' ? 7 : 30;
}

function filterWorkbenchSessions() {
  const maxDays = getRangeDays(wbState.range);
  const q = wbState.query.trim().toLowerCase();
  return WB_SESSIONS.filter((s) => {
    if (s.daysAgo >= maxDays) return false;
    if (wbState.client !== 'all' && s.client !== wbState.client) return false;
    if (wbState.project !== 'all' && s.project !== wbState.project) return false;
    if (wbState.model !== 'all' && s.model !== wbState.model) return false;
    if (q) {
      const hay = `${s.title} ${s.id} ${s.project} ${s.model} ${s.client}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

// Smooth KPI number transition (skips animation under reduced motion)
const kpiAnimState = new WeakMap();

function animateKpi(element, targetValue, formatter) {
  if (!element) return;
  const prev = kpiAnimState.get(element);
  if (prev?.raf) cancelAnimationFrame(prev.raf);

  if (prefersReducedMotion() || prev === undefined) {
    element.textContent = formatter(targetValue);
    kpiAnimState.set(element, { value: targetValue, raf: null });
    return;
  }

  const from = prev.value;
  const start = performance.now();
  const duration = 260;

  const tick = (now) => {
    const t = clamp((now - start) / duration, 0, 1);
    const eased = 1 - (1 - t) ** 3;
    const current = from + (targetValue - from) * eased;
    element.textContent = formatter(current);
    if (t < 1) {
      const raf = requestAnimationFrame(tick);
      kpiAnimState.set(element, { value: current, raf });
    } else {
      element.textContent = formatter(targetValue);
      kpiAnimState.set(element, { value: targetValue, raf: null });
    }
  };
  const raf = requestAnimationFrame(tick);
  kpiAnimState.set(element, { value: from, raf });
}

function renderWorkbenchWeek() {
  const track = $('#wb-week-track');
  const val = $('#wb-week-val');
  if (!track || !val) return;
  const progress = computeWeekProgress('live');
  track.replaceChildren();
  for (let i = 0; i < 5; i += 1) {
    const cls = i < progress.dayIndex ? 'wb-week-day past' : i === progress.dayIndex ? 'wb-week-day current' : 'wb-week-day';
    track.append(el('span', cls));
  }
  val.textContent = `${progress.percent}%`;
}

function buildTrendBuckets(sessions, range) {
  const days = getRangeDays(range);
  const now = new Date();
  const map = new Map();

  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    map.set(key, { date: key, short: `${d.getMonth() + 1}/${d.getDate()}`, tokens: 0, cost: 0, sessions: 0, messages: 0 });
  }

  for (const s of sessions) {
    const bucket = map.get(s.dateKey);
    if (!bucket) continue;
    bucket.tokens += s.tokens;
    bucket.cost += s.cost;
    bucket.sessions += 1;
    bucket.messages += s.messages;
  }
  return [...map.values()];
}

function renderWorkbenchTrend(sessions) {
  const svg = $('#wb-trend-svg');
  const wrap = $('#wb-trend-wrap');
  const tooltip = $('#wb-trend-tooltip');
  const keyboardBtn = $('#wb-trend-keyboard');
  const tableWrap = $('#wb-trend-table');
  if (!svg || !wrap || !tooltip || !keyboardBtn) return;

  const data = buildTrendBuckets(sessions, wbState.range);
  const metric = wbState.metric;
  const values = data.map((d) => d[metric]);
  const total = values.reduce((a, b) => a + b, 0);

  $('#wb-trend-total').textContent = metric === 'cost' ? fmtUsd(total) : compactNum(total);
  $('#wb-trend-caption').textContent = `${metric === 'cost' ? '估算费用' : 'Token 总量'} · ${data.length} 个自然日桶`;

  svg.replaceChildren();
  const W = 820;
  const H = 250;
  const m = { top: 20, right: 20, bottom: 32, left: 56 };
  const pw = W - m.left - m.right;
  const ph = H - m.top - m.bottom;
  const max = Math.max(...values, 1) * 1.12;
  const xOf = (idx) => m.left + (data.length === 1 ? pw / 2 : (idx / (data.length - 1)) * pw);
  const yOf = (val) => m.top + ph - (val / max) * ph;

  // Solid recessive hairline gridlines + Y ticks
  for (let i = 0; i <= 4; i += 1) {
    const val = (max / 4) * i;
    const gy = yOf(val);
    svg.append(svgEl('line', { x1: m.left, x2: W - m.right, y1: gy, y2: gy, class: 'chart-grid' }));
    svg.append(svgEl('text', { x: m.left - 10, y: gy + 4, 'text-anchor': 'end', class: 'chart-axis-text' }, metric === 'cost' ? fmtUsd(val) : compactNum(val)));
  }

  // X ticks
  const step = data.length <= 7 ? 1 : Math.ceil(data.length / 6);
  data.forEach((item, idx) => {
    if (idx % step !== 0 && idx !== data.length - 1) return;
    const anchor = idx === 0 ? 'start' : idx === data.length - 1 ? 'end' : 'middle';
    svg.append(svgEl('text', { x: xOf(idx), y: H - 8, 'text-anchor': anchor, class: 'chart-axis-text' }, item.short));
  });

  const points = data.map((item, idx) => [xOf(idx), yOf(item[metric])]);
  if (points.length === 1) {
    const [px, py] = points[0];
    svg.append(svgEl('line', { x1: m.left, x2: W - m.right, y1: py, y2: py, class: 'chart-line' }));
    svg.append(svgEl('circle', { cx: px, cy: py, r: 5, class: 'chart-end' }));
  } else {
    const pathD = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    const areaD = `${pathD} L${points.at(-1)[0].toFixed(1)},${m.top + ph} L${points[0][0].toFixed(1)},${m.top + ph} Z`;
    svg.append(svgEl('path', { d: areaD, class: 'chart-area' }));
    svg.append(svgEl('path', { d: pathD, class: 'chart-line' }));
    const endPt = points.at(-1);
    svg.append(svgEl('circle', { cx: endPt[0], cy: endPt[1], r: 4.5, class: 'chart-end' }));
  }

  const cross = svgEl('g', { visibility: 'hidden' });
  const crossLine = svgEl('line', { y1: m.top, y2: m.top + ph, class: 'chart-crosshair' });
  const crossDot = svgEl('circle', { r: 5, class: 'chart-cursor-dot' });
  cross.append(crossLine, crossDot);
  svg.append(cross);

  const hit = svgEl('rect', { x: m.left - 10, y: m.top, width: pw + 20, height: ph, class: 'chart-hit' });
  svg.append(hit);

  const showCursor = (idx) => {
    wbState.trendCursor = idx;
    const item = data[idx];
    const [px, py] = points[idx];
    cross.setAttribute('visibility', 'visible');
    crossLine.setAttribute('x1', px);
    crossLine.setAttribute('x2', px);
    crossDot.setAttribute('cx', px);
    crossDot.setAttribute('cy', py);

    tooltip.replaceChildren(
      el('span', 'tip-label', item.date),
      el('strong', '', metric === 'cost' ? fmtUsd(item.cost) : compactNum(item.tokens)),
    );
    const row1 = el('div', 'tip-row');
    row1.append(el('span', '', metric === 'cost' ? 'Token' : '估算费用'), el('b', '', metric === 'cost' ? compactNum(item.tokens) : fmtUsd(item.cost)));
    const row2 = el('div', 'tip-row');
    row2.append(el('span', '', '会话数'), el('b', '', String(item.sessions)));
    tooltip.append(row1, row2);
    tooltip.hidden = false;

    const svgRect = svg.getBoundingClientRect();
    const relX = (px / W) * svgRect.width + 14;
    const relY = (py / H) * svgRect.height + 6;
    const tipWidth = 184;
    const left = relX > wrap.clientWidth * 0.66 ? Math.max(8, relX - tipWidth - 14) : Math.min(wrap.clientWidth - tipWidth - 8, relX + 12);
    const top = Math.max(8, relY - 38);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  };

  const hideCursor = () => {
    if (document.activeElement === keyboardBtn && wbState.trendCursor !== null) return;
    cross.setAttribute('visibility', 'hidden');
    tooltip.hidden = true;
    wbState.trendCursor = null;
  };

  const idxFromPointer = (event) => {
    if (data.length <= 1) return 0;
    const rect = svg.getBoundingClientRect();
    const localX = ((event.clientX - rect.left) / rect.width) * W;
    return clamp(Math.round(((localX - m.left) / pw) * (data.length - 1)), 0, data.length - 1);
  };

  hit.addEventListener('pointermove', (e) => showCursor(idxFromPointer(e)));
  hit.addEventListener('pointerleave', hideCursor);
  hit.addEventListener('click', (e) => {
    showCursor(idxFromPointer(e));
    keyboardBtn.focus();
  });

  keyboardBtn.onkeydown = (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape', 'Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Escape') {
      wbState.trendCursor = null;
      cross.setAttribute('visibility', 'hidden');
      tooltip.hidden = true;
      return;
    }
    let next = wbState.trendCursor ?? data.length - 1;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = data.length - 1;
    else if (event.key === 'ArrowLeft') next = clamp(next - 1, 0, data.length - 1);
    else if (event.key === 'ArrowRight') next = clamp(next + 1, 0, data.length - 1);
    showCursor(next);
  };

  // Accessible semantic table twin
  if (tableWrap) {
    tableWrap.hidden = !wbState.showTrendTable;
    if (wbState.showTrendTable) {
      const table = el('table', 'data-table');
      table.append(el('caption', 'visually-hidden', '按日归集的 Token 与费用数据表'));
      const thead = el('thead');
      const hRow = el('tr');
      ['日期', 'Token', '估算费用', '消息', '会话'].forEach((t) => {
        const th = el('th', '', t);
        th.scope = 'col';
        hRow.append(th);
      });
      thead.append(hRow);
      const tbody = el('tbody');
      [...data].reverse().forEach((item) => {
        const tr = el('tr');
        [item.date, item.tokens.toLocaleString('zh-CN'), fmtUsd(item.cost), String(item.messages), String(item.sessions)].forEach((v) => {
          tr.append(el('td', '', v));
        });
        tbody.append(tr);
      });
      table.append(thead, tbody);
      tableWrap.replaceChildren(table);
    }
  }
}

function renderWorkbenchHours(sessions) {
  const plot = $('#wb-hourly-plot');
  const labels = $('#wb-hour-labels');
  const readout = $('#wb-hour-readout');
  const tableWrap = $('#wb-hourly-table');
  if (!plot || !labels || !readout) return;

  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: 0, cost: 0, sessions: 0 }));
  for (const s of sessions) {
    const h = new Date(s.timestamp).getHours();
    hours[h].tokens += s.tokens;
    hours[h].cost += s.cost;
    hours[h].sessions += 1;
  }

  const metric = wbState.metric;
  const max = Math.max(...hours.map((h) => h[metric]), 1);
  plot.replaceChildren();
  labels.replaceChildren();

  const peakHour = hours.reduce((best, h) => (h[metric] > best[metric] ? h : best), hours[0]);

  const showHour = (item) => {
    $$('.hour-bar', plot).forEach((b, idx) => { b.classList.toggle('active', idx === item.hour); });
    readout.replaceChildren(
      el('strong', '', `${String(item.hour).padStart(2, '0')}:00 — ${compactNum(item.tokens)} TOKEN`),
      document.createElement('br'),
      document.createTextNode(`估算 ${fmtUsd(item.cost)} · ${item.sessions} 个会话 · 按会话最近活跃时段归集`),
    );
  };

  hours.forEach((item) => {
    const btn = el('button', 'hour-bar');
    btn.type = 'button';
    const pct = item[metric] > 0 ? Math.max(8, (item[metric] / max) * 100) : 0;
    btn.style.setProperty('--height', `${pct}%`);
    btn.setAttribute('aria-label', `${String(item.hour).padStart(2, '0')}时，${compactNum(item.tokens)} Token，${fmtUsd(item.cost)}，${item.sessions} 个会话`);
    const fill = el('span');
    if (pct === 0) fill.style.display = 'none';
    btn.append(fill);
    btn.addEventListener('pointerenter', () => showHour(item));
    btn.addEventListener('focus', () => showHour(item));
    btn.addEventListener('click', () => showHour(item));
    plot.append(btn);
    labels.append(el('span', '', item.hour % 4 === 0 ? String(item.hour).padStart(2, '0') : ''));
  });

  if (peakHour[metric] > 0) {
    showHour(peakHour);
  } else {
    readout.textContent = '当前筛选范围内暂无小时活跃数据。';
  }

  if (tableWrap) {
    const table = el('table', 'data-table');
    table.append(el('caption', 'visually-hidden', '24 小时时段 Token 与费用表'));
    const thead = el('thead');
    const hr = el('tr');
    ['时段', 'Token', '费用', '会话'].forEach((t) => {
      const th = el('th', '', t);
      th.scope = 'col';
      hr.append(th);
    });
    thead.append(hr);
    const tbody = el('tbody');
    hours.filter((h) => h.sessions > 0).forEach((h) => {
      const tr = el('tr');
      [`${String(h.hour).padStart(2, '0')}:00`, compactNum(h.tokens), fmtUsd(h.cost), String(h.sessions)].forEach((v) => { tr.append(el('td', '', v)); });
      tbody.append(tr);
    });
    table.append(thead, tbody);
    tableWrap.replaceChildren(table);
  }
}

function renderWorkbenchProjects(sessions) {
  const list = $('#wb-project-list');
  if (!list) return;
  list.replaceChildren();

  const map = new Map();
  for (const s of sessions) {
    const entry = map.get(s.project) || { id: s.project, tokens: 0, cost: 0, sessions: 0 };
    entry.tokens += s.tokens;
    entry.cost += s.cost;
    entry.sessions += 1;
    map.set(s.project, entry);
  }
  const rows = [...map.values()].sort((a, b) => b.cost - a.cost);
  if (!rows.length) {
    list.append(el('div', 'empty-cell', '当前筛选没有项目记录'));
    return;
  }

  const maxCost = Math.max(...rows.map((r) => r.cost), 1);
  rows.forEach((item) => {
    const active = wbState.project === item.id;
    const btn = el('button', 'project-row');
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(active));

    const nameCol = el('span', 'project-name');
    const nameLine = el('span', 'project-name-line');
    if (active) nameLine.append(el('span', 'active-check', '✓'));
    nameLine.append(document.createTextNode(item.id));
    nameCol.append(nameLine, el('small', '', `${item.sessions} SESSIONS · ${compactNum(item.tokens)}`));

    const bar = el('span', 'project-bar');
    const fill = el('span');
    fill.style.setProperty('--bar', `${(item.cost / maxCost) * 100}%`);
    bar.append(fill);

    btn.append(nameCol, bar, el('span', 'project-value', fmtUsd(item.cost)));
    btn.addEventListener('click', () => {
      wbState.project = wbState.project === item.id ? 'all' : item.id;
      renderWorkbench();
    });
    list.append(btn);
  });
}

function renderWorkbenchModels(sessions) {
  const tbody = $('#wb-model-rows');
  if (!tbody) return;
  tbody.replaceChildren();

  const map = new Map();
  for (const s of sessions) {
    const entry = map.get(s.model) || { id: s.model, tokens: 0, output: 0, cost: 0, sessions: 0, clients: new Set() };
    entry.tokens += s.tokens;
    entry.output += s.output;
    entry.cost += s.cost;
    entry.sessions += 1;
    entry.clients.add(s.client);
    map.set(s.model, entry);
  }
  const rows = [...map.values()].sort((a, b) => b.tokens - a.tokens);
  if (!rows.length) {
    const tr = el('tr');
    const td = el('td', 'empty-cell', '当前筛选没有模型记录');
    td.colSpan = 5;
    tr.append(td);
    tbody.append(tr);
    return;
  }

  const maxTokens = Math.max(...rows.map((r) => r.tokens), 1);
  rows.forEach((item) => {
    const active = wbState.model === item.id;
    const tr = el('tr');

    const nameTd = el('td');
    const btn = el('button', 'model-btn');
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(active));
    if (active) btn.append(el('span', 'active-check', '✓'));
    btn.append(document.createTextNode(item.id));
    btn.addEventListener('click', () => {
      wbState.model = wbState.model === item.id ? 'all' : item.id;
      renderWorkbench();
    });
    nameTd.append(btn, el('span', 'model-meta', `${[...item.clients].join(' / ')} · ${item.sessions} sessions`));

    const tokTd = el('td');
    const meter = el('span', 'inline-meter');
    const fill = el('span');
    fill.style.width = `${(item.tokens / maxTokens) * 100}%`;
    meter.append(fill);
    tokTd.append(meter, document.createTextNode(compactNum(item.tokens)));

    const costPer1k = item.output > 0 ? (item.cost / item.output) * 1000 : 0;
    tr.append(nameTd, tokTd, el('td', '', compactNum(item.output)), el('td', '', fmtUsd(item.cost)), el('td', '', fmtUsd(costPer1k)));
    tbody.append(tr);
  });
}

function renderWorkbenchSessions(sessions) {
  const tbody = $('#wb-session-rows');
  const countEl = $('#wb-session-count');
  if (!tbody) return;
  tbody.replaceChildren();

  if (countEl) countEl.textContent = `${sessions.length} RECORDS`;
  if (!sessions.length) {
    const tr = el('tr');
    const td = el('td', 'empty-cell', '没有匹配的会话记录，请调整筛选条件');
    td.colSpan = 8;
    tr.append(td);
    tbody.append(tr);
    return;
  }

  sessions.slice(0, 9).forEach((s) => {
    const tr = el('tr');
    tr.append(el('td', '', s.displayTime));

    const titleTd = el('td');
    const btn = el('button', 'session-open-btn', s.title);
    btn.type = 'button';
    btn.addEventListener('click', () => openSessionDrawer(s.id));
    titleTd.append(btn, el('span', 'session-id-sub', s.id));

    const clientTd = el('td');
    clientTd.append(el('span', 'client-pill', s.client));

    tr.append(
      titleTd,
      clientTd,
      el('td', '', s.project),
      el('td', '', s.model),
      el('td', '', compactNum(s.tokens)),
      el('td', '', fmtUsd(s.cost)),
      el('td', '', fmtDuration(s.duration)),
    );
    tbody.append(tr);
  });
}

function renderWorkbench() {
  const sessions = filterWorkbenchSessions();
  const totalTokens = sessions.reduce((a, s) => a + s.tokens, 0);
  const totalCost = sessions.reduce((a, s) => a + s.cost, 0);
  const totalDuration = sessions.reduce((a, s) => a + s.duration, 0);
  const totalMessages = sessions.reduce((a, s) => a + s.messages, 0);
  const totalCache = sessions.reduce((a, s) => a + s.cacheRead + s.cacheWrite, 0);
  const cacheShare = totalTokens > 0 ? (totalCache / totalTokens) * 100 : 0;

  animateKpi($('#wb-kpi-tokens'), totalTokens, compactNum);
  animateKpi($('#wb-kpi-cost'), totalCost, fmtUsd);
  animateKpi($('#wb-kpi-sessions'), sessions.length, (v) => String(Math.round(v)));
  animateKpi($('#wb-kpi-duration'), totalDuration, fmtDuration);

  const rangeText = wbState.range === 'today' ? '今日' : wbState.range === '7d' ? '近 7 天' : '近 30 天';
  const deltaText = wbState.range === 'today' ? '↗ 11.4% 对比昨日' : wbState.range === '7d' ? '↗ 14.2% 对比上周' : '↗ 9.8% 对比上月';
  $('#wb-kpi-tokens-foot').textContent = deltaText;
  $('#wb-kpi-cost-foot').textContent = 'Tokscale 本地模型单价估算';
  $('#wb-kpi-cache').textContent = `缓存 Token 占比 ${cacheShare.toFixed(1)}%`;
  $('#wb-kpi-messages').textContent = `${totalMessages.toLocaleString('zh-CN')} 条消息 · 会话起止累计`;

  const scopeParts = [rangeText, wbState.client === 'all' ? '全部客户端' : wbState.client];
  if (wbState.project !== 'all') scopeParts.push(`项目: ${wbState.project}`);
  if (wbState.model !== 'all') scopeParts.push(`模型: ${wbState.model}`);
  $('#wb-scope-text').textContent = `${scopeParts.join(' · ')} (${sessions.length} SESSIONS)`;

  const hasSubFilter = wbState.project !== 'all' || wbState.model !== 'all' || wbState.query.trim() !== '';
  $('#wb-reset-btn').hidden = !hasSubFilter;
  $('#wb-active-chips').textContent = hasSubFilter
    ? `已激活交叉筛选 · 点击项目/模型或重置按钮清除`
    : '点击下方项目或模型行可反向交叉筛选';

  $$('[data-wb-range]').forEach((b) => { b.classList.toggle('active', b.dataset.wbRange === wbState.range); });
  $$('[data-wb-client]').forEach((b) => { b.classList.toggle('active', b.dataset.wbClient === wbState.client); });
  $$('[data-wb-metric]').forEach((b) => { b.classList.toggle('active', b.dataset.wbMetric === wbState.metric); });

  renderWorkbenchTrend(sessions);
  renderWorkbenchHours(sessions);
  renderWorkbenchProjects(sessions);
  renderWorkbenchModels(sessions);
  renderWorkbenchSessions(sessions);
}

// ============================================================================
// 9. NATIVE <dialog> SESSION DRAWER (dialog + animate-to-from-top-layer guides)
// ============================================================================
let cachedCanTransitionDisplay;

function canTransitionDisplay() {
  if (cachedCanTransitionDisplay !== undefined) return cachedCanTransitionDisplay;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.append(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  cachedCanTransitionDisplay = getComputedStyle(probe).display === 'block';
  probe.remove();
  return cachedCanTransitionDisplay;
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay());
}

async function closeTopLayer(dialog) {
  if (!dialog.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const animations = dialog.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((resolve) => setTimeout(resolve, 600)),
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  dialog.close();
}

function openSessionDrawer(sessionId) {
  const session = WB_SESSIONS.find((s) => s.id === sessionId);
  const dialog = $('#session-dialog');
  if (!session || !dialog) return;

  wbState.activeSessionId = session.id;
  $('#drawer-session-id').textContent = session.id;
  $('#session-dialog-title').textContent = session.title;
  $('#drawer-session-summary').textContent = `${session.client} · 项目 ${session.project} · 模型 ${session.model}`;
  $('#drawer-tokens').textContent = compactNum(session.tokens);
  $('#drawer-cost').textContent = fmtUsd(session.cost);
  $('#drawer-messages').textContent = String(session.messages);
  $('#drawer-duration').textContent = fmtDuration(session.duration);

  const breakdown = $('#drawer-token-breakdown');
  breakdown.replaceChildren();
  const parts = [
    ['Input', session.input],
    ['Output', session.output],
    ['Cache Read', session.cacheRead],
    ['Cache Write', session.cacheWrite],
    ['Reasoning', session.reasoning],
  ];
  parts.forEach(([label, value]) => {
    const share = session.tokens > 0 ? (value / session.tokens) * 100 : 0;
    const row = el('div', 'token-row');
    row.append(el('span', '', label));
    const bar = el('div', 'project-bar');
    const fill = el('span');
    fill.style.setProperty('--bar', `${Math.max(value > 0 ? 3 : 0, share)}%`);
    bar.append(fill);
    row.append(bar, el('strong', '', `${compactNum(value)}`));
    breakdown.append(row);
  });

  const meta = $('#drawer-meta');
  meta.replaceChildren();
  [
    ['SESSION ID', session.id],
    ['CLIENT', session.client],
    ['WORKSPACE', session.project],
    ['MODEL', session.model],
    ['LAST ACTIVE', session.displayTime],
    ['SOURCE', 'Tokscale / local demo'],
  ].forEach(([k, v]) => {
    const row = el('div');
    row.append(el('dt', '', k), el('dd', '', v));
    meta.append(row);
  });

  dialog.removeAttribute('data-closing');
  dialog.showModal();
}

function initSessionDrawer() {
  const dialog = $('#session-dialog');
  if (!dialog) return;

  $('#drawer-close-btn')?.addEventListener('click', () => closeTopLayer(dialog));

  // Route Esc / native cancel through top-layer exit helper
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeTopLayer(dialog);
  });

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
  });

  // Fallback light-dismiss for browsers without <dialog closedby="any">
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) {
        closeTopLayer(dialog);
      }
    });
  }

  $('#drawer-filter-project')?.addEventListener('click', () => {
    const s = WB_SESSIONS.find((item) => item.id === wbState.activeSessionId);
    if (s) {
      wbState.project = s.project;
      renderWorkbench();
      showToast(`已按项目 ${s.project} 筛选工作台`);
    }
    closeTopLayer(dialog);
  });

  $('#drawer-filter-model')?.addEventListener('click', () => {
    const s = WB_SESSIONS.find((item) => item.id === wbState.activeSessionId);
    if (s) {
      wbState.model = s.model;
      renderWorkbench();
      showToast(`已按模型 ${s.model} 筛选工作台`);
    }
    closeTopLayer(dialog);
  });
}

// ============================================================================
// 10. INITIALIZATION & LIVE LOOPS
// ============================================================================
function init() {
  initThemeToggle();
  initScrollProgressFallback();
  initSessionDrawer();

  // Tabs
  initTabs((list, selectedTab) => {
    if (list.classList.contains('term-tablist')) {
      const cmd = $('#term-active-cmd');
      if (cmd && selectedTab.dataset.cmd) {
        cmd.textContent = selectedTab.dataset.cmd;
      }
    }
  });

  // Motion Pause/Play (WCAG 2.2.2 Pause, Stop, Hide)
  const motionBtn = $('#toggle-motion-btn');
  const consoleEl = $('.terminal-console');
  const syncMotionLabel = () => {
    if (motionBtn) motionBtn.textContent = termState.motionPaused ? '继续动效' : '暂停动效';
    if (consoleEl) consoleEl.classList.toggle('motion-paused', termState.motionPaused);
  };
  syncMotionLabel();
  motionBtn?.addEventListener('click', () => {
    termState.motionPaused = !termState.motionPaused;
    syncMotionLabel();
  });

  // Stress multiplier slider
  const stressSlider = $('#stress-slider');
  stressSlider?.addEventListener('input', (event) => {
    termState.multiplier = Number(event.target.value) / 100;
    renderTerminalQuotas();
  });

  // Weekday switcher in Overview terminal
  $$('[data-sim-day]').forEach((btn) => {
    btn.addEventListener('click', () => {
      termState.simDay = btn.dataset.simDay;
      $$('[data-sim-day]').forEach((b) => { b.classList.toggle('active', b === btn); });
      const p = computeWeekProgress(termState.simDay);
      const w = window.innerWidth <= 640 ? 14 : 24;
      renderFlowTrack($('#overview-week-line'), p, { width: w, animated: !termState.motionPaused });
      renderFlowTrack($('#watch-week-line'), p, { width: w, animated: !termState.motionPaused });
    });
  });

  // Watch refresh button
  $('#watch-refresh-btn')?.addEventListener('click', triggerEmojiRace);

  // History sub-tabs
  $$('[data-term-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      termState.historyRange = btn.dataset.termRange;
      termState.historyCursor = null;
      $$('[data-term-range]').forEach((b) => { b.classList.toggle('active', b === btn); });
      renderTerminalHistory();
    });
  });

  // Copy buttons across the page
  $$('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', () => copyText(btn.dataset.copy, btn));
  });

  // Hero interactive cue buttons
  $$('[data-hero-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.heroAction;
      if (action === 'stress') {
        $('#tab-overview')?.click();
        const slider = $('#stress-slider');
        if (slider) {
          slider.value = slider.value === '155' ? '100' : '155';
          slider.dispatchEvent(new Event('input', { bubbles: true }));
          slider.focus();
        }
      } else if (action === 'race') {
        $('#tab-watch')?.click();
        triggerEmojiRace();
      } else if (action === 'history') {
        $('#tab-history')?.click();
      }
    });
  });

  // Safe DOM syntax highlighting for static JS & YAML extension snippets
  function highlightCodeNode(node, pattern, classify) {
    if (!node) return;
    const raw = node.textContent || '';
    node.dataset.rawCode = raw;
    node.replaceChildren();
    let last = 0;
    for (const match of raw.matchAll(pattern)) {
      const idx = match.index ?? 0;
      if (idx > last) node.append(document.createTextNode(raw.slice(last, idx)));
      const token = match[0];
      const cls = classify(token);
      node.append(cls ? el('span', cls, token) : document.createTextNode(token));
      last = idx + token.length;
    }
    if (last < raw.length) node.append(document.createTextNode(raw.slice(last)));
  }

  highlightCodeNode(
    $('#code-custom-provider'),
    /('(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:export|default|async|if|throw|new|const|await|return)\b|\b\d+(?:\.\d+)?\b|\b[a-zA-Z_]\w*(?=\s*:))/g,
    (tok) => {
      if (tok.startsWith("'") || tok.startsWith('`')) return 'tok-str';
      if (/^\d/.test(tok)) return 'tok-num';
      if (/^(?:export|default|async|if|throw|new|const|await|return)$/.test(tok)) return 'tok-bool';
      return 'tok-key';
    },
  );

  highlightCodeNode(
    $('#code-multi-account'),
    /("(?:\\.|[^"\\])*"|\b(?:true|false)\b|\b\d+\b|^\s*[a-zA-Z0-9_-]+(?=:))/gm,
    (tok) => {
      if (tok.startsWith('"')) return 'tok-str';
      if (tok === 'true' || tok === 'false') return 'tok-bool';
      if (/^\d+$/.test(tok)) return 'tok-num';
      return 'tok-key';
    },
  );

  $$('[data-copy-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = document.getElementById(btn.dataset.copyTarget);
      if (code) copyText(code.textContent, btn);
    });
  });

  $('#copy-json-btn')?.addEventListener('click', (e) => {
    const raw = $('#term-json-output')?.dataset.rawJson;
    if (raw) copyText(raw, e.currentTarget);
  });

  // Workbench controls
  $$('[data-wb-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      wbState.range = btn.dataset.wbRange;
      renderWorkbench();
    });
  });

  $$('[data-wb-client]').forEach((btn) => {
    btn.addEventListener('click', () => {
      wbState.client = btn.dataset.wbClient;
      renderWorkbench();
    });
  });

  $$('[data-wb-metric]').forEach((btn) => {
    btn.addEventListener('click', () => {
      wbState.metric = btn.dataset.wbMetric;
      renderWorkbench();
    });
  });

  $('#wb-trend-table-btn')?.addEventListener('click', (e) => {
    wbState.showTrendTable = !wbState.showTrendTable;
    e.currentTarget.setAttribute('aria-pressed', String(wbState.showTrendTable));
    renderWorkbench();
  });

  $('#wb-reset-btn')?.addEventListener('click', () => {
    wbState.project = 'all';
    wbState.model = 'all';
    wbState.query = '';
    const input = $('#wb-session-search');
    if (input) input.value = '';
    renderWorkbench();
  });

  $('#wb-session-search')?.addEventListener('input', (e) => {
    wbState.query = e.target.value;
    renderWorkbench();
  });

  // Initial renders
  const initialWeek = computeWeekProgress(termState.simDay);
  const trackWidth = window.innerWidth <= 640 ? 14 : 24;
  renderFlowTrack($('#overview-week-line'), initialWeek, { width: trackWidth, animated: !termState.motionPaused });
  renderFlowTrack($('#watch-week-line'), initialWeek, { width: trackWidth, animated: !termState.motionPaused });
  renderTerminalQuotas();
  renderTerminalHistory();
  renderWorkbenchWeek();
  renderWorkbench();

  // 140ms live-flow shimmer loop for Workday Progress tracks (pauses cleanly when hidden/paused)
  setInterval(() => {
    if (document.hidden || termState.motionPaused) return;
    const nowMs = Date.now();
    const progress = computeWeekProgress(termState.simDay, nowMs);
    const width = window.innerWidth <= 640 ? 14 : 24;
    if ($('#panel-overview')?.hidden === false) {
      renderFlowTrack($('#overview-week-line'), progress, { width, nowMs, animated: true });
    }
    if ($('#panel-watch')?.hidden === false) {
      renderFlowTrack($('#watch-week-line'), progress, { width, nowMs, animated: true });
    }
  }, 140);

  // 1s watch countdown tick
  setInterval(() => {
    if (document.hidden || termState.motionPaused || termState.racing) return;
    termState.watchCountdown -= 1;
    if (termState.watchCountdown <= 0) {
      termState.watchCountdown = 60;
      if ($('#panel-watch')?.hidden === false) {
        triggerEmojiRace();
      }
    }
    const cd = $('#watch-countdown');
    if (cd) cd.textContent = `下次刷新 ${termState.watchCountdown}s`;
  }, 1000);

  // Re-adapt bar widths on viewport resize across breakpoint
  let lastMobile = window.innerWidth <= 640;
  window.addEventListener('resize', () => {
    const isMobile = window.innerWidth <= 640;
    if (isMobile !== lastMobile) {
      lastMobile = isMobile;
      renderTerminalQuotas();
    }
  });
}

init();
