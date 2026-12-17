/**
 * probe.mjs — 网络可达性探测（分段计时，纯 Node 内置模块，无第三方依赖）
 *
 * 流程（任一阶段失败立即返回，未到达阶段的耗时为 0）：
 *   DNS 解析(A) → TCP 建连 → TLS 握手 → HTTP/1.1 GET 读取状态行
 *
 * 设计约束（来自 2026-11-16 TRANSPORT 故障复盘）：
 *  - 不依赖 fetch/undici 的高层超时，每个阶段独立 setTimeout，整体受 timeoutMs 约束；
 *  - 401/403/404/5xx 都算“网络可达”(ok=true)，只有网络阶段失败才 ok=false；
 *  - dnsLookup / connect / tlsConnect / now 均可注入，便于单元测试；
 *  - 失败时把 error.cause 链拍平成 "CODE: message <- ..." 便于归因。
 */

import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';

/** 默认探测目标（第一个为实际使用目标） */
export const DEFAULT_TARGETS = [
  'https://api.deepseek.com/',
  'https://api.deepseek.com/user/balance',
];

/** 默认整体超时（毫秒） */
export const DEFAULT_TIMEOUT_MS = 4000;

const HTTP_STATUS_RE = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/;
const MAX_HTTP_HEADER_BYTES = 16 * 1024;

/**
 * 探测阶段错误。
 * @param {string} message 错误描述
 * @param {{phase?:string, code?:string, cause?:Error}} [meta] 阶段/错误码/cause
 */
export class ProbeError extends Error {
  constructor(message, { phase, code = 'PROBE_ERROR', cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ProbeError';
    this.phase = phase;
    this.code = code;
  }
}

/**
 * 把 Error 的 cause 链拍平成一行字符串，例如：
 * "UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error <- ECONNREFUSED: connect ECONNREFUSED 1.2.3.4:443"
 * @param {unknown} err 任意错误
 * @returns {string} 形如 "CODE: message <- CODE: message" 的字符串
 */
export function formatErrorChain(err) {
  const parts = [];
  const seen = new Set();
  let cur = err;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const code = typeof cur.code === 'string' || typeof cur.code === 'number' ? String(cur.code) : '';
    const message = cur.message ? String(cur.message) : String(cur);
    parts.push(code ? `${code}: ${message}` : message);
    cur = cur.cause;
  }
  return parts.length > 0 ? parts.join(' <- ') : String(err);
}

/** 非 Error 兜底包装 */
function toError(err) {
  if (err instanceof Error) return err;
  const wrapped = new Error(String(err));
  wrapped.code = 'PROBE_ERROR';
  return wrapped;
}

/** 给 socket 挂一个常驻空 error 监听，避免销毁后的 ECONNRESET 变成 unhandled 'error' */
function attachSilentErrorHandler(socket) {
  if (socket && typeof socket.on === 'function') socket.on('error', () => {});
}

/** 静默销毁 socket */
function destroyQuietly(socket) {
  try {
    socket?.destroy?.();
  } catch {
    /* 忽略销毁异常 */
  }
}

/**
 * 给 promise 套一层超时，超时抛出带 phase 的 ProbeError。
 * @param {Promise<unknown>} promise 原始 promise
 * @param {number} ms 超时毫秒
 * @param {string} phase 阶段名
 * @returns {Promise<unknown>} 原结果或被超时拒绝
 */
function withTimeout(promise, ms, phase) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new ProbeError(`探测超时（${Math.round(ms)}ms，阶段 ${phase}）`, {
        phase,
        code: 'PROBE_TIMEOUT',
      }));
    }, Math.max(1, Math.round(ms)));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 真实 DNS：解析 IPv4 A 记录 */
async function defaultDnsLookup(hostname) {
  const res = await dns.lookup(hostname, { family: 4, verbatim: false });
  return { address: res.address, family: res.family };
}

/** 真实 TCP 建连，返回已连接 net.Socket */
function defaultConnect({ ip, port, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: ip, port });
    let settled = false;
    let timer;
    const cleanup = () => {
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', fail);
      clearTimeout(timer);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        socket.setNoDelay?.(true);
      } catch {
        /* 忽略 */
      }
      attachSilentErrorHandler(socket);
      resolve(socket);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyQuietly(socket);
      reject(toError(err));
    };
    timer = setTimeout(() => {
      fail(new ProbeError(`TCP 建连超时（${timeoutMs}ms）`, { phase: 'connect', code: 'PROBE_TIMEOUT' }));
    }, Math.max(1, Math.round(timeoutMs)));
    socket.once('connect', onConnect);
    socket.once('error', fail);
  });
}

/** 在已建好的 TCP socket 上做 TLS 握手（SNI=目标域名） */
function defaultTlsConnect({ socket, ip, port, servername }) {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({ socket, servername, host: ip, port, rejectUnauthorized: true });
    let settled = false;
    const cleanup = () => {
      tlsSocket.removeListener('secureConnect', onSecure);
      tlsSocket.removeListener('error', fail);
    };
    const onSecure = () => {
      if (settled) return;
      settled = true;
      cleanup();
      attachSilentErrorHandler(tlsSocket);
      resolve(tlsSocket);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyQuietly(tlsSocket);
      reject(toError(err));
    };
    tlsSocket.once('secureConnect', onSecure);
    tlsSocket.once('error', fail);
  });
}

/**
 * 在已建立的 socket 上发最小 HTTP/1.1 GET，解析状态码。
 * @param {object} socket net.Socket 或 tls.TLSSocket 形态
 * @param {{host:string, path:string, port:number, timeoutMs:number}} opts 请求参数
 * @returns {Promise<number>} HTTP 状态码
 */
function requestHttpStatus(socket, { host, path, port, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener?.('data', onData);
      socket.removeListener?.('error', fail);
      socket.removeListener?.('end', onEnd);
      socket.removeListener?.('close', onEnd);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(toError(err));
    };
    const finish = (status) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(status);
    };
    const onData = (chunk) => {
      buffer += chunk.toString('latin1');
      const matched = buffer.match(HTTP_STATUS_RE);
      if (matched) {
        finish(Number(matched[1]));
        return;
      }
      if (buffer.length > MAX_HTTP_HEADER_BYTES) {
        fail(new ProbeError('HTTP 响应异常：未在响应头中解析到状态行', { phase: 'http', code: 'EPROTO' }));
      }
    };
    const onEnd = () => {
      fail(new ProbeError('连接已关闭但未收到 HTTP 状态行', { phase: 'http', code: 'ECONNRESET' }));
    };
    timer = setTimeout(() => {
      fail(new ProbeError(`HTTP 读取超时（${Math.round(timeoutMs)}ms）`, { phase: 'http', code: 'PROBE_TIMEOUT' }));
    }, Math.max(1, Math.round(timeoutMs)));
    socket.on?.('data', onData);
    socket.once?.('error', fail);
    socket.once?.('end', onEnd);
    socket.once?.('close', onEnd);
    const hostHeader = port === 443 || port === 80 ? host : `${host}:${port}`;
    try {
      socket.write?.(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: ${hostHeader}\r\n` +
          'User-Agent: dsh-network-guard/0.1\r\n' +
          'Accept: */*\r\n' +
          'Connection: close\r\n\r\n',
      );
    } catch (err) {
      fail(toError(err));
    }
  });
}

/** 规范化探测目标（非法 URL 返回 null） */
function normalizeTarget(target) {
  try {
    const parsed = new URL(String(target));
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 创建探测函数。
 * @param {object} [options] 选项
 * @param {string} [options.url] 单目标 URL（优先级低于 targets）
 * @param {string[]} [options.targets] 目标数组，实际使用第一个
 * @param {number} [options.timeoutMs=4000] 整体超时毫秒
 * @param {() => number} [options.now=Date.now] 可注入时钟（毫秒时间戳）
 * @param {(hostname:string)=>Promise<{address:string,family?:number}|string>} [options.dnsLookup] 注入 DNS
 * @param {(opts:{host:string,ip:string,port:number,timeoutMs:number})=>Promise<object>} [options.connect] 注入 TCP
 * @param {(opts:{socket:object,host:string,ip:string,port:number,servername:string})=>Promise<object>} [options.tlsConnect] 注入 TLS
 * @returns {() => Promise<object>} async probe()
 */
export function createProbe(options = {}) {
  const {
    url,
    targets,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    now = Date.now,
    dnsLookup = defaultDnsLookup,
    connect = defaultConnect,
    tlsConnect = defaultTlsConnect,
  } = options;
  const list = Array.isArray(targets) && targets.length > 0 ? targets.slice() : url ? [url] : DEFAULT_TARGETS.slice();
  const clock = typeof now === 'function' ? now : Date.now;
  const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;

  /**
   * 执行一次探测。
   * @param {string} [targetOverride] 可选目标覆盖（默认首个 targets）
   * @returns {Promise<object>} {ok, phase, dnsMs, connectMs, tlsMs, totalMs, status?, error?, errorChain?, at, target, host, ip?}
   */
  async function probe(targetOverride) {
    const targetUrl = String(targetOverride || list[0] || '');
    const at = clock();
    const result = {
      ok: false,
      phase: 'dns',
      dnsMs: 0,
      connectMs: 0,
      tlsMs: 0,
      totalMs: 0,
      at,
      target: targetUrl,
      host: '',
    };
    const parsed = normalizeTarget(targetUrl);
    if (!parsed) {
      result.error = `无效探测目标：${targetUrl}`;
      result.errorChain = `PROBE_INVALID_TARGET: ${result.error}`;
      result.phase = 'dns';
      return result;
    }
    const host = parsed.hostname;
    const isHttps = parsed.protocol === 'https:';
    const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
    const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
    result.host = host;

    const stamp = () => Math.max(0, Math.round(clock() - at));
    /** 剩余预算（至少 1ms），保证各阶段超时不会超过整体预算 */
    const remain = () => Math.max(1, Math.min(budget, budget - (clock() - at)));

    let tcpSocket = null;
    let tlsSocket = null;
    try {
      // 1) DNS：域名解析 A 记录；目标本身就是 IP 时跳过
      result.phase = 'dns';
      const tDns = clock();
      let ip = host;
      if (net.isIP(host) === 0) {
        const dnsRes = await withTimeout(Promise.resolve().then(() => dnsLookup(host)), remain(), 'dns');
        const address = typeof dnsRes === 'string' ? dnsRes : dnsRes?.address;
        if (!address) {
          throw new ProbeError(`DNS 未返回 A 记录：${host}`, { phase: 'dns', code: 'ENOTFOUND' });
        }
        ip = address;
      }
      result.ip = ip;
      result.dnsMs = Math.max(0, Math.round(clock() - tDns));

      // 2) TCP 建连
      result.phase = 'connect';
      const tConnect = clock();
      tcpSocket = await withTimeout(
        Promise.resolve().then(() => connect({ host, ip, port, timeoutMs: remain() })),
        remain(),
        'connect',
      );
      if (!tcpSocket) throw new ProbeError('TCP 建连未返回 socket', { phase: 'connect', code: 'EPROBE' });
      attachSilentErrorHandler(tcpSocket);
      result.connectMs = Math.max(0, Math.round(clock() - tConnect));

      // 3) TLS 握手（http:// 目标跳过）
      let httpSocket = tcpSocket;
      if (isHttps) {
        result.phase = 'tls';
        const tTls = clock();
        tlsSocket = await withTimeout(
          Promise.resolve().then(() => tlsConnect({ socket: tcpSocket, host, ip, port, servername: host })),
          remain(),
          'tls',
        );
        if (!tlsSocket) throw new ProbeError('TLS 握手未返回 socket', { phase: 'tls', code: 'EPROBE' });
        attachSilentErrorHandler(tlsSocket);
        httpSocket = tlsSocket;
        result.tlsMs = Math.max(0, Math.round(clock() - tTls));
      }

      // 4) HTTP：只要拿到状态行就说明网络链路可达（401/403/404 等也算）
      result.phase = 'http';
      const status = await withTimeout(
        requestHttpStatus(httpSocket, { host, path, port, timeoutMs: remain() }),
        remain(),
        'http',
      );
      result.status = status;
      result.phase = 'ok';
      result.ok = true;
      result.totalMs = stamp();
      return result;
    } catch (err) {
      const e = toError(err);
      result.ok = false;
      result.phase = e.phase || result.phase;
      result.error = e.message;
      result.errorChain = formatErrorChain(e);
      result.totalMs = stamp();
      return result;
    } finally {
      destroyQuietly(tlsSocket);
      destroyQuietly(tcpSocket);
    }
  }

  probe.targets = list;
  return probe;
}

export default createProbe;
