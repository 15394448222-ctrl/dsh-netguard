/**
 * diagnostics.mjs — 故障现场只读取证（VPN / 系统代理 / 默认路由 / 网卡 / Wi-Fi）
 *
 * 安全约束（AGENTS.md「网络红线」）：
 *  - 只允许 read-only 命令：scutil --nc list、scutil --proxy、route -n get default、
 *    ifconfig、system_profiler SPAirPortDataType、networksetup -getairportnetwork；
 *  - 绝不连接/断开 VPN，绝不修改代理/DNS/路由/hosts；
 *  - 所有 exec 带 timeout，命令失败只返回缺失字段，不抛异常。
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 3000;
const WIFI_TIMEOUT_MS = 5000;
const WEAK_RSSI_DBM = -75;
const MAX_BUFFER = 4 * 1024 * 1024;

/**
 * 执行只读命令，永不抛。
 * @param {Function} exec 注入的 exec 实现（默认 promisify(execFile)）
 * @param {string} cmd 命令
 * @param {string[]} args 参数
 * @param {number} timeoutMs 超时毫秒
 * @returns {Promise<{ok:boolean, stdout:string, stderr:string}>} 执行结果
 */
async function run(exec, cmd, args, timeoutMs) {
  try {
    const res = await exec(cmd, args, { timeout: timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true });
    const stdout = typeof res === 'string' ? res : String(res?.stdout ?? '');
    const stderr = typeof res === 'string' ? '' : String(res?.stderr ?? '');
    return { ok: true, stdout, stderr };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout ?? ''),
      stderr: String(err?.stderr ?? err?.message ?? err),
    };
  }
}

/**
 * 解析 `scutil --nc list`。
 * @param {string} text 命令输出
 * @returns {{name:string,status:string,kind?:string,isTailscale:boolean}[]} VPN 服务列表
 */
export function parseVpnList(text) {
  const services = [];
  for (const line of String(text || '').split('\n')) {
    const statusMatch = line.match(/\(([A-Za-z][A-Za-z ]*)\)/);
    if (!statusMatch) continue;
    const status = statusMatch[1].trim();
    const quoted = [...line.matchAll(/"([^"]*)"/g)];
    const bracket = line.match(/\[([^\]]+)\]\s*$/);
    const kind = bracket ? bracket[1].trim() : undefined;
    const name = quoted.length > 0 ? quoted[quoted.length - 1][1].trim() : line.trim();
    services.push({ name, status, kind, isTailscale: /tailscale/i.test(`${name} ${kind || ''}`) });
  }
  return services;
}

/**
 * 解析 `scutil --proxy`。
 * @param {string} text 命令输出
 * @returns {{enabled:boolean, fields:Record<string,string>, raw:string}} 代理状态
 */
export function parseScutilProxy(text) {
  const raw = String(text || '');
  const fields = {};
  for (const m of raw.matchAll(/^\s*([A-Za-z][A-Za-z0-9]*)\s*:\s*(.*)$/gm)) {
    fields[m[1]] = m[2].trim();
  }
  const flagKeys = ['HTTPEnable', 'HTTPSEnable', 'SOCKSEnable', 'ProxyAutoConfigEnable', 'ProxyAutoDiscoveryEnable'];
  const enabled = flagKeys.some((key) => fields[key] === '1');
  return { enabled, fields, raw };
}

/**
 * 解析 `route -n get default`。
 * @param {string} text 命令输出
 * @returns {{gateway?:string, interface?:string}} 默认路由（缺失字段不出现）
 */
export function parseRouteDefault(text) {
  const raw = String(text || '');
  const route = {};
  const gateway = raw.match(/^\s*gateway:\s*(\S+)/m)?.[1];
  const iface = raw.match(/^\s*interface:\s*(\S+)/m)?.[1];
  if (gateway) route.gateway = gateway;
  if (iface) route.interface = iface;
  return route;
}

/**
 * 解析 `ifconfig`，返回网卡列表（含 IPv4/IPv6/UP 状态）。
 * @param {string} text 命令输出
 * @returns {{name:string, ipv4:string[], ipv6:string[], up:boolean, flags?:string, status?:string}[]} 网卡
 */
export function parseIfconfig(text) {
  const interfaces = [];
  let current = null;
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.replace(/\s+$/, '');
    const head = line.match(/^([A-Za-z0-9]+):\s+flags=([0-9a-fA-F]+)<([^>]*)>\s+mtu\s+(\d+)/);
    if (head) {
      const flags = head[3].split(',').map((s) => s.trim());
      current = {
        name: head[1],
        ipv4: [],
        ipv6: [],
        up: flags.includes('UP'),
        flags: head[3],
        mtu: Number(head[4]),
      };
      interfaces.push(current);
      continue;
    }
    if (!current) continue;
    const inet = line.match(/^\s+inet\s+(\d{1,3}(?:\.\d{1,3}){3})/);
    if (inet) {
      current.ipv4.push(inet[1]);
      continue;
    }
    const inet6 = line.match(/^\s+inet6\s+([0-9a-fA-F:]+)/);
    if (inet6) {
      current.ipv6.push(inet6[1]);
      continue;
    }
    const status = line.match(/^\s+status:\s+(\S+)/);
    if (status) {
      current.status = status[1];
      if (status[1] === 'inactive') current.up = false;
    }
  }
  return interfaces;
}

/**
 * 解析 `system_profiler SPAirPortDataType`，取 en0 的 Wi-Fi 状态。
 * @param {string} text 命令输出
 * @returns {{ssid?:string, rssi?:number, channel?:string, status?:string, available:boolean}|null} Wi-Fi 信息
 */
export function parseAirPort(text) {
  const raw = String(text || '');
  if (!raw.trim()) return null;
  const lines = raw.split('\n').map((line) => line.replace(/\s+$/, ''));
  const start = lines.findIndex((line) => /^\s+en0:\s*$/.test(line));
  if (start < 0) return null;
  const baseIndent = lines[start].match(/^(\s*)/)[1].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    const indent = lines[i].match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) {
      end = i;
      break;
    }
  }
  const block = lines.slice(start, end).filter((line) => line.trim());
  const status = block.find((line) => /^\s+Status:\s+/.test(line))?.match(/Status:\s*(.+)$/)?.[1].trim();
  const wifi = {
    ssid: undefined,
    rssi: undefined,
    channel: undefined,
    status,
    hardwarePresent: true,
    available: /^Connected$/i.test(status || ''),
  };
  const currentIdx = block.findIndex((line) => /Current Network Information:/.test(line));
  if (currentIdx >= 0) {
    const markerIndent = block[currentIdx].match(/^(\s*)/)[1].length;
    let ssidIdx = -1;
    for (let i = currentIdx + 1; i < block.length; i += 1) {
      const indent = block[i].match(/^(\s*)/)[1].length;
      if (indent <= markerIndent) break;
      const m = block[i].match(/^\s+(.+?):\s*$/);
      if (m && !/^Other Local Wi-Fi Networks$/i.test(m[1].trim())) {
        wifi.ssid = m[1].trim();
        ssidIdx = i;
        break;
      }
    }
    if (wifi.ssid === '<redacted>') wifi.ssid = undefined;
    if (ssidIdx >= 0) {
      const ssidIndent = block[ssidIdx].match(/^(\s*)/)[1].length;
      for (let i = ssidIdx + 1; i < block.length; i += 1) {
        const indent = block[i].match(/^(\s*)/)[1].length;
        if (indent <= ssidIndent) break;
        const signal = block[i].match(/Signal \/ Noise:\s*(-?\d+)\s*dBm/);
        if (signal) wifi.rssi = Number(signal[1]);
        const channel = block[i].match(/^\s+Channel:\s*(.+)$/);
        if (channel) wifi.channel = channel[1].trim();
      }
    }
  }
  if (!wifi.available) wifi.available = Boolean(wifi.ssid);
  return wifi;
}

/**
 * 解析 `networksetup -getairportnetwork en0`（system_profiler 不可用时的兜底）。
 * @param {string} text 命令输出
 * @returns {string|undefined} 当前 SSID
 */
export function parseAirportNetwork(text) {
  const matched = String(text || '').match(/Current Wi-Fi Network:\s*(.+)/);
  return matched ? matched[1].trim() : undefined;
}

/** 汇总 findings 与中文可执行建议 */
function buildFindings({ vpn, proxy, route, interfaces, wifi }) {
  const findings = [];
  const activeNonTailscale = vpn.services.filter(
    (svc) => /^(Connected|Connecting)$/i.test(svc.status) && !svc.isTailscale,
  );
  if (activeNonTailscale.length > 0) {
    findings.push({
      code: 'vpn_non_tailscale_connected',
      severity: 'critical',
      message: `非 Tailscale VPN 处于连接/连接中状态：${activeNonTailscale
        .map((svc) => `${svc.name}(${svc.status})`)
        .join('、')}；VPN 可能接管默认路由，导致 DSH 请求全部 TCP 超时`,
    });
  }
  if (proxy.enabled) {
    findings.push({
      code: 'proxy_enabled',
      severity: 'warn',
      message: '系统代理已开启；若代理服务不可达，DSH 的 HTTPS 请求可能失败',
    });
  }
  if (!route.gateway) {
    findings.push({
      code: 'default_route_missing',
      severity: 'critical',
      message: '未获取到默认路由（命令失败或路由表确实缺失），所有外网请求都会失败',
    });
  }
  const en0 = interfaces.find((item) => item.name === 'en0');
  if (wifi.hardwarePresent || wifi.available) {
    if (!wifi.ssid) {
      findings.push({ code: 'wifi_not_associated', severity: 'warn', message: 'Wi-Fi 已开启但未关联到有效网络（SSID 缺失）' });
    }
    if (!en0 || en0.ipv4.length === 0) {
      findings.push({ code: 'wifi_no_ipv4', severity: 'warn', message: 'Wi-Fi 接口未获取到 IPv4 地址，可能 DHCP/关联异常' });
    }
    if (typeof wifi.rssi === 'number' && wifi.rssi < WEAK_RSSI_DBM) {
      findings.push({
        code: 'wifi_signal_weak',
        severity: 'warn',
        message: `Wi-Fi 信号偏弱（${wifi.rssi} dBm < ${WEAK_RSSI_DBM} dBm），容易掉线重连`,
      });
    }
  }
  return findings;
}

/** 根据 findings 生成中文可执行建议（严格只读，不含任何变更命令） */
function buildSuggestions(findings) {
  const tips = [];
  for (const finding of findings) {
    switch (finding.code) {
      case 'vpn_non_tailscale_connected':
        tips.push('先手动断开非 Tailscale 的 VPN（例如 Free VPN）再重试；本机直连通常即可访问 api.deepseek.com。');
        break;
      case 'proxy_enabled':
        tips.push('确认系统代理服务正在运行；若不确定，可在系统设置中临时关闭代理后重试（本插件不会修改系统设置）。');
        break;
      case 'default_route_missing':
        tips.push('默认路由缺失：重新连接 Wi-Fi 或切换到手机热点，确认 `route -n get default` 能返回 gateway。');
        break;
      case 'wifi_not_associated':
        tips.push('Wi-Fi 未关联：在菜单栏重新选择网络，或切到 iPhone 热点/稳定网络后重试。');
        break;
      case 'wifi_no_ipv4':
        tips.push('Wi-Fi 没有 IPv4 地址：重新连接 Wi-Fi 触发 DHCP，或切换网络。');
        break;
      case 'wifi_signal_weak':
        tips.push('Wi-Fi 信号偏弱：靠近路由器，或切到 iPhone 热点/稳定网络后重试。');
        break;
      default:
        break;
    }
  }
  if (findings.length > 0) {
    tips.push('验证网络：`curl -m 5 https://api.deepseek.com`；若仍失败，把诊断报告发给用户按「网络红线」只读处理。');
  } else {
    tips.push('未发现明显本机网络配置异常；若出现 TRANSPORT 失败，请继续观察探测结果与 DSH 日志。');
  }
  return tips;
}

/**
 * 采集一次只读环境快照。
 * @param {object} [options] 选项
 * @param {Function} [options.exec] 注入 exec 实现（默认 promisify(execFile)）
 * @param {string} [options.home=process.env.HOME] 用户主目录（预留）
 * @param {number} [options.timeoutMs=3000] 普通命令超时
 * @param {() => number} [options.now=Date.now] 可注入时钟
 * @returns {Promise<object>} { at, vpn, proxy, route, interfaces, wifi, findings, suggestions }
 */
export async function collectDiagnostics(options = {}) {
  const {
    exec = execFileAsync,
    home = process.env.HOME,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    now = Date.now,
  } = options;
  void home;

  const [nc, proxyRes, routeRes, ifconfigRes, airportRes] = await Promise.all([
    run(exec, 'scutil', ['--nc', 'list'], timeoutMs),
    run(exec, 'scutil', ['--proxy'], timeoutMs),
    run(exec, 'route', ['-n', 'get', 'default'], timeoutMs),
    run(exec, 'ifconfig', [], timeoutMs),
    run(exec, 'system_profiler', ['SPAirPortDataType'], Math.max(WIFI_TIMEOUT_MS, timeoutMs)),
  ]);

  const services = parseVpnList(nc.stdout);
  const vpn = {
    services,
    nonTailscaleConnected: services.some((svc) => /^(Connected|Connecting)$/i.test(svc.status) && !svc.isTailscale),
  };
  const proxy = parseScutilProxy(proxyRes.stdout);
  const route = parseRouteDefault(routeRes.stdout);
  const interfaces = parseIfconfig(ifconfigRes.stdout).filter((item) => /^(en\d+|utun\d+)$/.test(item.name));
  let wifi = parseAirPort(airportRes.stdout);
  if (!wifi || !wifi.ssid) {
    // 兜底：system_profiler 失败/未给出 SSID 时，用 networksetup（同样是只读命令）
    const fallback = await run(exec, 'networksetup', ['-getairportnetwork', 'en0'], timeoutMs);
    const ssid = parseAirportNetwork(fallback.stdout);
    if (ssid) {
      wifi = { ...(wifi || { hardwarePresent: true }), ssid, available: true, fallback: true };
    }
  }
  if (!wifi) wifi = { ssid: undefined, rssi: undefined, channel: undefined, available: false };
  if (wifi.ssid !== undefined) wifi.available = true;

  const findings = buildFindings({ vpn, proxy, route, interfaces, wifi });
  return {
    at: typeof now === 'function' ? now() : Date.now(),
    vpn,
    proxy: { enabled: proxy.enabled, raw: proxy.raw },
    route,
    interfaces,
    wifi,
    findings,
    suggestions: buildSuggestions(findings),
  };
}

export default collectDiagnostics;
