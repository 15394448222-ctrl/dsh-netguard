/**
 * test/probe.test.mjs — probe.mjs 单元测试（全部注入 fake，不依赖真实网络）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createProbe, formatErrorChain, DEFAULT_TARGETS, DEFAULT_TIMEOUT_MS } from '../src/host/probe.mjs';

/** 最小 fake socket：支持 write 后按预设脚本触发 data/end 事件 */
class FakeSocket extends EventEmitter {
  constructor(onWrite = null) {
    super();
    this.onWrite = onWrite;
    this.written = '';
    this.destroyed = false;
  }

  write(chunk) {
    this.written += String(chunk);
    const tasks = this.onWrite ? this.onWrite() : null;
    for (const task of tasks || []) {
      queueMicrotask(() => {
        if (!this.destroyed) task();
      });
    }
    return true;
  }

  destroy() {
    this.destroyed = true;
  }
}

/** 构造一套成功设备；chunks 为 HTTP 响应分片 */
function makeDevices({ chunks = ['HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n'] } = {}) {
  const calls = { dns: [], connect: [], tls: [] };
  const tcpSocket = new FakeSocket();
  const tlsSocket = new FakeSocket(() => chunks.map((chunk) => () => tlsSocket.emit('data', Buffer.from(chunk))));
  return {
    calls,
    tcpSocket,
    tlsSocket,
    dnsLookup: async (hostname) => {
      calls.dns.push(hostname);
      return { address: '203.0.113.5', family: 4 };
    },
    connect: async (opts) => {
      calls.connect.push(opts);
      return tcpSocket;
    },
    tlsConnect: async (opts) => {
      calls.tls.push(opts);
      return tlsSocket;
    },
  };
}

test('成功路径：DNS→TCP→TLS→HTTP 401，ok=true 且各阶段计时齐全', async () => {
  const devices = makeDevices();
  const probe = createProbe({ ...devices, timeoutMs: 2000 });
  const result = await probe();
  assert.equal(result.ok, true);
  assert.equal(result.phase, 'ok');
  assert.equal(result.status, 401);
  assert.equal(result.target, DEFAULT_TARGETS[0]);
  assert.equal(result.host, 'api.deepseek.com');
  assert.equal(result.ip, '203.0.113.5');
  assert.equal(typeof result.at, 'number');
  for (const key of ['dnsMs', 'connectMs', 'tlsMs', 'totalMs']) {
    assert.equal(typeof result[key], 'number', `${key} 应为数字`);
    assert.ok(result[key] >= 0, `${key} 应 >= 0`);
  }
  assert.equal(result.error, undefined);
  // 注入依赖收到正确参数
  assert.deepEqual(devices.calls.dns, ['api.deepseek.com']);
  assert.equal(devices.calls.connect[0].ip, '203.0.113.5');
  assert.equal(devices.calls.connect[0].port, 443);
  assert.equal(devices.calls.tls[0].servername, 'api.deepseek.com');
  assert.ok(devices.tlsSocket.written.startsWith('GET / HTTP/1.1\r\nHost: api.deepseek.com\r\n'));
});

test('HTTP 5xx 也算网络可达（ok=true）', async () => {
  const devices = makeDevices({ chunks: ['HTTP/1.1 503 Service Unavailable\r\n\r\n'] });
  const probe = createProbe({ ...devices, timeoutMs: 2000 });
  const result = await probe();
  assert.equal(result.ok, true);
  assert.equal(result.phase, 'ok');
  assert.equal(result.status, 503);
});

test('HTTP 状态行分片到达时能正确拼接解析', async () => {
  const devices = makeDevices({ chunks: ['HT', 'TP/1.1 20', '0 OK\r\n\r\n'] });
  const probe = createProbe({ ...devices, timeoutMs: 2000 });
  const result = await probe();
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
});

test('DNS 失败：ok=false、phase=dns、errorChain 含 ENOTFOUND，且不进入 TCP 阶段', async () => {
  const devices = makeDevices();
  const dnsError = Object.assign(new Error('getaddrinfo ENOTFOUND api.deepseek.com'), { code: 'ENOTFOUND' });
  const probe = createProbe({ ...devices, dnsLookup: async () => { throw dnsError; }, timeoutMs: 2000 });
  const result = await probe();
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'dns');
  assert.match(result.errorChain, /ENOTFOUND/);
  assert.equal(devices.calls.connect.length, 0);
});

test('TCP 连接失败：phase=connect，errorChain 保留 code + cause 链', async () => {
  const devices = makeDevices();
  const cause = Object.assign(new Error('connect ECONNREFUSED 203.0.113.5:443'), { code: 'ECONNREFUSED' });
  const connectError = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT', cause });
  const probe = createProbe({ ...devices, connect: async () => { throw connectError; }, timeoutMs: 2000 });
  const result = await probe();
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'connect');
  assert.equal(result.error, 'Connect Timeout Error');
  assert.match(result.errorChain, /UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error <- ECONNREFUSED: connect ECONNREFUSED/);
  assert.equal(result.status, undefined);
});

test('TLS 失败：phase=tls，并销毁已建立的 TCP socket', async () => {
  const devices = makeDevices();
  const tlsError = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' });
  const probe = createProbe({ ...devices, tlsConnect: async () => { throw tlsError; }, timeoutMs: 2000 });
  const result = await probe();
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'tls');
  assert.match(result.errorChain, /CERT_HAS_EXPIRED/);
  assert.equal(devices.tcpSocket.destroyed, true);
});

test('HTTP 阶段连接被关闭且无状态行：ok=false、phase=http', async () => {
  const devices = makeDevices();
  const tcpSocket = new FakeSocket();
  const tlsSocket = new FakeSocket(() => [() => tlsSocket.emit('end')]);
  const probe = createProbe({
    dnsLookup: devices.dnsLookup,
    connect: async () => tcpSocket,
    tlsConnect: async () => tlsSocket,
    timeoutMs: 2000,
  });
  const result = await probe();
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'http');
  assert.match(result.errorChain, /ECONNRESET/);
});

test('DNS 阶段超时：迅速返回且 totalMs 不超过 timeoutMs + 1s', async () => {
  const devices = makeDevices();
  const probe = createProbe({
    ...devices,
    dnsLookup: () => new Promise(() => {}),
    timeoutMs: 120,
  });
  const started = Date.now();
  const result = await probe();
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'dns');
  assert.match(result.errorChain, /PROBE_TIMEOUT/);
  assert.ok(result.totalMs < 120 + 1000, `totalMs=${result.totalMs} 应受预算约束`);
  assert.ok(elapsed < 1200, `实际耗时 ${elapsed}ms 应很快返回`);
});

test('TLS 阶段超时：不超过整体预算，且不悬挂', async () => {
  const devices = makeDevices();
  const probe = createProbe({
    ...devices,
    tlsConnect: () => new Promise(() => {}),
    timeoutMs: 150,
  });
  const result = await probe();
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'tls');
  assert.match(result.errorChain, /PROBE_TIMEOUT/);
  assert.ok(result.totalMs < 150 + 1000);
  assert.equal(devices.tcpSocket.destroyed, true);
});

test('HTTP 阶段超时：phase=http', async () => {
  const devices = makeDevices();
  const tlsSocket = new FakeSocket(() => []);
  const probe = createProbe({
    dnsLookup: devices.dnsLookup,
    connect: async () => devices.tcpSocket,
    tlsConnect: async () => tlsSocket,
    timeoutMs: 120,
  });
  const result = await probe();
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'http');
  assert.match(result.errorChain, /PROBE_TIMEOUT/);
});

test('targets：默认使用第一个目标，也支持 probe(target) 覆盖与 probe.targets 暴露', async () => {
  const targets = ['https://a.example.com/health', 'https://b.example.com/health'];
  const first = makeDevices();
  const probe = createProbe({ targets, ...first, timeoutMs: 300 });
  assert.deepEqual(probe.targets, targets);
  const result = await probe();
  assert.equal(result.target, targets[0]);
  assert.equal(result.host, 'a.example.com');
  assert.equal(first.calls.dns[0], 'a.example.com');
  const second = makeDevices();
  const overrideProbe = createProbe({ targets, ...second, timeoutMs: 300 });
  const override = await overrideProbe('https://c.example.com/x');
  assert.equal(override.target, 'https://c.example.com/x');
  assert.equal(override.host, 'c.example.com');
  assert.equal(second.calls.connect[0].port, 443);
});

test('非 https 目标跳过 TLS 阶段（tlsMs=0）', async () => {
  const tcpSocket = new FakeSocket(() => [
    () => tcpSocket.emit('data', Buffer.from('HTTP/1.1 204 No Content\r\n\r\n')),
  ]);
  const probe = createProbe({
    dnsLookup: async () => '203.0.113.9',
    connect: async () => tcpSocket,
    tlsConnect: async () => {
      throw new Error('不应被调用');
    },
    timeoutMs: 2000,
  });
  const result = await probe('http://example.com/ping');
  assert.equal(result.ok, true);
  assert.equal(result.tlsMs, 0);
  assert.equal(result.status, 204);
});

test('非法目标：返回结构化失败而非抛错', async () => {
  const devices = makeDevices();
  const probe = createProbe({ ...devices, timeoutMs: 2000 });
  const result = await probe('not a url');
  assert.equal(result.ok, false);
  assert.match(result.errorChain, /PROBE_INVALID_TARGET/);
  assert.equal(devices.calls.dns.length, 0);
});

test('now 注入：at/totalMs 基于注入时钟', async () => {
  const devices = makeDevices();
  const probe = createProbe({ ...devices, now: () => 1700000000000, timeoutMs: 2000 });
  const result = await probe();
  assert.equal(result.at, 1700000000000);
  assert.equal(result.ok, true);
  assert.equal(result.totalMs, 0);
});

test('formatErrorChain：拍平多层 cause 并跳过环', () => {
  const root = new Error('connect ECONNREFUSED 1.2.3.4:443');
  root.code = 'ECONNREFUSED';
  const mid = new Error('Connect Timeout Error', { cause: root });
  mid.code = 'UND_ERR_CONNECT_TIMEOUT';
  const top = new Error('fetch failed', { cause: mid });
  const text = formatErrorChain(top);
  assert.match(text, /UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error/);
  assert.match(text, /ECONNREFUSED: connect ECONNREFUSED/);
  assert.ok(text.indexOf('fetch failed') === 0, '顶层错误应在最前');
  // 环引用不应死循环
  const loop = new Error('loop');
  loop.cause = loop;
  assert.equal(formatErrorChain(loop), 'loop');
});

test('默认常量：DEFAULT_TARGETS 含 api.deepseek.com，DEFAULT_TIMEOUT_MS 为 4000', () => {
  assert.ok(DEFAULT_TARGETS[0].includes('api.deepseek.com'));
  assert.equal(DEFAULT_TIMEOUT_MS, 4000);
});
