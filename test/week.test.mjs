import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  WEEK_TITLE, WEEK_TRACK_FRAME_MS, buildWeekBody, formatWeekRemaining, weekProgress,
} from '../src/week.mjs';
import { stripAnsi, visualWidth } from '../src/utils.mjs';

// 2026-11-30 是周一
const MONDAY = new Date(2026, 10, 30);
const at = (dayOffset, hours = 0, minutes = 0) => new Date(
  MONDAY.getFullYear(), MONDAY.getMonth(), MONDAY.getDate() + dayOffset, hours, minutes,
).getTime();

test('工作日进度是周一零点到周五 24 点已过时间除以 5 个工作日，周末固定 100%', () => {
  const monday = weekProgress(at(0));
  assert.equal(monday.dayIndex, 0);
  assert.equal(monday.weekday, '周一');
  assert.equal(monday.isWeekend, false);
  assert.ok(monday.fraction < 0.001, '周一零点刚过，进度应接近 0');
  assert.equal(monday.percent, 0);

  // 周三 12:00：过了 2.5 天，正好走完 5 个工作日的一半
  const wednesday = weekProgress(at(2, 12));
  assert.equal(wednesday.dayIndex, 2);
  assert.equal(wednesday.weekday, '周三');
  assert.equal(wednesday.isWeekend, false);
  assert.ok(Math.abs(wednesday.fraction - 2.5 / 5) < 1e-9);
  assert.ok(Math.abs(wednesday.dayFraction - 0.5) < 1e-9);
  assert.equal(wednesday.percent, 50, '周三正午正好 50%');
  assert.ok(Math.abs(wednesday.remainingMs - 2.5 * 86_400_000) < 1000);

  // 周五深夜是 99% 而不是 100%，周六零点进入周末才满格
  const workweekEnd = weekProgress(at(4, 23, 59));
  assert.equal(workweekEnd.isWeekend, false);
  assert.equal(workweekEnd.percent, 99);

  const weekendStart = weekProgress(at(5, 0));
  assert.equal(weekendStart.dayIndex, 5);
  assert.equal(weekendStart.weekday, '周六');
  assert.equal(weekendStart.isWeekend, true);
  assert.equal(weekendStart.fraction, 1);
  assert.equal(weekendStart.percent, 100);
  assert.equal(weekendStart.remainingMs, 0);

  const sundayNight = weekProgress(at(6, 23, 59));
  assert.equal(sundayNight.weekday, '周日');
  assert.equal(sundayNight.isWeekend, true);
  assert.equal(sundayNight.percent, 100);
  assert.equal(sundayNight.remainingMs, 0);

  // 下一周周一零点回到 0
  const nextMonday = weekProgress(at(7));
  assert.equal(nextMonday.dayIndex, 0);
  assert.equal(nextMonday.isWeekend, false);
  assert.equal(nextMonday.percent, 0);
});

test('剩余时间一律向下取整，一天以内只报小时，最后一小时报分钟', () => {
  assert.equal(formatWeekRemaining(4.5 * 86_400_000), '4天12小时');
  // 宁可少报：4 天 11 小时 59 分就是 11 小时，不能四舍五入成 12 小时
  assert.equal(formatWeekRemaining(4 * 86_400_000 + 11 * 3_600_000 + 59 * 60_000), '4天11小时');
  assert.equal(formatWeekRemaining(3 * 86_400_000), '3天');
  assert.equal(formatWeekRemaining(5 * 3_600_000 + 20 * 60_000), '5小时');
  assert.equal(formatWeekRemaining(30 * 60_000), '30分钟');
  assert.equal(formatWeekRemaining(0), '不足1分钟');
});

test('工作日进度内容行是流光轨道、百分比、星期和剩余时间，周末满格显示周末愉快', () => {
  const line = buildWeekBody({ columns: 120, now: at(2, 12) });
  const plain = stripAnsi(line);

  assert.equal(WEEK_TITLE, '📅 工作日进度');
  assert.match(plain, /^\S+ {2}50% {2}周三 · 剩 2天12小时$/);
  const track = plain.slice(0, plain.indexOf('  50%'));
  assert.equal(visualWidth(track), 28, '宽终端轨道 28 格');
  // 周三 12:00 走到 50%：28 格正好走过 14 格，其余留空
  assert.match(track, /^█{14}░{14}$/);
  assert.ok(visualWidth(line) <= 120);

  const weekend = stripAnsi(buildWeekBody({ columns: 120, now: at(5, 10) }));
  assert.match(weekend, /^█{28} {2}100% {2}周六 · 周末愉快$/);
  const sunday = stripAnsi(buildWeekBody({ columns: 69, now: at(6, 15) }));
  assert.equal(sunday, '100%  周日 · 周末愉快');
});

test('轨道按终端宽度让位，窄到放不下时只剩数字', () => {
  const narrow = stripAnsi(buildWeekBody({ columns: 69, now: at(2, 12) }));
  assert.equal(narrow, '50%  周三 · 剩 2天12小时');

  const medium = stripAnsi(buildWeekBody({ columns: 90, now: at(2, 12) }));
  assert.equal(visualWidth(medium.slice(0, medium.indexOf('  50%'))), 20);
  const small = stripAnsi(buildWeekBody({ columns: 70, now: at(2, 12) }));
  assert.equal(visualWidth(small.slice(0, small.indexOf('  50%'))), 12);
});

test('流光在动：同一时刻的轨道宽度不变，不同时刻的配色在变', () => {
  // 故意避开整点：整点前后一毫秒「剩 12 小时」会变成「剩 11 小时」，和流光无关
  const start = at(2, 12, 30);
  const first = buildWeekBody({ columns: 120, now: start });
  const later = buildWeekBody({ columns: 120, now: start + 700 });
  assert.notEqual(first, later, '隔 0.7 秒配色应当不同');
  assert.equal(stripAnsi(first), stripAnsi(later), '流动只改颜色，不改格子');
  assert.equal(
    buildWeekBody({ columns: 120, now: start }),
    buildWeekBody({ columns: 120, now: start + 4000 }),
    '一个周期（4 秒）之后回到同一帧',
  );

  // 周一刚开始连第一格的八分之一都填不满：整条都是空的，也就没有流光，不该为它白白重绘
  const trackOf = line => stripAnsi(line).slice(0, 28);
  const empty = buildWeekBody({ columns: 120, now: at(0, 0, 10) });
  assert.equal(trackOf(empty), '░'.repeat(28));
  assert.equal(trackOf(buildWeekBody({ columns: 120, now: at(0, 0, 10) + 900 })), '░'.repeat(28), '全空时没有流光');
  assert.equal(trackOf(buildWeekBody({ columns: 120, now: at(0, 0, 30) })), `▏${'░'.repeat(27)}`, '填满第一格的八分之一才露头');
});

test('流光轨道只用宽度没有歧义的方块字符，未过的部分压暗，已过的部分带颜色', () => {
  const line = buildWeekBody({ columns: 120, now: at(3, 18) });
  const track = stripAnsi(line).slice(0, 28);
  // 周四 18:00：3.75 天 / 5 天 × 28 格 = 21 格
  assert.match(track, /^█{21}░{7}$/);
  assert.match(track, /^[█░▏▎▍▌▋▊▉]+$/);
  // 未过的格子是暗的；已过的格子一定上色，否则在深色背景上像断了一截
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 断言 ANSI 压暗序列必须用 \x1b 控制字符
  assert.match(line, /\x1b\[2m░(?:\x1b\[0m\x1b\[2m░)*\x1b\[0m/);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 断言 ANSI 配色序列必须用 \x1b 控制字符
  assert.match(line, /\x1b\[38;5;\d+m█/);
});

test('看板空闲时的重绘节奏和流光的观感匹配', () => {
  assert.equal(WEEK_TRACK_FRAME_MS, 140);
  assert.ok(WEEK_TRACK_FRAME_MS < 250, '再慢流光就看得出一格一格在跳');
});

test('animate=false 冻结流光相位但保持轨道宽度、文案与渐变配色不变', () => {
  const start = at(2, 12, 30);
  const a = buildWeekBody({ columns: 120, now: start, animate: false });
  const b = buildWeekBody({ columns: 120, now: start + 700, animate: false });
  assert.equal(a, b, '静默态下不同时刻应输出逐字节相同的行，避免触发无效重绘');
  assert.equal(stripAnsi(a), stripAnsi(buildWeekBody({ columns: 120, now: start, animate: true })));
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 断言静态渐变仍带 ANSI 配色
  assert.match(a, /\x1b\[38;5;\d+m█/);
});
