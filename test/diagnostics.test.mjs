/**
 * test/diagnostics.test.mjs — diagnostics.mjs 单元测试（exec 全部注入 fake）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectDiagnostics,
  parseVpnList,
  parseScutilProxy,
  parseRouteDefault,
  parseIfconfig,
  parseAirPort,
  parseAirportNetwork,
} from '../src/host/diagnostics.mjs';

const VPN_SAMPLE = `Available network connection services in the current set (*=enabled):
* (Disconnected)   535CB3C6-8B6D-4B4A-8B4C-550D07A122B5 PPP --> USB 10/100/1000 LAN "PPPoE"                          [PPP:Ethernet]
* (Connected)      11111111-1111-1111-1111-111111111111 VPN (org.freevpn.vpn) "Free VPN"                       [VPN:org.freevpn.vpn]
* (Connected)      22222222-2222-2222-2222-222222222222 IPSec --> "Tailscale" [IPSec]
`;

const VPN_TAILSCALE_ONLY = `Available network connection services in the current set (*=enabled):
* (Connected)      22222222-2222-2222-2222-222222222222 IPSec --> "Tailscale" [IPSec]
* (Disconnected)   11111111-1111-1111-1111-111111111111 VPN (org.freevpn.vpn) "Free VPN"                       [VPN:org.freevpn.vpn]
`;

const VPN_CONNECTING = `Available network connection services in the current set (*=enabled):
* (Connecting)     33333333-3333-3333-3333-333333333333 VPN (com.vpn.proxyme) "VPN" [VPN:com.vpn.proxyme]
`;

const PROXY_ON = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 0
}
`;

const PROXY_OFF = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  FTPPassive : 1
}
`;

const ROUTE_SAMPLE = `   route to: default
destination: default
       mask: default
    gateway: 172.20.10.1
  interface: en0
      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>
 recvpipe  sendpipe  ssthresh  rtt,msec    rttvar  hopcount      mtu     expire
       0         0         0         0         0         0      1500         0
`;

const IFCONFIG_SAMPLE = `lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
\tinet6 ::1 prefixlen 128
en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tether 0a:b9:5d:80:bf:7f
\tinet6 fe80::14b1:278d:8bd6:f756%en0 prefixlen 64 secured scopeid 0x6
\tinet 172.20.10.11 netmask 0xfffffff0 broadcast 172.20.10.15
\tinet6 240e:473:4af0:1dd7:c4a:d9f8:75ba:eb72 prefixlen 64 autoconf secured
\tstatus: active
utun3: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1380
\tinet6 fe80::1%utun3 prefixlen 64 scopeid 0x5
\tinet 100.101.102.103 --> 100.101.102.103 netmask 0xffffffff
`;

const IFCONFIG_NO_IPV4 = `en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tether 0a:b9:5d:80:bf:7f
\tstatus: active
`;

const AIRPORT_SAMPLE = `Wi-Fi:

      Software Versions:
          CoreWLAN: 16.0 (1657)
      Interfaces:
        en0:
          Card Type: Wi-Fi  (0x14E4, 0x7BF)
          MAC Address: 0a:b9:5d:80:bf:7f
          Status: Connected
          Current Network Information:
            iPhone (3):
              PHY Mode: 802.11n
              Channel: 6 (2GHz, 20MHz)
              Network Type: Infrastructure
              Security: WPA2 Personal
              Signal / Noise: -32 dBm / -96 dBm
          Other Local Wi-Fi Networks:
            DFXY-WiFi:
              PHY Mode: 802.11ax
              Channel: 149 (5GHz, 80MHz)
              Signal / Noise: -48 dBm / -96 dBm
`;

const AIRPORT_WEAK = `Wi-Fi:

      Interfaces:
        en0:
          Status: Connected
          Current Network Information:
            WeakNet:
              PHY Mode: 802.11n
              Channel: 11 (2GHz, 20MHz)
              Signal / Noise: -88 dBm / -96 dBm
`;

const AIRPORT_OFF = `Wi-Fi:

      Interfaces:
        en0:
          Status: Off
`;

/**
 * 构造 fake exec：按 "命令 参数" 查表，值为字符串输出 / Error（抛错）；
 * 未配置的命令也抛 ENOENT，模拟命令缺失。
 */
function createFakeExec(outputs) {
  const calls = [];
  const exec = async (cmd, args = [], options = {}) => {
    calls.push({ cmd, args: [...args], timeout: options?.timeout });
    const key = [cmd, ...args].join(' ');
    const value = outputs[key];
    if (value instanceof Error) throw value;
    if (value === undefined) {
      throw Object.assign(new Error(`ENOENT: ${key}`), { code: 'ENOENT' });
    }
    if (value && typeof value === 'object') return value;
    return { stdout: value, stderr: '' };
  };
  exec.calls = calls;
  return exec;
}

/** 成功场景的默认命令输出 */
function baseOutputs(overrides = {}) {
  return {
    'scutil --nc list': VPN_SAMPLE,
    'scutil --proxy': PROXY_ON,
    'route -n get default': ROUTE_SAMPLE,
    ifconfig: IFCONFIG_SAMPLE,
    'system_profiler SPAirPortDataType': AIRPORT_SAMPLE,
    ...overrides,
  };
}

test('完整样本：VPN/代理/路由/网卡/Wi-Fi 解析正确并产生 critical+warn 发现', async () => {
  const exec = createFakeExec(baseOutputs());
  const result = await collectDiagnostics({ exec, now: () => 1700000000000 });

  assert.equal(result.at, 1700000000000);
  assert.equal(result.vpn.services.length, 3);
  assert.equal(result.vpn.nonTailscaleConnected, true);
  assert.equal(result.vpn.services.find((svc) => svc.name === 'Tailscale').isTailscale, true);
  assert.equal(result.proxy.enabled, true);
  assert.match(result.proxy.raw, /HTTPEnable/);
  assert.deepEqual(result.route, { gateway: '172.20.10.1', interface: 'en0' });

  const en0 = result.interfaces.find((item) => item.name === 'en0');
  assert.ok(en0, '应解析出 en0');
  assert.deepEqual(en0.ipv4, ['172.20.10.11']);
  assert.ok(en0.ipv6.length >= 2);
  assert.equal(en0.up, true);
  assert.ok(result.interfaces.some((item) => item.name === 'utun3'));
  assert.ok(!result.interfaces.some((item) => item.name === 'lo0'), 'lo0 不应出现在结果里');

  assert.deepEqual(result.wifi, {
    ssid: 'iPhone (3)',
    rssi: -32,
    channel: '6 (2GHz, 20MHz)',
    status: 'Connected',
    hardwarePresent: true,
    available: true,
  });

  const codes = result.findings.map((item) => item.code);
  assert.deepEqual(codes, ['vpn_non_tailscale_connected', 'proxy_enabled']);
  assert.equal(result.findings[0].severity, 'critical');
  assert.equal(result.findings[1].severity, 'warn');
  assert.ok(result.suggestions.some((tip) => tip.includes('Free VPN')));
  assert.ok(result.suggestions.some((tip) => tip.includes('系统设置中临时关闭代理')));
  // 所有只读命令都必须带 timeout
  assert.ok(exec.calls.length >= 5);
  for (const call of exec.calls) {
    assert.equal(typeof call.timeout, 'number', `${call.cmd} 必须带 timeout`);
    assert.ok(call.timeout > 0);
  }
});

test('Tailscale 正常连接不算问题，环境正常时 findings 为空', async () => {
  const exec = createFakeExec(baseOutputs({ 'scutil --nc list': VPN_TAILSCALE_ONLY, 'scutil --proxy': PROXY_OFF }));
  const result = await collectDiagnostics({ exec });
  assert.equal(result.vpn.nonTailscaleConnected, false);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.interfaces.map((item) => item.name), ['en0', 'utun3']);
  assert.ok(result.suggestions.some((tip) => tip.includes('未发现明显本机网络配置异常')));
});

test('非 Tailscale VPN 处于 Connecting 也算 critical', async () => {
  const exec = createFakeExec(
    baseOutputs({ 'scutil --nc list': VPN_CONNECTING, 'scutil --proxy': PROXY_OFF }),
  );
  const result = await collectDiagnostics({ exec });
  assert.equal(result.vpn.nonTailscaleConnected, true);
  const finding = result.findings.find((item) => item.code === 'vpn_non_tailscale_connected');
  assert.ok(finding);
  assert.equal(finding.severity, 'critical');
  assert.match(finding.message, /Connecting/);
});

test('默认路由缺失 → critical，并给出路由相关建议', async () => {
  const exec = createFakeExec(baseOutputs({ 'route -n get default': '' }));
  const result = await collectDiagnostics({ exec });
  assert.deepEqual(result.route, {});
  const finding = result.findings.find((item) => item.code === 'default_route_missing');
  assert.ok(finding);
  assert.equal(finding.severity, 'critical');
  assert.ok(result.suggestions.some((tip) => tip.includes('默认路由')));
});

test('Wi-Fi 无 IPv4 + 信号偏弱 → 两条 warn', async () => {
  const exec = createFakeExec(
    baseOutputs({
      'scutil --nc list': VPN_TAILSCALE_ONLY,
      'scutil --proxy': PROXY_OFF,
      ifconfig: IFCONFIG_NO_IPV4,
      'system_profiler SPAirPortDataType': AIRPORT_WEAK,
    }),
  );
  const result = await collectDiagnostics({ exec });
  assert.equal(result.wifi.ssid, 'WeakNet');
  assert.equal(result.wifi.rssi, -88);
  const codes = result.findings.map((item) => item.code);
  assert.ok(codes.includes('wifi_no_ipv4'));
  assert.ok(codes.includes('wifi_signal_weak'));
  assert.ok(result.suggestions.some((tip) => tip.includes('Wi-Fi 信号偏弱')));
});

test('Wi-Fi 未关联（Status: Off 且 networksetup 无 SSID）→ wifi_not_associated warn', async () => {
  const exec = createFakeExec(
    baseOutputs({
      'scutil --nc list': VPN_TAILSCALE_ONLY,
      'scutil --proxy': PROXY_OFF,
      'system_profiler SPAirPortDataType': AIRPORT_OFF,
      'networksetup -getairportnetwork en0': 'You are not associated with an AirPort network.\n',
    }),
  );
  const result = await collectDiagnostics({ exec });
  assert.equal(result.wifi.available, false);
  const finding = result.findings.find((item) => item.code === 'wifi_not_associated');
  assert.ok(finding);
  assert.equal(finding.severity, 'warn');
});

test('system_profiler 失败时用 networksetup 兜底取 SSID', async () => {
  const exec = createFakeExec(
    baseOutputs({
      'system_profiler SPAirPortDataType': Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
      'networksetup -getairportnetwork en0': 'Current Wi-Fi Network: HomeNet\n',
    }),
  );
  const result = await collectDiagnostics({ exec });
  assert.equal(result.wifi.ssid, 'HomeNet');
  assert.equal(result.wifi.available, true);
  assert.ok(exec.calls.some((call) => call.cmd === 'networksetup'));
  assert.ok(!result.findings.some((item) => item.code === 'wifi_not_associated'));
});

test('所有命令失败也不抛异常，字段降级为缺失并给出 critical', async () => {
  const boom = () => {
    throw Object.assign(new Error('exec failed'), { code: 'EACCES' });
  };
  const exec = async () => boom();
  const result = await collectDiagnostics({ exec });
  assert.equal(result.vpn.services.length, 0);
  assert.equal(result.vpn.nonTailscaleConnected, false);
  assert.equal(result.proxy.enabled, false);
  assert.deepEqual(result.route, {});
  assert.deepEqual(result.interfaces, []);
  assert.equal(result.wifi.available, false);
  assert.ok(result.findings.some((item) => item.code === 'default_route_missing'));
  assert.ok(result.suggestions.length > 0);
  assert.equal(typeof result.at, 'number');
});

test('parseVpnList / parseScutilProxy / parseRouteDefault / parseAirportNetwork 纯函数边界', () => {
  assert.deepEqual(parseVpnList(''), []);
  const services = parseVpnList(VPN_SAMPLE);
  assert.deepEqual(
    services.map((item) => [item.name, item.status, item.isTailscale]),
    [
      ['PPPoE', 'Disconnected', false],
      ['Free VPN', 'Connected', false],
      ['Tailscale', 'Connected', true],
    ],
  );

  assert.equal(parseScutilProxy(PROXY_OFF).enabled, false);
  assert.equal(parseScutilProxy(PROXY_ON).fields.HTTPProxy, '127.0.0.1');
  assert.deepEqual(parseRouteDefault('route: writing to routing socket: not in table'), {});
  assert.equal(parseRouteDefault(ROUTE_SAMPLE).gateway, '172.20.10.1');
  assert.equal(parseAirportNetwork('Current Wi-Fi Network: iPhone (3)\n'), 'iPhone (3)');
  assert.equal(parseAirportNetwork('You are not associated with an AirPort network.\n'), undefined);
});

test('parseIfconfig / parseAirPort 纯函数边界', () => {
  const interfaces = parseIfconfig(IFCONFIG_SAMPLE);
  assert.equal(interfaces.length, 3);
  assert.equal(interfaces[1].name, 'en0');
  assert.deepEqual(interfaces[1].ipv4, ['172.20.10.11']);
  assert.equal(interfaces[1].status, 'active');
  assert.equal(interfaces[2].ipv4[0], '100.101.102.103');

  assert.equal(parseAirPort(''), null);
  assert.equal(parseAirPort('Wi-Fi:\n'), null);
  const wifi = parseAirPort(AIRPORT_SAMPLE);
  assert.equal(wifi.ssid, 'iPhone (3)');
  assert.equal(wifi.rssi, -32);
  assert.equal(wifi.channel, '6 (2GHz, 20MHz)');
  assert.equal(wifi.hardwarePresent, true);
  assert.equal(wifi.available, true);
  // 不能把 Other Local Wi-Fi Networks 当成当前 SSID
  assert.notEqual(wifi.ssid, 'DFXY-WiFi');
  assert.equal(wifi.rssi, -32);
});
