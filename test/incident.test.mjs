/**
 * test/incident.test.mjs — incident.mjs 单元测试（真实 fs + 临时目录，时钟注入）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createIncidentStore } from '../src/host/incident.mjs';

const T0 = Date.UTC(2026, 10, 16, 2, 5, 12); // 2026-11-16T02:05:12Z（本地 10:05:12 +08）

/** 生成一份假现场数据 */
function makePayload(overrides = {}) {
  const probes = Array.from({ length: 5 }, (_, index) => ({
    ok: false,
    phase: 'connect',
    dnsMs: 10 + index,
    connectMs: 4000,
    tlsMs: 0,
    totalMs: 4010 + index,
    at: T0 - 3000 + index * 100,
    target: 'https://api.deepseek.com/',
    host: 'api.deepseek.com',
    error: '探测超时（4000ms，阶段 connect）',
    errorChain: 'PROBE_TIMEOUT: 探测超时（4000ms，阶段 connect）',
  }));
  const diagnostics = {
    at: T0,
    vpn: {
      services: [
        { name: 'Tailscale', status: 'Connected', kind: 'IPSec', isTailscale: true },
        { name: 'Free VPN', status: 'Connected', kind: 'VPN:org.freevpn.vpn', isTailscale: false },
      ],
      nonTailscaleConnected: true,
    },
    proxy: { enabled: false, raw: '<dictionary> {\n  FTPPassive : 1\n}\n' },
    route: { gateway: '172.20.10.1', interface: 'en0' },
    interfaces: [{ name: 'en0', ipv4: ['172.20.10.11'], ipv6: ['240e:473::1'], up: true }],
    wifi: { ssid: 'iPhone (3)', rssi: -82, channel: '6 (2GHz, 20MHz)', available: true },
    findings: [{ code: 'vpn_non_tailscale_connected', severity: 'critical', message: 'Free VPN 处于连接状态' }],
    suggestions: ['先手动断开非 Tailscale 的 VPN（例如 Free VPN）再重试。'],
  };
  return {
    trigger: 'DeepSeek Messages transport failed（TRANSPORT，5 次重试耗尽）',
    sessions: ['安装ChatGPT并学习使用Codex'],
    probes,
    diagnostics,
    details: { retries: 5, error: 'DeepSeek Messages transport failed' },
    ...overrides,
  };
}

/** 建临时目录 */
async function makeTmpDir() {
  return mkdtemp(path.join(os.tmpdir(), 'dsh-network-guard-test-'));
}

test('begin：创建目录与 snapshot.json，包含触发原因/探测/环境信息', async () => {
  const dir = await makeTmpDir();
  const store = createIncidentStore({ dir, now: () => T0 });
  try {
    const incidentId = await store.begin(makePayload());
    assert.equal(incidentId, '2026-11-16T02-05-12-000Z');
    assert.equal(store.dir, dir);
    const incidentDir = path.join(dir, 'incidents', incidentId);
    const snapshot = JSON.parse(await readFile(path.join(incidentDir, 'snapshot.json'), 'utf8'));
    assert.equal(snapshot.id, incidentId);
    assert.equal(snapshot.at, T0);
    assert.equal(snapshot.trigger, makePayload().trigger);
    assert.equal(snapshot.probes.length, 5);
    assert.equal(snapshot.probes[0].phase, 'connect');
    assert.equal(snapshot.diagnostics.findings[0].code, 'vpn_non_tailscale_connected');
    assert.deepEqual(snapshot.sessions, ['安装ChatGPT并学习使用Codex']);
    assert.deepEqual(snapshot.details, { retries: 5, error: 'DeepSeek Messages transport failed' });
    assert.equal(snapshot.environment.platform, process.platform);
    assert.equal(snapshot.environment.node, process.versions.node);
    assert.match(snapshot.startedAt, /^2026-11-16T02:05:12/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('begin：probes 只保留最近 20 条', async () => {
  const dir = await makeTmpDir();
  const store = createIncidentStore({ dir, now: () => T0 });
  try {
    const probes = Array.from({ length: 25 }, (_, index) => ({ ok: false, at: T0 + index, phase: 'connect' }));
    const incidentId = await store.begin(makePayload({ probes }));
    const snapshot = JSON.parse(
      await readFile(path.join(dir, 'incidents', incidentId, 'snapshot.json'), 'utf8'),
    );
    assert.equal(snapshot.probes.length, 20);
    assert.equal(snapshot.probes[19].at, T0 + 24);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rate limit：60s 内重复 begin 返回同一 ID，超过 60s 才新建', async () => {
  const dir = await makeTmpDir();
  let fakeNow = T0;
  const store = createIncidentStore({ dir, now: () => fakeNow });
  try {
    const first = await store.begin(makePayload());
    const second = await store.begin(makePayload({ trigger: '重复触发' }));
    assert.equal(second, first, '60s 内应复用同一事故');

    fakeNow = T0 + 30_000;
    assert.equal(await store.begin(makePayload()), first);

    fakeNow = T0 + 61_000;
    const third = await store.begin(makePayload());
    assert.notEqual(third, first, '超过 60s 应新建事故');
    const dirs = await readdir(path.join(dir, 'incidents'));
    assert.deepEqual(dirs.sort(), [first, third].sort());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('begin：目录被外部清理后即使未超 60s 也会重建', async () => {
  const dir = await makeTmpDir();
  let fakeNow = T0;
  const store = createIncidentStore({ dir, now: () => fakeNow });
  try {
    const first = await store.begin(makePayload());
    await rm(path.join(dir, 'incidents', first), { recursive: true, force: true });
    fakeNow = T0 + 5_000;
    const second = await store.begin(makePayload());
    assert.notEqual(second, first);
    await readFile(path.join(dir, 'incidents', second, 'snapshot.json'), 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('note + finish：生成中文诊断报告、notes.jsonl 与 incidents.jsonl 摘要', async () => {
  const dir = await makeTmpDir();
  let fakeNow = T0;
  const store = createIncidentStore({ dir, now: () => fakeNow });
  try {
    const incidentId = await store.begin(makePayload());
    fakeNow = T0 + 2_000;
    assert.equal(await store.note(incidentId, '自动取证完成：scutil/route/ifconfig 均为只读查询'), true);
    fakeNow = T0 + 8_000;
    const finished = await store.finish(incidentId, {
      recoveredAt: T0 + 8_000,
      durationMs: 8_000,
      outcome: 'recovered',
    });
    assert.equal(finished.ok, true);
    assert.ok(finished.reportPath.endsWith('诊断报告.md'));

    const report = await readFile(finished.reportPath, 'utf8');
    for (const heading of ['## 摘要', '## 触发原因', '## 时间线', '## 探测证据', '## 环境证据', '## 结论与建议', '## 下一步']) {
      assert.ok(report.includes(heading), `报告缺少 ${heading}`);
    }
    assert.match(report, /# DSH 网络守护 · 诊断报告/);
    assert.match(report, /已恢复（网络重新可用）/);
    assert.match(report, /8\.0 秒/);
    assert.match(report, /Free VPN/);
    assert.match(report, /vpn_non_tailscale_connected/);
    assert.match(report, /自动取证完成/);
    assert.match(report, /TRANSPORT/);

    const notes = (await readFile(path.join(dir, 'incidents', incidentId, 'notes.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(notes.length, 1);
    assert.equal(notes[0].text, '自动取证完成：scutil/route/ifconfig 均为只读查询');

    const summaryLines = (await readFile(path.join(dir, 'incidents.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean);
    assert.equal(summaryLines.length, 1);
    const summary = JSON.parse(summaryLines[0]);
    assert.equal(summary.id, incidentId);
    assert.equal(summary.recovered, true);
    assert.equal(summary.durationMs, 8_000);
    assert.deepEqual(summary.findings, ['vpn_non_tailscale_connected']);
    assert.match(summary.startedAt, /^2026-11-16T02:05:12/);

    // 原子写不应残留 .tmp 文件
    const files = await readdir(path.join(dir, 'incidents', incidentId));
    assert.ok(files.every((name) => !name.endsWith('.tmp')), `不应残留 tmp：${files.join(',')}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finish：未恢复结果写入摘要并在报告中体现', async () => {
  const dir = await makeTmpDir();
  const store = createIncidentStore({ dir, now: () => T0 });
  try {
    const incidentId = await store.begin(makePayload());
    const finished = await store.finish(incidentId, { durationMs: 5_000, outcome: 'unrecovered' });
    assert.equal(finished.ok, true);
    assert.equal(finished.summary.recovered, false);
    const report = await readFile(finished.reportPath, 'utf8');
    assert.match(report, /未恢复/);
    const summary = JSON.parse((await readFile(path.join(dir, 'incidents.jsonl'), 'utf8')).trim());
    assert.equal(summary.recovered, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finish：未知事故返回 {ok:false} 而不抛错', async () => {
  const dir = await makeTmpDir();
  const store = createIncidentStore({ dir, now: () => T0 });
  try {
    const finished = await store.finish('2026-01-01T00-00-00-000Z', { outcome: 'recovered' });
    assert.equal(finished.ok, false);
    assert.match(finished.error, /事故不存在/);
    assert.equal(await store.note('2026-01-01T00-00-00-000Z', 'x'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fs 写入失败：仅记录日志并返回 false，绝不抛致命错误', async () => {
  const dir = await makeTmpDir();
  const failures = () => Promise.reject(new Error('EACCES: permission denied'));
  const brokenFs = {
    stat: failures,
    mkdir: failures,
    writeFile: failures,
    rename: failures,
    readFile: failures,
    unlink: failures,
  };
  const logs = [];
  const store = createIncidentStore({ dir, now: () => T0, fs: brokenFs, log: (msg) => logs.push(msg) });
  try {
    const incidentId = await store.begin(makePayload());
    assert.equal(typeof incidentId, 'string');
    assert.ok(incidentId.length > 0);
    assert.ok(logs.some((msg) => msg.includes('写入失败')), '应回调 log');
    assert.equal(await store.note(incidentId, '写不进去的笔记'), false);
    const finished = await store.finish(incidentId, { durationMs: 1000, outcome: 'recovered' });
    assert.equal(finished.ok, false);
    assert.equal(finished.reportPath, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('进程重启后 finish：从磁盘 snapshot.json 恢复并生成报告', async () => {
  const dir = await makeTmpDir();
  const firstStore = createIncidentStore({ dir, now: () => T0 });
  const incidentId = await firstStore.begin(makePayload());
  try {
    // 用新实例模拟进程重启（内存状态丢失）
    const secondStore = createIncidentStore({ dir, now: () => T0 + 6_000 });
    const finished = await secondStore.finish(incidentId, { recoveredAt: T0 + 6_000, outcome: 'recovered' });
    assert.equal(finished.ok, true);
    const report = await readFile(finished.reportPath, 'utf8');
    assert.match(report, /Free VPN/);
    assert.match(report, /已恢复/);
    await readFile(path.join(dir, 'incidents.jsonl'), 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('updateSnapshot：异步补采 diagnostics 后写回快照，报告包含环境证据', async () => {
  const dir = await makeTmpDir();
  const store = createIncidentStore({ dir, now: () => T0 });
  try {
    const payload = makePayload({ diagnostics: null });
    const incidentId = await store.begin(payload);
    const snapshotBefore = JSON.parse(
      await readFile(path.join(dir, 'incidents', incidentId, 'snapshot.json'), 'utf8'),
    );
    assert.equal(snapshotBefore.diagnostics, null);

    const diagnostics = makePayload().diagnostics;
    assert.equal(await store.updateSnapshot(incidentId, { diagnostics }), true);
    const snapshotAfter = JSON.parse(
      await readFile(path.join(dir, 'incidents', incidentId, 'snapshot.json'), 'utf8'),
    );
    assert.equal(snapshotAfter.diagnostics.findings[0].code, 'vpn_non_tailscale_connected');
    assert.equal(typeof snapshotAfter.updatedAt, 'number');

    const finished = await store.finish(incidentId, { durationMs: 3_000, outcome: 'recovered' });
    assert.equal(finished.ok, true);
    const report = await readFile(finished.reportPath, 'utf8');
    assert.match(report, /Free VPN：Connected/);
    assert.match(report, /gateway：172\.20\.10\.1/);

    // 未知事故不抛错
    assert.equal(await store.updateSnapshot('missing-id', { diagnostics }), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
