#!/usr/bin/env node
/**
 * cli.mjs — dsh-network-guard 宿主端手动调试入口。
 *
 * 用法：
 *   node src/host/cli.mjs doctor        真实探测 2 次（间隔 500ms）+ 只读取证，输出 JSON（含 verdict）
 *   node src/host/cli.mjs probe         只做一次真实探测，输出 JSON
 *   node src/host/cli.mjs incident-demo 在临时目录生成一份假事故报告，用于人工查看报告样式
 *
 * 说明：doctor/incident-demo 均为只读操作，不会连接/断开 VPN，也不会修改任何网络设置。
 */

import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createProbe, DEFAULT_TARGETS } from './probe.mjs';
import { collectDiagnostics } from './diagnostics.mjs';
import { createIncidentStore } from './incident.mjs';

/** 打印用法 */
function printUsage() {
  process.stdout.write(
    [
      'dsh-network-guard doctor CLI',
      '',
      '用法：',
      '  node src/host/cli.mjs doctor         2 次真实探测（间隔 500ms）+ 环境取证，输出 JSON',
      '  node src/host/cli.mjs probe          单次真实探测，输出 JSON',
      '  node src/host/cli.mjs incident-demo  生成假事故报告到临时目录并打印',
      '',
    ].join('\n'),
  );
}

/**
 * 根据探测与环境取证结果判定网络状态。
 * @param {object[]} probes 探测结果
 * @param {object|null} diagnostics 环境快照
 * @returns {'online'|'degraded'|'offline'} 判定
 */
export function decideVerdict(probes, diagnostics) {
  const okCount = probes.filter((probe) => probe && probe.ok).length;
  const hasCritical = Boolean(diagnostics?.findings?.some((finding) => finding.severity === 'critical'));
  if (okCount === probes.length && probes.length > 0) return hasCritical ? 'degraded' : 'online';
  if (okCount > 0) return 'degraded';
  return 'offline';
}

/** doctor：并发跑 2 次探测（间隔 500ms）+ 环境取证 */
async function doctor() {
  const startedAt = Date.now();
  const probe = createProbe({ timeoutMs: 4000 });
  const firstProbe = probe();
  const secondProbe = new Promise((resolve) => {
    setTimeout(() => resolve(probe()), 500);
  });
  const [first, second, diagnostics] = await Promise.all([firstProbe, secondProbe, collectDiagnostics({ timeoutMs: 3000 })]);
  const probes = [first, second];
  const output = {
    at: new Date().toISOString(),
    verdict: decideVerdict(probes, diagnostics),
    target: DEFAULT_TARGETS[0],
    durationMs: Date.now() - startedAt,
    probes,
    diagnostics,
  };
  return output;
}

/** 单次探测 */
async function probeOnce() {
  const startedAt = Date.now();
  const probe = createProbe({ timeoutMs: 4000 });
  const result = await probe();
  return { at: new Date().toISOString(), verdict: result.ok ? 'online' : 'offline', durationMs: Date.now() - startedAt, probes: [result] };
}

/** incident-demo：生成一份假事故到临时目录，打印报告便于人工检查排版 */
async function incidentDemo() {
  const now = Date.now();
  const dir = path.join(os.tmpdir(), `dsh-network-guard-demo-${process.pid}-${now}`);
  let demoNow = now;
  const store = createIncidentStore({ dir, now: () => demoNow });
  const diagnostics = {
    at: now,
    vpn: {
      services: [
        { name: 'Tailscale', status: 'Connected', kind: 'IPSec', isTailscale: true },
        { name: 'Free VPN', status: 'Connected', kind: 'VPN:org.freevpn.vpn', isTailscale: false },
      ],
      nonTailscaleConnected: true,
    },
    proxy: { enabled: false, raw: '<dictionary> {\n  FTPPassive : 1\n}\n' },
    route: { gateway: '172.20.10.1', interface: 'en0' },
    interfaces: [
      { name: 'en0', ipv4: ['172.20.10.11'], ipv6: ['240e:473::1'], up: true },
      { name: 'utun4', ipv4: [], ipv6: ['fe80::1'], up: true },
    ],
    wifi: { ssid: 'iPhone (3)', rssi: -82, channel: '6 (2GHz, 20MHz)', status: 'Connected', available: true },
    findings: [
      {
        code: 'vpn_non_tailscale_connected',
        severity: 'critical',
        message: '非 Tailscale VPN 处于连接/连接中状态：Free VPN(Connected)；VPN 可能接管默认路由，导致 DSH 请求全部 TCP 超时',
      },
      { code: 'wifi_signal_weak', severity: 'warn', message: 'Wi-Fi 信号偏弱（-82 dBm < -75 dBm），容易掉线重连' },
    ],
    suggestions: [
      '先手动断开非 Tailscale 的 VPN（例如 Free VPN）再重试；本机直连通常即可访问 api.deepseek.com。',
      'Wi-Fi 信号偏弱：靠近路由器，或切到 iPhone 热点/稳定网络后重试。',
    ],
  };
  const probes = Array.from({ length: 5 }, (_, index) => {
    const phase = index === 4 ? 'tls' : 'connect';
    return {
      ok: false,
      phase,
      dnsMs: 12 + index,
      connectMs: 4000,
      tlsMs: 0,
      totalMs: 4012 + index * 3,
      at: now + index * 300,
      target: DEFAULT_TARGETS[0],
      host: 'api.deepseek.com',
      error: `探测超时（4000ms，阶段 ${phase}）`,
      errorChain: `PROBE_TIMEOUT: 探测超时（4000ms，阶段 ${phase}）`,
    };
  });
  const incidentId = await store.begin({
    trigger: 'DeepSeek Messages transport failed（TRANSPORT，5 次重试耗尽）',
    sessions: ['安装ChatGPT并学习使用Codex'],
    probes,
    diagnostics,
    details: { retries: 5, error: 'DeepSeek Messages transport failed', source: 'incident-demo' },
  });
  demoNow = now + 800;
  await store.note(incidentId, '自动取证完成：scutil/route/ifconfig/system_profiler 均为只读查询');
  demoNow = now + 1_500;
  await store.note(incidentId, '用户侧通知：检测到 Free VPN 处于 Connected，建议先断开');
  const finished = await store.finish(incidentId, { recoveredAt: now + 14_200, durationMs: 14_200, outcome: 'recovered' });
  const reportPath = finished.reportPath || path.join(store.incidentsDir, incidentId, '诊断报告.md');
  const report = await readFile(reportPath, 'utf8');
  process.stdout.write(`临时目录：${store.dir}\n报告文件：${reportPath}\n\n${report}\n`);
  return { ok: true, dir: store.dir, incidentId, reportPath };
}

/** 入口 */
async function main() {
  const command = process.argv[2] || 'doctor';
  if (command === 'doctor') {
    process.stdout.write(`${JSON.stringify(await doctor(), null, 2)}\n`);
    return;
  }
  if (command === 'probe') {
    process.stdout.write(`${JSON.stringify(await probeOnce(), null, 2)}\n`);
    return;
  }
  if (command === 'incident-demo') {
    await incidentDemo();
    return;
  }
  if (command === 'help' || command === '--help' || command === '-h') {
    printUsage();
    return;
  }
  printUsage();
  process.exitCode = 2;
}

main().catch((err) => {
  process.stderr.write(`dsh-network-guard CLI 执行失败：${err?.stack || err}\n`);
  process.exitCode = 1;
});
