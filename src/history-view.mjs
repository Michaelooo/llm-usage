import {
  RANGES, RANGE_LABELS, selectRange, summarize, todayFromReport, transitionProgress,
} from './history.mjs';
import {
  RESET, BOLD, DIM, COLORS, fmtUsd, fmtNumber, fmtCompactNumber, visualWidth,
} from './utils.mjs';

const REVERSE = '\x1b[7m';
// 冷 → 暖：花费越高越偏红。用 256 色而不是真彩色，兼容不支持 24bit 的终端
const HEAT_RAMP = [33, 39, 44, 49, 83, 155, 227, 221, 215, 209, 203, 197];
const EMPTY_CELL = 237;
const CURSOR_CELL = 255;
const BAR_LEVELS = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
const BAR_HEIGHT = 5;
const BAR_LAYOUTS = [[5, 2], [4, 1], [2, 1], [1, 1], [1, 0]];
const CLIENT_COLORS = [COLORS.cyan, COLORS.magenta, COLORS.yellow, COLORS.green, COLORS.blue];
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
// 盲文点阵：每个字符 2 列 × 4 行，下标 0 是最底下一行
const BRAILLE_LEFT = [0x40, 0x04, 0x02, 0x01];
const BRAILLE_RIGHT = [0x80, 0x20, 0x10, 0x08];

const fg = code => `\x1b[38;5;${code}m`;
const bg = code => `\x1b[48;5;${code}m`;
const easeOut = progress => 1 - (1 - progress) ** 3;
const linear = ratio => ratio;
// 全年里单日峰值会把其余日子压成一条线，开方后中低花费的日子才看得出差别
const sqrt = ratio => Math.sqrt(ratio);

function heatColor(ratio) {
  const index = Math.min(HEAT_RAMP.length - 1, Math.max(0, Math.floor(ratio * HEAT_RAMP.length)));
  return HEAT_RAMP[index];
}

function shortDate(date) {
  const [, month, day] = date.split('-');
  return `${Number(month)}/${Number(day)}`;
}

function axisTokens(value) {
  return fmtCompactNumber(Math.round(value));
}

function titleCase(value) {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : '-';
}

export function rangeTabs(active) {
  return RANGES.map(range => (
    range === active
      ? `${REVERSE}${BOLD} ${RANGE_LABELS[range]} ${RESET}`
      : `${DIM} ${RANGE_LABELS[range]} ${RESET}`
  )).join('');
}

function barChartLines(slots, { width, cursor, progress }) {
  const max = Math.max(0, ...slots.map(slot => slot.tokens));
  const axis = axisTokens(max);
  const axisWidth = visualWidth(axis);
  const available = width - 2 - axisWidth - 2;
  const [barWidth, gap] = BAR_LAYOUTS.find(([w, g]) => slots.length * (w + g) <= available)
    || BAR_LAYOUTS[BAR_LAYOUTS.length - 1];
  const unit = barWidth + gap;
  const levels = BAR_HEIGHT * 8;

  const lines = [];
  for (let row = 0; row < BAR_HEIGHT; row += 1) {
    const base = (BAR_HEIGHT - 1 - row) * 8;
    const cells = slots.map((slot, index) => {
      const filled = slot.tokens > 0 && max > 0
        ? Math.max(1, Math.round((slot.tokens / max) * levels * progress))
        : 0;
      const char = BAR_LEVELS[Math.min(8, Math.max(0, filled - base))];
      const dim = cursor !== null && cursor !== index ? DIM : '';
      return `${dim}${fg(heatColor(max > 0 ? slot.tokens / max : 0))}${char.repeat(barWidth)}${RESET}${' '.repeat(gap)}`;
    });
    const label = row === 0 ? axis : ' '.repeat(axisWidth);
    lines.push(`  ${DIM}${label} │${RESET} ${cells.join('')}`);
  }

  // 柱子够宽时每天都标日期；窄了只标每月 1 号和逢 5 的日子，避免标签互相覆盖
  const labels = new Array(slots.length * unit).fill(' ');
  let nextFree = 0;
  slots.forEach((slot, index) => {
    const day = Number(slot.date.slice(8));
    const everyDay = unit >= 7;
    if (!everyDay && day !== 1 && day % 5 !== 0) return;
    const text = everyDay || day === 1 ? shortDate(slot.date) : String(day);
    const column = index * unit;
    if (column < nextFree || column + text.length > labels.length) return;
    [...text].forEach((char, offset) => { labels[column + offset] = char; });
    nextFree = column + text.length + 1;
  });

  let labelRow = `${DIM}${labels.join('')}${RESET}`;
  if (cursor !== null) {
    const column = cursor * unit;
    const before = labels.slice(0, column).join('');
    if (unit >= 7) {
      const text = shortDate(slots[cursor].date).padEnd(barWidth);
      labelRow = `${DIM}${before}${RESET}${REVERSE}${text}${RESET}${DIM}${labels.slice(column + barWidth).join('')}${RESET}`;
    } else {
      labelRow = `${DIM}${before}${RESET}${BOLD}^${RESET}${DIM}${labels.slice(column + 1).join('')}${RESET}`;
    }
  }
  lines.push(`  ${' '.repeat(axisWidth + 3)}${labelRow}`);
  return lines;
}

function heatmapLines(slots, { width, cursor, progress }) {
  const max = Math.max(0, ...slots.map(slot => slot.tokens));
  // 周一为一周起点
  const offset = (slots[0].weekday + 6) % 7;
  const totalWeeks = Math.ceil((offset + slots.length) / 7);
  const available = Math.max(1, width - 2);
  const cellWidth = totalWeeks * 2 <= available - 14 ? 2 : 1;
  // 放不下时保留最近的几周
  const firstWeek = Math.max(0, totalWeeks - Math.floor(available / cellWidth));
  const weeks = totalWeeks - firstWeek;
  const visibleWeeks = Math.ceil(progress * weeks);

  const cellColor = (week, weekday) => {
    const index = (firstWeek + week) * 7 + weekday - offset;
    const slot = slots[index];
    if (!slot) return null;
    if (index === cursor) return CURSOR_CELL;
    return slot.tokens > 0 && max > 0 ? heatColor(sqrt(slot.tokens / max)) : EMPTY_CELL;
  };

  // 一个字符用上下半块画两天，7 天只占 4 行
  const lines = [];
  for (let row = 0; row < 4; row += 1) {
    let line = '  ';
    for (let week = 0; week < weeks; week += 1) {
      const top = week < visibleWeeks ? cellColor(week, row * 2) : null;
      const bottom = week < visibleWeeks && row < 3 ? cellColor(week, row * 2 + 1) : null;
      if (top === null && bottom === null) line += ' '.repeat(cellWidth);
      else if (bottom === null) line += `${fg(top)}${'▀'.repeat(cellWidth)}${RESET}`;
      else if (top === null) line += `${fg(bottom)}${'▄'.repeat(cellWidth)}${RESET}`;
      else line += `${fg(top)}${bg(bottom)}${'▀'.repeat(cellWidth)}${RESET}`;
    }
    lines.push(line);
  }

  let labelRow = '';
  let column = 0;
  for (let week = 0; week < weeks; week += 1) {
    const start = (firstWeek + week) * 7 - offset;
    let first = null;
    const lo = Math.max(0, start);
    const hi = Math.min(slots.length, start + 7);
    for (let j = lo; j < hi; j += 1) {
      if (slots[j].date.endsWith('-01')) { first = slots[j]; break; }
    }
    const target = week * cellWidth;
    if (!first || target < column) continue;
    const text = `${Number(first.date.slice(5, 7))}月`;
    labelRow += ' '.repeat(target - column) + text;
    column = target + visualWidth(text);
  }
  const legend = [0.05, 0.3, 0.55, 0.8, 1].map(ratio => `${fg(heatColor(ratio))}█${RESET}`).join('');
  labelRow += `${' '.repeat(Math.max(2, weeks * cellWidth + 2 - column))}低 ${legend}${DIM} 高`;
  lines.push(`  ${DIM}${labelRow}${RESET}`);
  return lines;
}

// 把任意天数重采样成点阵列高：天数少时线性插值得到连续曲线，天数多时取桶内峰值不丢尖峰
function ridgeHeights(slots, columns, scale) {
  const max = Math.max(0, ...slots.map(slot => slot.tokens));
  const count = slots.length;
  const heights = [];
  for (let x = 0; x < columns; x += 1) {
    let value;
    if (count === 1) {
      value = slots[0].tokens;
    } else if (count <= columns) {
      const position = (x / (columns - 1)) * (count - 1);
      const left = Math.floor(position);
      const right = Math.min(count - 1, left + 1);
      value = slots[left].tokens + (slots[right].tokens - slots[left].tokens) * (position - left);
    } else {
      const start = Math.floor((x * count) / columns);
      const end = Math.max(start + 1, Math.floor(((x + 1) * count) / columns));
      value = Math.max(...slots.slice(start, end).map(slot => slot.tokens));
    }
    heights.push(value > 0 && max > 0 ? Math.max(1, Math.round(scale(value / max) * 8)) : 0);
  }
  return heights;
}

function ridgeLines(slots, { width, cursor, progress, scale, peak }) {
  const perSlot = slots.length <= 7 ? 6 : slots.length <= 31 ? 2 : 0;
  const chars = Math.max(4, Math.min(width - 24, perSlot > 0 ? slots.length * perSlot : 60));
  const columns = chars * 2;
  const heights = ridgeHeights(slots, columns, scale);
  const visible = Math.ceil(progress * columns);
  const cursorChar = cursor === null || slots.length < 2
    ? (cursor === null ? -1 : 0)
    : Math.floor(Math.round((cursor / (slots.length - 1)) * (columns - 1)) / 2);

  const rows = [1, 0].map(row => {
    let line = '';
    for (let index = 0; index < chars; index += 1) {
      const pair = [heights[index * 2], heights[index * 2 + 1]]
        .map((height, offset) => (index * 2 + offset < visible ? height : 0));
      let bits = 0;
      pair.forEach((height, side) => {
        const dots = Math.min(4, Math.max(0, height - row * 4));
        for (let dot = 0; dot < dots; dot += 1) bits |= (side === 0 ? BRAILLE_LEFT : BRAILLE_RIGHT)[dot];
      });
      if (bits === 0) {
        line += ' ';
        continue;
      }
      const color = index === cursorChar ? CURSOR_CELL : heatColor(Math.max(...pair) / 8 - 0.01);
      line += `${fg(color)}${String.fromCharCode(0x2800 + bits)}${RESET}`;
    }
    return line;
  });

  const peakLabel = peak ? `峰值 ${shortDate(peak.date)} ${fmtCompactNumber(peak.tokens)} Token` : '';
  const span = `${shortDate(slots[0].date)} – ${shortDate(slots[slots.length - 1].date)}`;
  return [
    `  ${rows[0]}  ${DIM}${peakLabel}${RESET}`,
    `  ${rows[1]}  ${DIM}${span}${RESET}`,
  ];
}

function clientBars(clients, total) {
  const top = clients.filter(item => item.tokens > 0).slice(0, 4);
  const rest = clients.slice(4).reduce((sum, item) => sum + item.tokens, 0);
  if (rest > 0) top.push({ client: '其他', tokens: rest });
  return top.map((item, index) => {
    const length = Math.max(1, Math.round((item.tokens / total) * 12));
    const color = CLIENT_COLORS[index % CLIENT_COLORS.length];
    return `${titleCase(item.client)} ${fmtCompactNumber(item.tokens)} ${color}${'━'.repeat(length)}${RESET}`;
  }).join('  ');
}

function breakdownLine(slots, summary, cursor) {
  if (cursor !== null && slots[cursor]) {
    const slot = slots[cursor];
    const clients = [...slot.clients].sort((a, b) => b.tokens - a.tokens);
    const head = `${BOLD}${shortDate(slot.date)} ${WEEKDAYS[slot.weekday]}${RESET}  ${COLORS.green}${fmtCompactNumber(slot.tokens)} Token${RESET} · ${fmtNumber(slot.messages)} 条消息  ${DIM}${fmtUsd(slot.cost)}${RESET}`;
    return slot.tokens > 0
      ? `  ${head}  ${DIM}│${RESET}  ${clientBars(clients, slot.tokens)}`
      : `  ${head}  ${DIM}当天没有使用记录${RESET}`;
  }
  if (summary.tokens <= 0) return `  ${DIM}该范围内没有使用记录${RESET}`;
  return `  ${clientBars(summary.clients, summary.tokens)}`;
}

// 非「今日」范围的整块内容。compact 为真时（终端太矮）退到两行高的热力山脊
export function buildHistorySection(history, {
  report = null, columns = 100, compact = false, now = Date.now(), spin = '',
} = {}) {
  const tabs = `${BOLD}消耗${RESET}  ${rangeTabs(history.range)}`;
  if (!history.days) {
    const body = history.error
      ? `  ${COLORS.red}${history.error.message}${RESET}`
      : `  ${DIM}正在读取历史数据…${RESET}`;
    return [`${tabs}${spin}`, body];
  }

  const slots = selectRange(history.days, history.range, { now, today: todayFromReport(report, now) });
  const summary = summarize(slots);
  const progress = easeOut(transitionProgress(history, now));
  const cursor = history.cursor !== null && history.cursor < slots.length ? history.cursor : null;
  const hint = cursor === null ? '←/→ 切换 · ↑/↓ 选日' : '↑/↓ 选日 · Esc 取消';
  const stale = history.error ? `  ${COLORS.yellow}⚠ 历史数据刷新失败${RESET}` : '';
  const heading = `${tabs}  ${COLORS.green}${fmtCompactNumber(summary.tokens * progress)} Token${RESET}`
    + `${DIM} · ${fmtNumber(summary.messages)} 条消息 · 日均 ${fmtCompactNumber(Math.round(summary.average))} · ${fmtUsd(summary.cost)}${RESET}${spin}${stale}`
    + `  ${DIM}${hint}${RESET}`;

  const options = { width: columns, cursor, progress };
  let chart;
  if (compact) {
    chart = ridgeLines(slots, { ...options, scale: history.range === 'year' ? sqrt : linear, peak: summary.peak });
  } else if (history.range === 'year') {
    chart = heatmapLines(slots, options);
  } else {
    chart = barChartLines(slots, options);
  }

  return [heading, ...chart, breakdownLine(slots, summary, cursor)];
}
