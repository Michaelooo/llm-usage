import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installApp } from '../install.mjs';
import {
  loadStoredConfig, resolveConfig, saveStoredConfig,
} from '../src/config.mjs';
import {
  RANGES, applyKey, createHistoryState, parseKeys, selectRange, summarize,
} from '../src/history.mjs';
import { parseGrokAuth } from '../src/providers/grok.mjs';
import { computeMetaWidths, renderDashboard } from '../src/renderer.mjs';
import { retainUnmanagedProviders } from '../src/setup.mjs';
import { DISABLE_WRAP, ENABLE_WRAP, HIDE_CURSOR, SHOW_CURSOR, createFrameWriter } from '../src/tty.mjs';
import { compareVersions, isNewerVersion } from '../src/update.mjs';
import {
  OSC8_CLOSE, RESET,
  fmtCompactNumber, formatCountdown, oneLine, redactSecrets,
  visualPadEnd, visualPadStart, visualTruncate, visualTruncateAnsi, visualWidth,
} from '../src/utils.mjs';
import {
  MAX_EVENTS, applyQuotaError, applyQuotaResult, createInitialState,
  createWatcher, pushEvent,
} from '../src/watch.mjs';
import {
  analyticsSessionsToCsv, buildAnalyticsHours, buildAnalyticsTrend,
  buildModelRows, buildProjectRows, filterAnalyticsEntries,
  groupAnalyticsSessions, summarizeAnalyticsEntries,
} from '../src/web/analytics-view.mjs';
import { normalizeAnalyticsReports } from '../src/web/analytics.mjs';
import { applyFormToStored, validateForm } from '../src/web/schema.mjs';
import { buildWeekBody, weekProgress } from '../src/week.mjs';

// 确定性伪随机生成器（mulberry32）：每次跑结果可复现，失败时可直接按 seed 定位反例
function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];

// 虚拟终端网格模拟器：解释 createFrameWriter 发出的 ANSI/DECAWM 序列，验证真实屏幕内容
function createVirtualTerminal() {
  const rows = [];
  let row = 0;
  let col = 0;
  let wrapDisabled = false;
  let cursorHidden = false;

  const ensureRow = r => {
    while (rows.length <= r) rows.push('');
  };

  const writeChar = ch => {
    ensureRow(row);
    const cur = rows[row];
    rows[row] = cur.slice(0, col) + ch + cur.slice(col + 1);
    col += 1;
  };

  const feed = chunk => {
    let i = 0;
    while (i < chunk.length) {
      if (chunk.startsWith(DISABLE_WRAP, i)) {
        wrapDisabled = true;
        i += DISABLE_WRAP.length;
        continue;
      }
      if (chunk.startsWith(ENABLE_WRAP, i)) {
        wrapDisabled = false;
        i += ENABLE_WRAP.length;
        continue;
      }
      if (chunk.startsWith(HIDE_CURSOR, i)) {
        cursorHidden = true;
        i += HIDE_CURSOR.length;
        continue;
      }
      if (chunk.startsWith(SHOW_CURSOR, i)) {
        cursorHidden = false;
        i += SHOW_CURSOR.length;
        continue;
      }
      if (chunk[i] === '\x1b' && chunk[i + 1] === '[') {
        // biome-ignore lint/suspicious/noControlCharactersInRegex: 虚拟终端模拟器需解析 ANSI CSI 序列
        const match = /^\x1b\[(\d*)([ABKG])/.exec(chunk.slice(i));
        if (match) {
          const n = match[1] ? Number(match[1]) : 1;
          const cmd = match[2];
          if (cmd === 'A') row = Math.max(0, row - n);
          else if (cmd === 'B') row += n;
          else if (cmd === 'G') col = Math.max(0, n - 1);
          else if (cmd === 'K') {
            ensureRow(row);
            if (match[1] === '2') rows[row] = '';
            else rows[row] = rows[row].slice(0, col);
          }
          i += match[0].length;
          continue;
        }
      }
      const ch = chunk[i];
      if (ch === '\r') col = 0;
      else if (ch === '\n') { row += 1; col = 0; ensureRow(row); }
      else writeChar(ch);
      i += 1;
    }
  };

  return {
    stream: { write: feed },
    rows,
    cursor: () => ({ row, col }),
    wrapDisabled: () => wrapDisabled,
    cursorHidden: () => cursorHidden,
  };
}

// ===========================================================================
// 1. 终端宽度 / ANSI / 截断 / 脱敏不变量
// ===========================================================================

test('属性[I1]: visualTruncateAnsi 始终满足宽度上界、OSC-8 闭合、无多行且抗非有限边界', () => {
  const rng = createRng(101);
  const alphabet = ['a', 'Z', '0', ' ', '中', '文', '额', '度', '█', '░', '●', '─', '✅', '🤖', '🔗', 'é'];
  const colors = ['\x1b[31m', '\x1b[32m', '\x1b[36m', '\x1b[1m', '\x1b[2m', RESET];

  // 反例回归：非有限宽度不得放行整串
  assert.equal(visualTruncateAnsi('hello world', Number.NaN), '');
  assert.equal(visualTruncateAnsi('hello world', -5), '');
  assert.equal(visualTruncateAnsi('hello world', 0), '');

  for (let trial = 0; trial < 300; trial++) {
    const parts = [];
    const pieces = randInt(rng, 1, 20);
    let inLink = false;
    for (let k = 0; k < pieces; k++) {
      const mode = rng();
      if (mode < 0.2) parts.push(pick(rng, colors));
      else if (mode < 0.3 && !inLink) { parts.push('\x1b]8;;https://example.com/p?x=1\x07'); inLink = true; }
      else if (mode < 0.4 && inLink) { parts.push(OSC8_CLOSE); inLink = false; }
      else parts.push(pick(rng, alphabet));
    }
    if (inLink) parts.push(OSC8_CLOSE);
    const input = parts.join('');
    const maxW = randInt(rng, 0, 30);

    const out = visualTruncateAnsi(input, maxW);
    assert.ok(visualWidth(out) <= maxW, `trial=${trial} maxW=${maxW} got width=${visualWidth(out)}`);
    // 截断前后 OSC-8 打开与关闭次数必须配平
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 检查 OSC-8 序列配对
    const opens = (out.match(/\x1b\]8;;[^\x07]+\x07/g) || []).length;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 检查 OSC-8 结束序列
    const closes = (out.match(/\x1b\]8;;\x07/g) || []).length;
    assert.equal(opens, closes, `trial=${trial} OSC-8 未闭合: ${JSON.stringify(out)}`);

    // 纯文本截断与补齐不变量
    const plain = visualTruncate(input, maxW);
    assert.ok(visualWidth(plain) <= maxW);
    assert.equal(visualWidth(visualPadEnd(plain, maxW)), maxW);
    assert.equal(visualWidth(visualPadStart(plain, maxW)), maxW);
    assert.equal(/[\t\n\v\f\r]/.test(oneLine(`${input}\n\t\rnext`)), false);
  }
});

test('属性[I2/I3]: fmtCompactNumber 不出现 1000K/1000M，formatCountdown 抗非有限值', () => {
  // 边界反例回归
  assert.equal(fmtCompactNumber(999_999), '1M');
  assert.equal(fmtCompactNumber(999_999_999), '1B');
  assert.equal(fmtCompactNumber(-999_999), '-1M');
  assert.equal(fmtCompactNumber(Number.POSITIVE_INFINITY), '0');
  assert.equal(fmtCompactNumber(Number.NaN), '0');
  assert.equal(formatCountdown(Number.POSITIVE_INFINITY), '');
  assert.equal(formatCountdown(Number.NaN), '');

  const rng = createRng(102);
  for (let trial = 0; trial < 300; trial++) {
    const exp = rng() * 11;
    const sign = rng() < 0.2 ? -1 : 1;
    const val = sign * Math.round(10 ** exp * (0.99 + rng() * 0.02));
    const formatted = fmtCompactNumber(val);
    assert.equal(/^-?1000(\.0+)?[KM]$/.test(formatted), false, `val=${val} -> ${formatted}`);
    assert.equal(formatted.includes('NaN') || formatted.includes('Infinity'), false);

    const sec = Math.floor(rng() * 1_000_000) - 5000;
    const cd = formatCountdown(sec);
    if (sec <= 0) assert.equal(cd, '');
    else assert.equal(cd.includes('NaN') || cd.includes('Infinity'), false);
  }
});

test('属性[I4]: redactSecrets 对随机明文、重叠密钥和内置凭据模式零泄露', () => {
  const rng = createRng(103);
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-';
  const randToken = len => Array.from({ length: len }, () => chars[Math.floor(rng() * chars.length)]).join('');

  for (let trial = 0; trial < 200; trial++) {
    const s1 = `tok_${randToken(12)}`;
    const s2 = `${s1}_ext_${randToken(6)}`; // 包含 s1 的超串，检验长串优先脱敏
    const sk = `sk-${randToken(16)}`;
    const bearer = `eyJ${randToken(20)}.${randToken(12)}`;
    const cookie = `val_${randToken(12)}`;
    const body = `err ${s2} and ${s1} key=${sk} Authorization: Bearer ${bearer} acw_tc=${cookie}; end`;

    const out = redactSecrets(body, [s1, s2]);
    for (const secret of [s1, s2, sk, bearer, cookie]) {
      assert.equal(out.includes(secret), false, `trial=${trial} 泄露了 ${secret} => ${out}`);
    }
  }
});

// ===========================================================================
// 2. 帧写入器不变量（缩到 0 行 + 数组别名 + 回放恢复模式 + 末列归零）
// ===========================================================================

test('属性[I5]: createFrameWriter 任意帧序列与虚拟终端网格逐行严格等价', () => {
  // 反例回归 1：非空帧缩到空帧 [] 必须擦净所有旧行（含第 0 行）且不越界擦除下方行
  {
    const vt = createVirtualTerminal();
    vt.rows.push('old0', 'old1', 'BELOW_BLOCK');
    const writer = createFrameWriter(vt.stream);
    writer.write(['ROW0', 'ROW1']);
    writer.write([]);
    assert.equal(vt.rows[0], '', '缩到 0 行时第 0 行必须被擦空');
    assert.equal(vt.rows[1], '', '缩到 0 行时第 1 行必须被擦空');
    assert.equal(vt.rows[2], 'BELOW_BLOCK', '不得越界擦除块下方原有终端内容');
    assert.equal(vt.cursor().row, 0);
  }

  // 反例回归 2：调用方原地修改传入数组后再次 write 不应误判为未变化
  {
    const vt = createVirtualTerminal();
    const writer = createFrameWriter(vt.stream);
    const buf = ['line-A', 'line-B'];
    writer.write(buf);
    buf[0] = 'line-A-mutated';
    writer.write(buf);
    assert.equal(vt.rows[0], 'line-A-mutated');
  }

  // 反例回归 3：模拟终端重连回放注入 ?7h/?25h 后，下一次脏帧必须立即恢复关折行与隐藏光标，
  // 且交替更新不同长度的行时底行光标列始终归零（不随行尾宽度左右横跳）
  {
    const vt = createVirtualTerminal();
    const writer = createFrameWriter(vt.stream);
    const bottom = '  合计  12.4K Token · 42 条消息 · $1.23';
    writer.write(['week-bar-52-chars', 'token-heading-much-wider-120-chars-line', bottom]);
    assert.equal(vt.wrapDisabled(), true);
    assert.equal(vt.cursorHidden(), true);
    assert.equal(vt.cursor().col, 0);

    // 模拟终端回放重置 DECAWM 和 DECTCEM
    vt.stream.write(`${ENABLE_WRAP}${SHOW_CURSOR}`);
    assert.equal(vt.wrapDisabled(), false);
    assert.equal(vt.cursorHidden(), false);

    writer.write(['week-bar-52-char2', 'token-heading-much-wider-120-chars-line', bottom]);
    assert.equal(vt.wrapDisabled(), true, '脏帧必须重新关闭自动折行');
    assert.equal(vt.cursorHidden(), true, '脏帧必须重新隐藏光标');
    assert.deepEqual(vt.cursor(), { row: 2, col: 0 }, '更新短行后底行光标列必须归零');

    writer.write(['week-bar-52-char2', 'token-heading-much-wider-120-chars-lin2', bottom]);
    assert.deepEqual(vt.cursor(), { row: 2, col: 0 }, '更新长行后底行光标列必须归零');

    writer.clear();
    assert.equal(vt.wrapDisabled(), false);
    assert.equal(vt.cursorHidden(), false);
  }

  // 随机 200 步帧序列性质测试
  const rng = createRng(201);
  const vt = createVirtualTerminal();
  const writer = createFrameWriter(vt.stream);
  let lastFrame = [];
  for (let step = 0; step < 200; step++) {
    const action = rng();
    if (action < 0.1) {
      writer.clear();
      lastFrame = [];
      assert.equal(vt.wrapDisabled(), false, `step=${step} clear 后必须恢复折行`);
      assert.equal(vt.cursorHidden(), false, `step=${step} clear 后必须恢复光标显示`);
      assert.equal(vt.cursor().row, 0);
      for (const r of vt.rows) assert.equal(r, '', `step=${step} clear 后应全空`);
      continue;
    }

    let next;
    if (action < 0.2) next = [];
    else if (action < 0.45 && lastFrame.length > 0) {
      // 只改 1~2 行，测增量重绘路径
      next = [...lastFrame];
      const idx = randInt(rng, 0, next.length - 1);
      next[idx] = `s${step}-r${idx}-${randInt(rng, 0, 99)}`;
    } else if (action < 0.55 && lastFrame.length > 0) {
      // 完全相同帧，测空写路径
      next = [...lastFrame];
    } else {
      const h = randInt(rng, 1, 12);
      next = Array.from({ length: h }, (_, i) => `f${step}-l${i}-${'x'.repeat(randInt(rng, 0, 8))}`);
    }

    writer.write(next);
    lastFrame = next;
    for (let r = 0; r < next.length; r++) {
      assert.equal(vt.rows[r], next[r], `step=${step} row=${r} 虚拟屏幕与期望不一致`);
    }
    for (let r = next.length; r < vt.rows.length; r++) {
      assert.equal(vt.rows[r], '', `step=${step} 多余残留行 row=${r}: ${JSON.stringify(vt.rows[r])}`);
    }
    assert.deepEqual(vt.cursor(), { row: Math.max(0, next.length - 1), col: 0 }, `step=${step} 帧末光标必须停在块尾第 0 列`);
    if (next.length > 0) {
      assert.equal(vt.wrapDisabled(), true, `step=${step} 绘制期间折行必须保持关闭`);
      assert.equal(vt.cursorHidden(), true, `step=${step} 绘制期间光标必须保持隐藏`);
    }
  }
  writer.clear();
  assert.equal(vt.wrapDisabled(), false);
  assert.equal(vt.cursorHidden(), false);
});

// ===========================================================================
// 3. YAML 往返 + 多账号保留 + Schema 原型键防御
// ===========================================================================

test('属性[I6/I7]: YAML 往返含 # / 引号 / 反斜杠 / 换行 / CRLF，且配置与表单抗原型链键名', t => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-usage-prop-yaml-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.yaml');

  // 反例回归：原型键名不得崩溃 validateForm，且 resolveConfig 必须显式跳过并提示而不被原型属性遮蔽
  for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf']) {
    const errs = validateForm({ providers: [{ name: 'custom-1', type: protoKey, enabled: true }] }, {});
    assert.ok(errs.length > 0, `validateForm 必须拒绝原型类型 ${protoKey}`);

    const warnings = [];
    const originalError = console.error;
    console.error = message => warnings.push(String(message));
    let resolved;
    try {
      resolved = resolveConfig({ providers: { [protoKey]: { enabled: true } } }, {});
    } finally {
      console.error = originalError;
    }
    assert.equal(Object.hasOwn(resolved.providers, protoKey), false, `resolveConfig 不得将 ${protoKey} 纳入有效 provider`);
    assert.ok(warnings.some(msg => msg.includes(protoKey)), `resolveConfig 必须告警未知键 ${protoKey}`);
  }

  // 随机往返测试（含 #、\"、\\、\n、\r 及 CRLF 换行）
  const rng = createRng(301);
  const specials = ['a', '1', ' ', '#', '"', '\\', '\n', '\r', ':', ';', '=', '中', 'true', 'false'];
  const randStr = () => Array.from({ length: randInt(rng, 0, 24) }, () => pick(rng, specials)).join('');

  for (let trial = 0; trial < 100; trial++) {
    const stored = {
      providers: {
        kimi: { enabled: rng() < 0.5, api_key: randStr() },
        glm: { enabled: rng() < 0.5, api_key: randStr(), cookie: randStr() },
        'kimi-2': { enabled: true, type: 'kimi', label: randStr(), api_key: randStr() },
      },
      watch: { quota_interval_sec: randInt(rng, 10, 300), token_interval_sec: randInt(rng, 60, 1800) },
      update: { auto: rng() < 0.5 },
    };

    saveStoredConfig(stored, file);
    if (trial % 2 === 1) {
      // 模拟 Windows CRLF 配置文件
      writeFileSync(file, readFileSync(file, 'utf8').replace(/\n/g, '\r\n'), 'utf8');
    }
    const loaded = loadStoredConfig(file);
    assert.deepEqual(loaded, stored, `trial=${trial} YAML 往返不一致`);

    // retainUnmanagedProviders 性质：始终保留所有非托管额外实例且不覆写已重建键
    const rebuilt = { kimi: { enabled: false, api_key: 'rebuilt' } };
    const retained = retainUnmanagedProviders(rebuilt, stored.providers);
    assert.deepEqual(retained['kimi-2'], stored.providers['kimi-2']);
    assert.equal(retained.kimi.api_key, 'rebuilt');

    // applyFormToStored 保留未知手写字段
    const withExtra = { providers: { kimi: { enabled: true, api_key: 'k', custom_flag: 'keep-me' } } };
    const applied = applyFormToStored(withExtra, {
      providers: [{ name: 'kimi', originalName: 'kimi', type: 'kimi', enabled: true, fields: { api_key: null } }],
    });
    assert.equal(applied.providers.kimi.custom_flag, 'keep-me');
    assert.equal(applied.providers.kimi.api_key, 'k');
  }
});

// ===========================================================================
// 4. SemVer 全序不变量
// ===========================================================================

test('属性[I8]: compareVersions 满足严格弱序且正确处理数字预发布段、多连字符和 +build', () => {
  // 反例回归
  assert.equal(compareVersions('0.3.10-beta.10', '0.3.10-beta.2'), 1);
  assert.equal(compareVersions('0.3.19+build.1', '0.3.18'), 1);
  assert.equal(compareVersions('0.3.19+build.1', '0.3.19+build.2'), 0);
  assert.equal(compareVersions('1.0.0-alpha-2', '1.0.0-alpha-1'), 1);
  assert.equal(isNewerVersion('0.3.10-beta.10', '0.3.10-beta.2'), true);

  const rng = createRng(401);
  const randVer = () => {
    const core = `${randInt(rng, 0, 5)}.${randInt(rng, 0, 12)}.${randInt(rng, 0, 20)}`;
    const pre = rng() < 0.45 ? `-${pick(rng, ['alpha', 'beta', 'rc'])}.${randInt(rng, 0, 15)}` : '';
    const build = rng() < 0.2 ? `+build.${randInt(rng, 1, 99)}` : '';
    return `${rng() < 0.2 ? 'v' : ''}${core}${pre}${build}`;
  };

  for (let trial = 0; trial < 400; trial++) {
    const a = randVer();
    const b = randVer();
    const c = randVer();
    // 自反性
    assert.equal(compareVersions(a, a), 0);
    // 反对称性
    const ab = compareVersions(a, b);
    const ba = compareVersions(b, a);
    assert.equal(ab, -ba, `反对称性破坏: (${a}, ${b}) -> ${ab}, ${ba}`);
    // 传递性
    const bc = compareVersions(b, c);
    const ac = compareVersions(a, c);
    if (ab <= 0 && bc <= 0) assert.ok(ac <= 0, `传递性破坏: ${a} <= ${b} <= ${c} 但 ac=${ac}`);
    if (ab >= 0 && bc >= 0) assert.ok(ac >= 0, `传递性破坏: ${a} >= ${b} >= ${c} 但 ac=${ac}`);
  }
});

// ===========================================================================
// 5. Watch 状态机 / 热重载并发竞争 / 异常安全
// ===========================================================================

test('属性[I9]: 热重载配置变更淘汰在飞旧请求，onChange 抛错不死锁 pending，事件环与脱敏守界', async () => {
  // 反例回归 1：热重载修改同一 provider 的配置后，旧配置在飞请求返回不能覆盖新状态
  {
    let resolveOld;
    const oldProvider = {
      name: 'Kimi', color: '',
      fetch: () => new Promise(r => { resolveOld = r; }),
    };
    const newProvider = {
      name: 'Kimi', color: '',
      fetch: async () => ({ meta: 'NEW', lines: [] }),
    };
    const watcher = createWatcher({
      entries: [{ name: 'kimi', type: 'kimi', provider: oldProvider, config: { api_key: 'old-key' } }],
      secrets: ['old-key'],
      quotaIntervalSec: 60, tokenIntervalSec: 900,
      fetchTokenUsage: async () => ({ entries: [] }),
    });
    const p1 = watcher.refreshQuota();
    watcher.updateEntries(
      [{ name: 'kimi', type: 'kimi', provider: newProvider, config: { api_key: 'new-key' } }],
      ['new-key'],
    );
    resolveOld({ meta: 'STALE', lines: [] });
    await p1;
    assert.equal(watcher.state.providers[0].result, null, '热重载改配置后旧在飞请求不得写入状态');
  }

  // 反例回归 2：onChange 偶发抛错时 pending 仍必须释放，后续轮次可继续刷新
  {
    let boom = true;
    const watcher = createWatcher({
      entries: [{ name: 'kimi', type: 'kimi', provider: { name: 'Kimi', color: '', fetch: async () => ({ lines: [] }) }, config: {} }],
      quotaIntervalSec: 60, tokenIntervalSec: 900,
      fetchTokenUsage: async () => ({ entries: [] }),
      onChange: () => { if (boom) { boom = false; throw new Error('render glitch'); } },
    });
    await assert.rejects(() => watcher.refreshQuota());
    assert.equal(watcher.state.quota.pending, false, 'refreshQuota 异常后必须释放 pending');
    await watcher.refreshQuota();
    assert.ok(watcher.state.providers[0].result !== null, '释放后下一轮刷新可正常完成');
  }

  // 事件环缓冲与脱敏属性
  const secret = 'sk-supersecret123456';
  const watcher = createWatcher({
    entries: [{
      name: 'kimi', type: 'kimi',
      provider: {
        name: 'Kimi', color: '',
        fetch: async () => { throw new Error(`failed with ${secret}`); },
      },
      config: { api_key: secret },
    }],
    secrets: [secret],
    quotaIntervalSec: 60, tokenIntervalSec: 900,
    fetchTokenUsage: async () => ({ entries: [] }),
  });
  await watcher.refreshQuota();
  assert.equal(watcher.state.providers[0].error.message.includes(secret), false, '错误状态不得泄露密钥');
  for (let i = 0; i < MAX_EVENTS + 4; i++) {
    pushEvent(watcher.state, `event ${i}`, 1_700_000_000_000 + i * 1000, 'info');
  }
  assert.equal(watcher.state.events.length, MAX_EVENTS);
});

// ===========================================================================
// 6. 看板渲染 / 对齐不变量
// ===========================================================================

test('属性[I1/渲染]: renderDashboard 在任意终端尺寸与多账号组合下零超宽、零超行', () => {
  const rng = createRng(601);
  const fakeP = (name, color = '\x1b[36m') => ({ name, color });

  for (let trial = 0; trial < 80; trial++) {
    const columns = randInt(rng, 24, 180);
    const rows = randInt(rng, 6, 45);
    const glmHasError = rng() < 0.5;
    const entries = [
      { name: 'kimi', type: 'kimi', label: 'Kimi A', provider: fakeP('Kimi') },
      { name: 'kimi-2', type: 'kimi', label: 'Kimi Long Account B', provider: fakeP('Kimi') },
      { name: 'glm', type: 'glm', label: 'GLM', provider: fakeP('GLM', '\x1b[34m') },
    ];
    const state = createInitialState(entries, 1_764_720_000_000);
    applyQuotaResult(state, 'kimi', {
      meta: 'pro',
      lines: [{ label: '周限额', used: 100, limit: 300, unit: '次', percent: 33.3, remaining: 200 }],
    }, 1_764_720_000_000);
    applyQuotaResult(state, 'kimi-2', {
      meta: 'personal',
      lines: [{ label: '周限额', used: 3, limit: 300, unit: '次', percent: 1.0, remaining: 297 }],
    }, 1_764_720_000_000);
    if (glmHasError) {
      applyQuotaError(state, 'glm', new Error('认证失败\n第二行报错信息\t含制表符'), 1_764_720_000_000);
    } else {
      applyQuotaResult(state, 'glm', {
        meta: 'Coding Pro',
        lines: [{ label: '月额度', used: 10, limit: 100, unit: ' 次', percent: 10, remaining: 90 }],
      }, 1_764_720_000_000);
    }

    const lines = renderDashboard(state, {
      columns, rows, now: 1_764_720_000_000,
    });

    assert.ok(lines.length <= rows - 1, `trial=${trial} rows=${rows} got ${lines.length} lines`);
    for (const line of lines) {
      assert.ok(visualWidth(line) <= columns - 1, `trial=${trial} cols=${columns} line width=${visualWidth(line)}`);
      assert.equal(/[\n\r\t]/.test(line), false, '帧行不得含换行或制表符');
    }

    // computeMetaWidths 性质：连续同 type 分组取最大宽度，单实例归 0
    const mw = computeMetaWidths(state.providers);
    assert.equal(mw[0], mw[1]);
    assert.equal(mw[0], visualWidth('Kimi Long Account B'));
    assert.equal(mw[2], 0);
  }
});

// ===========================================================================
// 7. 工作日进度 & 历史范围不变量（I11 / I12）
// ===========================================================================

test('属性[I11/I12]: weekProgress 全年随机时间满足单调/边界不变量，history applyKey 不破坏状态域', () => {
  const rng = createRng(701);
  for (let trial = 0; trial < 300; trial++) {
    // 2024–2028 随机时间戳
    const ts = Date.UTC(2024, 0, 1) + Math.floor(rng() * 4 * 365 * 86_400_000);
    const p = weekProgress(ts);
    assert.ok(p.fraction >= 0 && p.fraction <= 1);
    assert.equal(p.percent, Math.floor(p.fraction * 100));
    if (p.dayIndex >= 5) {
      assert.equal(p.isWeekend, true);
      assert.equal(p.percent, 100);
      assert.equal(p.remainingMs, 0);
    } else {
      assert.equal(p.isWeekend, false);
      assert.ok(p.percent >= 0 && p.percent <= 99);
      assert.ok(p.remainingMs > 0);
    }
    const cols = randInt(rng, 32, 160);
    const body = buildWeekBody({ columns: cols, now: ts });
    assert.ok(visualWidth(body) <= cols);
  }

  // history 反例回归：非法 range 键不得污染 history.range
  const h = createHistoryState({ days: [] });
  assert.equal(applyKey(h, 'range:not-a-range'), false);
  assert.ok(RANGES.includes(h.range));

  // 随机按键序列下 range 始终合法、cursor 始终越界安全、槽位连续且汇总守恒
  const keyChunks = ['\x1b[C', '\x1b[D', '\x1b[A', '\x1b[B', '\x1b', '1', '2', '3', '4', 'x'];
  const now = new Date(2026, 11, 3, 12, 0).getTime();
  for (let step = 0; step < 150; step++) {
    for (const k of parseKeys(pick(rng, keyChunks) + pick(rng, keyChunks))) {
      applyKey(h, k, now);
    }
    assert.ok(RANGES.includes(h.range));
    const slots = selectRange([], h.range, { now });
    assert.ok(slots.length >= 1);
    if (h.range === 'week') assert.equal(slots.length, 7);
    if (h.cursor !== null) {
      assert.ok(h.cursor >= 0 && h.cursor < slots.length, `cursor=${h.cursor} slots=${slots.length}`);
    }
    const sum = summarize(slots);
    assert.equal(sum.tokens, slots.reduce((s, x) => s + x.tokens, 0));
  }
});

// ===========================================================================
// 8. Web 分析聚合守恒 + CSV 注入防御 + 越界时间戳安全（I10）
// ===========================================================================

test('属性[I10]: 分析视图四维聚合守恒、CSV 抵御前导制表/回车公式注入、越界时间戳不崩', () => {
  // 反例回归 1：前导 \t / \r 公式注入必须加前缀单引号中和
  for (const payload of ['=1+1', '+CMD()', '-2+3', '@SUM(A1)', '\t=CMD()', '\r=1+1', '\t\r+1']) {
    const csv = analyticsSessionsToCsv([{
      lastActive: null, sessionId: 's1', title: payload, client: 'claude',
      workspace: null, models: ['m'], input: 0, output: 0, cacheRead: 0,
      cacheWrite: 0, reasoning: 0, messages: 0, cost: 0, durationMinutes: null,
    }]);
    const cell = csv.split('\n')[1].split(',')[2];
    assert.ok(cell.startsWith('"\''), `CSV 未中和危险载荷 ${JSON.stringify(payload)} => ${cell}`);
  }

  // 反例回归 2：有限但超出 Date 合法范围的时间戳（如 1e16）不得使 buildAnalyticsHours / normalizeAnalyticsReports 崩溃
  const normalized = normalizeAnalyticsReports({
    since: '2026-12-01', until: '2026-12-03',
    sessionReport: { entries: [{ sessionId: 's1', client: 'claude', model: 'm1', input: 100, output: 50 }] },
    rawSessions: [{ session_id: 's1', client: 'claude', created_at: 1e16, last_active: 1e16 }],
  });
  assert.equal(normalized.entries[0].lastActive, null);
  const hoursOut = buildAnalyticsHours([{
    sessionId: 's1', client: 'claude', model: 'm1',
    input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    messageCount: 1, cost: 0.5, lastActive: 1e16,
  }]);
  assert.equal(hoursOut.unattributedTokens, 150);

  // 随机数据四维守恒律验证
  const rng = createRng(801);
  const clients = ['claude', 'codex', 'cursor'];
  const models = ['opus', 'sonnet', 'gpt-5'];
  const workspaces = [null, { id: 'w1', label: 'alpha' }, { id: 'w2', label: 'beta' }];
  const baseDay = new Date(2026, 11, 1, 0, 0).getTime();

  for (let trial = 0; trial < 40; trial++) {
    const entries = Array.from({ length: randInt(rng, 1, 60) }, (_, i) => {
      const hasTime = rng() < 0.8;
      const lastActive = hasTime ? baseDay + randInt(rng, 0, 4 * 86_400_000 - 1) : null;
      return {
        sessionId: `s-${randInt(rng, 0, 12)}`,
        client: pick(rng, clients),
        model: pick(rng, models),
        provider: 'p',
        input: randInt(rng, 0, 10000),
        output: randInt(rng, 0, 5000),
        cacheRead: randInt(rng, 0, 20000),
        cacheWrite: randInt(rng, 0, 2000),
        reasoning: randInt(rng, 0, 1000),
        messageCount: randInt(rng, 1, 20),
        cost: Number((rng() * 5).toFixed(4)),
        workspace: pick(rng, workspaces),
        createdAt: lastActive ? lastActive - 60_000 : null,
        lastActive,
        durationMinutes: lastActive ? 1 : null,
        title: `T${i}`,
      };
    });

    const filtered = filterAnalyticsEntries({ entries }, {
      client: rng() < 0.5 ? 'all' : pick(rng, clients),
      workspace: rng() < 0.5 ? 'all' : pick(rng, ['unassigned', 'w1']),
      model: rng() < 0.5 ? 'all' : pick(rng, models),
    });
    const summary = summarizeAnalyticsEntries(filtered);
    const sessions = groupAnalyticsSessions(filtered);
    const trend = buildAnalyticsTrend(filtered, { since: '2026-12-01', until: '2026-12-03' });
    const hours = buildAnalyticsHours(filtered);
    const projects = buildProjectRows(filtered);
    const modelRows = buildModelRows(filtered);

    assert.equal(summary.sessionCount, sessions.length);
    assert.equal(sessions.reduce((s, x) => s + x.tokens, 0), summary.tokens);
    assert.equal(trend.days.reduce((s, x) => s + x.tokens, 0) + trend.unattributedTokens, summary.tokens);
    assert.equal(hours.hours.reduce((s, x) => s + x.tokens, 0) + hours.unattributedTokens, summary.tokens);
    assert.equal(projects.reduce((s, x) => s + x.tokens, 0), summary.tokens);
    assert.equal(modelRows.reduce((s, x) => s + x.tokens, 0), summary.tokens);
    // 未归属项目若存在必须排在最后
    const unassignedIdx = projects.findIndex(p => p.id === 'unassigned');
    if (unassignedIdx !== -1) assert.equal(unassignedIdx, projects.length - 1);
  }
});

// ===========================================================================
// 9. Grok 凭据解析与本地安装数据保留属性
// ===========================================================================

test('属性[Grok/Install]: parseGrokAuth 永不抛错且 OIDC 优先/刷新提示准确；installApp 随机树恒保运行数据', t => {
  const rng = createRng(901);
  for (let trial = 0; trial < 100; trial++) {
    const expired = rng() < 0.5;
    const hasRefresh = rng() < 0.5;
    const doc = {
      'https://accounts.x.ai/sign-in': { key: `legacy-${trial}` },
      'https://auth.x.ai::super': {
        key: `oidc-${trial}`,
        expires_at: new Date(Date.now() + (expired ? -60_000 : 3600_000)).toISOString(),
        ...(hasRefresh ? { refresh_token: `rt-${trial}` } : {}),
      },
    };
    const parsed = parseGrokAuth(JSON.stringify(doc));
    assert.equal(parsed.token, `oidc-${trial}`, 'OIDC 凭据必须优先于 legacy');
    if (expired) {
      assert.equal(parsed.status, 'expired');
      assert.equal(parsed.message.includes('无需重新登录'), hasRefresh);
    } else {
      assert.equal(parsed.status, 'valid');
    }
  }
  for (const garbage of ['', '{bad', '[]', 'null', '123', '{}']) {
    const res = parseGrokAuth(garbage);
    assert.equal(res.status, 'unusable');
    assert.equal(res.token, null);
  }

  // installApp 随机内容保留属性
  const root = mkdtempSync(join(tmpdir(), 'llm-usage-prop-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let trial = 0; trial < 10; trial++) {
    const src = join(root, `src-${trial}`);
    const app = join(root, `app-${trial}`);
    mkdirSync(join(src, 'src'), { recursive: true });
    mkdirSync(app, { recursive: true });
    writeFileSync(join(src, 'src/a.mjs'), `export const n = ${trial};`);
    writeFileSync(join(src, '.usage-history.json'), 'STALE');
    const hist = JSON.stringify({ trial, payload: `data-${randInt(rng, 0, 999999)}` });
    const upd = JSON.stringify({ trial, date: '2026-12-03' });
    writeFileSync(join(app, '.usage-history.json'), hist);
    writeFileSync(join(app, '.update-check.json'), upd);

    installApp({ sourceDir: src, appDir: app, log: () => {} });
    assert.equal(readFileSync(join(app, '.usage-history.json'), 'utf8'), hist);
    assert.equal(readFileSync(join(app, '.update-check.json'), 'utf8'), upd);
    assert.equal(existsSync(join(app, 'src/a.mjs')), true);
  }
});
