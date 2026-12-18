import { BOLD, DIM, RESET } from './utils.mjs';

// 工作日进度：周一零点到周五 24:00 已过时间 ÷ 5 个工作日（周末固定 100%）。它只是一个时间刻度，
// 和任何 provider 的额度无关，放在顶部既给下面的周额度一个参照，也更有上班氛围。

const DAY_MS = 86_400_000;
const WORKDAYS = 5;
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
export const WEEK_TITLE = '📅 工作日进度';
const EIGHTHS = '▏▎▍▌▋▊▉█';
/** 流光一个周期的时长 */
const FLOW_PERIOD_MS = 4000;
/**
 * 看板空闲时也按这个节奏重画，否则流光会一顿一顿的（帧循环默认空闲时一秒才画一次）。
 * 渲染一帧约 1ms，帧写入器又只重写内容变化的行，所以空闲时实际只有本行和倒计时那一行在动。
 */
export const WEEK_TRACK_FRAME_MS = 140;
/**
 * 青蓝色阶，由深到亮（256 色里挑的）。最暗的一档也在深色背景上看得见，不然条像断了一截。
 * 档位要够密：相邻两帧里每个格子的明暗只动一点，档少了就常常没有格子跨过台阶，
 * 那一帧等于白画，流光看着一顿一顿的。
 */
const SHADES = [23, 24, 25, 30, 31, 37, 38, 44, 45, 51].map(code => `\x1b[38;5;${code}m`);
const EMPTY_CELL = `${DIM}░${RESET}`;
// 当天边界缓存：140ms 动画帧循环落入同一自然日时免去重复构造 4 个 Date 对象
let cachedDay = { dayStart: Number.NaN, dayEnd: Number.NaN, start: 0, end: 0, dayIndex: 0 };

function dayBounds(now) {
  if (now >= cachedDay.dayStart && now < cachedDay.dayEnd) return cachedDay;
  const date = new Date(now);
  const y = date.getFullYear(), m = date.getMonth(), d = date.getDate();
  const dayIndex = (date.getDay() + 6) % 7;
  const dayStart = new Date(y, m, d).getTime();
  const dayEnd = new Date(y, m, d + 1).getTime();
  const start = new Date(y, m, d - dayIndex).getTime();
  const end = new Date(y, m, d - dayIndex + WORKDAYS).getTime();
  cachedDay = { dayStart, dayEnd, start, end, dayIndex };
  return cachedDay;
}

/** 周一 00:00 到周五 24:00（周六 00:00）满 5 个工作日，周末固定 100% */
export function weekProgress(now = Date.now()) {
  const { dayStart, start, end, dayIndex } = dayBounds(now);
  const isWeekend = dayIndex >= WORKDAYS;
  const fraction = isWeekend ? 1 : Math.min(1, Math.max(0, (now - start) / (end - start)));
  return {
    fraction,
    // 向下取整：周五深夜也不该提前显示 100%，到周六零点进入周末才满格
    percent: Math.floor(fraction * 100),
    dayIndex,
    dayFraction: (now - dayStart) / DAY_MS,
    weekday: WEEKDAYS[dayIndex],
    remainingMs: Math.max(0, end - now),
    isWeekend,
  };
}

export function formatWeekRemaining(ms) {
  // 一律向下取整：剩余时间宁可少报，不多报
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0 && hours > 0) return `${days}天${hours}小时`;
  if (days > 0) return `${days}天`;
  // 最后一小时按分钟报：「剩 0小时」没法看
  return hours > 0 ? `${hours}小时` : minutes > 0 ? `${minutes}分钟` : '不足1分钟';
}

function trackWidth(columns) {
  if (columns >= 120) return 28;
  if (columns >= 90) return 20;
  if (columns >= 70) return 12;
  return 0;
}

/**
 * 流光轨道：外形和看板里其它进度条一样是方块条，但已过的部分不是单一颜色，
 * 而是一段明暗起伏的青蓝渐变沿着条慢慢往右流，越靠近当前进度越亮。
 * 相位按时间算而不是按帧数累加：丢帧、暂停之后都能接上，不会漂移。
 * 只用方块和八分之一块字符，宽度没有歧义，不会把后面的文字挤歪。
 */
function renderTrack(progress, { width, now, animate = true }) {
  const filled = progress.fraction * width;
  const solid = Math.floor(filled);
  const partial = Math.round((filled - solid) * 8);
  const phaseRad = animate
    ? ((((now % FLOW_PERIOD_MS) + FLOW_PERIOD_MS) % FLOW_PERIOD_MS) / FLOW_PERIOD_MS) * 2 * Math.PI
    : 0;
  const filledEnd = partial > 0 ? Math.min(width, solid + 1) : Math.min(width, solid);
  const invSolid = 1 / Math.max(1, solid);

  let out = '';
  for (let i = 0; i < filledEnd; i++) {
    const ch = i < solid ? '█' : EIGHTHS[partial - 1];
    // 失焦时保留平滑青蓝渐变，仅冻结流动相位，避免每秒重绘写出无意义字节
    const wave = animate ? 0.5 + 0.5 * Math.sin(i / 2.6 - phaseRad) : 0.5;
    const toward = i < solid ? i * invSolid : 1;
    const shade = Math.min(SHADES.length - 1, Math.floor(wave * 5.6 + toward * 3.6));
    out += `${SHADES[shade]}${ch}${RESET}`;
  }
  if (filledEnd < width) out += EMPTY_CELL.repeat(width - filledEnd);
  return out;
}

/**
 * 周进度区块的内容行：流光轨道 + 百分比 + 星期与剩余时间。标题由调用方按各处的版式另起一行，
 * 窄终端放不下轨道时只留数字。
 */
export function buildWeekBody({ columns = 100, now = Date.now(), animate = true } = {}) {
  const progress = weekProgress(now);
  const percent = `${BOLD}${progress.percent}%${RESET}`;
  const detail = progress.isWeekend ? '周末愉快' : `剩 ${formatWeekRemaining(progress.remainingMs)}`;
  const suffix = `${DIM}${progress.weekday} · ${detail}${RESET}`;
  const width = trackWidth(columns);
  const track = width > 0 ? `${renderTrack(progress, { width, now, animate })}  ` : '';
  return `${track}${percent}  ${suffix}`;
}
