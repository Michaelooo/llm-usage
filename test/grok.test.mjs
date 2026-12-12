import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import grok, { parseGrokAuth, parseBillingResponse } from '../src/providers/grok.mjs';

const NOW = 1_750_000_000;

// ── protobuf 构造辅助（与响应解析的启发式约定一一对应）──

function varint(value) {
  const out = [];
  let v = BigInt(value);
  for (;;) {
    const byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v === 0n) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

function fieldVarint(number, value) {
  return [...varint(number << 3), ...varint(value)];
}

function fieldFloat(number, value) {
  const bits = new DataView(new ArrayBuffer(4));
  bits.setFloat32(0, value, true);
  return [...varint((number << 3) | 5), ...new Uint8Array(bits.buffer)];
}

function fieldMessage(number, payload) {
  return [...varint((number << 3) | 2), ...varint(payload.length), ...payload];
}

function grpcWebFrame(flags, payload) {
  const length = payload.length;
  return new Uint8Array([flags, length >> 24, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff, ...payload]);
}

// ── 凭据解析 ──────────────────────────────────────────────

test('auth.json 优先 SuperGrok 的 OIDC 条目', () => {
  const { token, status } = parseGrokAuth(JSON.stringify({
    'https://accounts.x.ai/sign-in': { key: 'legacy-token' },
    'https://auth.x.ai::client-id': { key: 'oidc-token' },
  }));
  assert.equal(token, 'oidc-token');
  assert.equal(status, 'valid');
});

test('残缺的 OIDC 条目不遮蔽健康的 legacy 条目', () => {
  const { token } = parseGrokAuth(JSON.stringify({
    'https://auth.x.ai::client-id': { key: '' },
    'https://accounts.x.ai/sign-in': { key: 'legacy-token' },
  }));
  assert.equal(token, 'legacy-token');
});

test('过期且无 refresh_token 的条目报过期并给出登录引导', () => {
  const { token, status, message } = parseGrokAuth(JSON.stringify({
    'https://auth.x.ai::client-id': { key: 'token', expires_at: '2020-01-01T00:00:00.000Z' },
  }));
  assert.equal(token, 'token');
  assert.equal(status, 'expired');
  assert.match(message, /grok login/);
});

test('过期但仍有 refresh_token 时提示运行 CLI 刷新', () => {
  const { status, message } = parseGrokAuth(JSON.stringify({
    'https://auth.x.ai::client-id': {
      key: 'token',
      expires_at: '2020-01-01T00:00:00.000Z',
      refresh_token: 'rt',
    },
  }));
  assert.equal(status, 'expired');
  assert.match(message, /运行一次 grok.*无需重新登录/);
});

test('无可凭据条目或坏 JSON 均报不可用', () => {
  assert.equal(parseGrokAuth('{"other": {"key": "x"}}').token, null);
  assert.equal(parseGrokAuth('not json').status, 'unusable');
});

// ── 响应解析 ──────────────────────────────────────────────

test('从 gRPC-web 帧中解析百分比与重置时间', () => {
  const resetTs = NOW + 30 * 86_400;
  const inner = [...fieldFloat(1, 37.5), ...fieldMessage(5, fieldVarint(1, resetTs))];
  const data = grpcWebFrame(0, fieldMessage(1, inner));

  const snapshot = parseBillingResponse(data, NOW);
  assert.equal(snapshot.usedPercent, 37.5);
  assert.equal(snapshot.resetsAt, resetTs);
});

test('无帧头的裸 protobuf 也能解析', () => {
  const snapshot = parseBillingResponse(new Uint8Array(fieldMessage(1, fieldFloat(1, 12.0))), NOW);
  assert.equal(snapshot.usedPercent, 12.0);
  assert.equal(snapshot.resetsAt, undefined);
});

test('深层的百分比候选不覆盖浅层', () => {
  const inner = [...fieldMessage(2, fieldFloat(1, 99.0)), ...fieldFloat(1, 25.0)];
  const snapshot = parseBillingResponse(grpcWebFrame(0, fieldMessage(1, inner)), NOW);
  assert.equal(snapshot.usedPercent, 25.0);
});

test('零用量特判：proto3 省略 0 值字段时按 0% 处理', () => {
  const resetTs = NOW + 7 * 86_400;
  const inner = [...fieldMessage(5, fieldVarint(1, resetTs)), ...fieldMessage(6, fieldVarint(1, 3))];
  const snapshot = parseBillingResponse(grpcWebFrame(0, fieldMessage(1, inner)), NOW);
  assert.equal(snapshot.usedPercent, 0);
  assert.equal(snapshot.resetsAt, resetTs);
});

test('没有百分比也没有周期标记时是解析错误', () => {
  assert.throws(
    () => parseBillingResponse(grpcWebFrame(0, fieldMessage(1, fieldVarint(7, 42))), NOW),
    /无法从 Grok 额度响应中识别/,
  );
});

test('trailer 帧不进载荷，grpc-status 非 0 分类报错', () => {
  const ok = grpcWebFrame(0, fieldMessage(1, fieldFloat(1, 50.0)));
  const withTrailer = new Uint8Array([...ok, ...grpcWebFrame(0x80, [...Buffer.from('grpc-status: 0')])]);
  assert.equal(parseBillingResponse(withTrailer, NOW).usedPercent, 50.0);

  const auth = new Uint8Array([...ok, ...grpcWebFrame(0x80, [...Buffer.from('grpc-status: 16')])]);
  assert.throws(() => parseBillingResponse(auth, NOW), /grok login/);

  const team = new Uint8Array([
    ...grpcWebFrame(0x80, [...Buffer.from('grpc-status: 9\r\ngrpc-message: no%20personal%20team')]),
  ]);
  assert.throws(() => parseBillingResponse(team, NOW), /团队账号/);
});

// ── provider 集成 ─────────────────────────────────────────

function stubBilling(payload) {
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
  });
}

test('无登录文件时给出 grok login 引导', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grok-noauth-'));
  try {
    await assert.rejects(
      grok.fetch({ auth_path: join(dir, 'auth.json') }),
      /grok login/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('读取登录态并输出百分比额度行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grok-ok-'));
  try {
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({
      'https://auth.x.ai::cid': { key: 'oidc-token' },
    }));
    const resetTs = NOW + 7 * 86_400;
    const inner = [...fieldFloat(1, 62.5), ...fieldMessage(5, fieldVarint(1, resetTs))];
    const payload = grpcWebFrame(0, fieldMessage(1, inner));

    const result = await grok.fetch(
      { auth_path: join(dir, 'auth.json') },
      { fetchImpl: stubBilling(payload), now: () => NOW * 1000 },
    );

    assert.equal(result.lines.length, 1);
    const line = result.lines[0];
    assert.equal(line.label, '周额度'); // 重置 7 天后 → 周窗口
    assert.equal(line.percent, 62.5);
    assert.equal(line.remaining, 37.5);
    assert.equal(line.unit, '%');
    assert.equal(line.resetTime, resetTs * 1000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const authRejections = [
  ['HTTP 401', async () => ({
    ok: false,
    status: 401,
    headers: { get: () => null },
    arrayBuffer: async () => new ArrayBuffer(0),
  })],
  ['响应头 gRPC 16', async () => ({
    ok: true,
    status: 200,
    headers: { get: name => name === 'grpc-status' ? '16' : null },
    arrayBuffer: async () => new ArrayBuffer(0),
  })],
  ['trailer gRPC 16', stubBilling(grpcWebFrame(0x80, [...Buffer.from('grpc-status: 16')]))],
];

for (const [path, fetchImpl] of authRejections) {
  test(`过期且有 refresh_token 时，${path} 提示运行 CLI 刷新`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grok-refreshable-'));
    try {
      writeFileSync(join(dir, 'auth.json'), JSON.stringify({
        'https://auth.x.ai::cid': {
          key: 'expired-token',
          expires_at: '2020-01-01T00:00:00.000Z',
          refresh_token: 'rt',
        },
      }));
      await assert.rejects(
        grok.fetch({ auth_path: join(dir, 'auth.json') }, { fetchImpl }),
        /运行一次 grok.*无需重新登录/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('本地过期但接口成功时仍返回额度', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grok-expired-ok-'));
  try {
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({
      'https://auth.x.ai::cid': {
        key: 'locally-expired-token',
        expires_at: '2020-01-01T00:00:00.000Z',
        refresh_token: 'rt',
      },
    }));
    const payload = grpcWebFrame(0, fieldMessage(1, fieldFloat(1, 12.5)));
    const result = await grok.fetch(
      { auth_path: join(dir, 'auth.json') },
      { fetchImpl: stubBilling(payload), now: () => NOW * 1000 },
    );
    assert.equal(result.lines[0].percent, 12.5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('本地过期时非认证解析错误不被过期提示覆盖', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grok-expired-parse-error-'));
  try {
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({
      'https://auth.x.ai::cid': {
        key: 'locally-expired-token',
        expires_at: '2020-01-01T00:00:00.000Z',
        refresh_token: 'rt',
      },
    }));
    await assert.rejects(
      grok.fetch(
        { auth_path: join(dir, 'auth.json') },
        { fetchImpl: stubBilling(new Uint8Array()) },
      ),
      /Grok 额度响应中没有可解析的数据/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 401 提示重新登录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grok-401-'));
  try {
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({
      'https://auth.x.ai::cid': { key: 'oidc-token' },
    }));
    await assert.rejects(
      grok.fetch(
        { auth_path: join(dir, 'auth.json') },
        { fetchImpl: async () => ({ ok: false, status: 401, headers: { get: () => null } }) },
      ),
      /grok login/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
