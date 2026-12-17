/**
 * incident.mjs — 网络守护事故记录：快照落盘 → 中文诊断报告 → JSONL 摘要。
 *
 * 设计要点：
 *  - 所有写文件原子化（先写 .tmp 再 rename），失败只回调 log 不抛致命错误；
 *  - 60 秒内重复 begin 复用同一事故 ID（内存记录 + 目录存在性检查），避免故障抖动刷屏；
 *  - 报告为中文模板：摘要 / 触发原因 / 时间线 / 探测证据 / 环境证据 / 结论与建议 / 下一步；
 *  - 纯 Node ESM，fs 可注入（测试用 tmpdir），不依赖任何第三方包。
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const RATE_LIMIT_MS = 60_000;
const DEFAULT_DIR_NAME = '.dsh-network-guard';
const REPORT_FILE = '诊断报告.md';
const SNAPSHOT_FILE = 'snapshot.json';
const NOTES_FILE = 'notes.jsonl';
const SUMMARY_FILE = 'incidents.jsonl';

/** 两位补零 */
function pad2(value) {
  return String(value).padStart(2, '0');
}

/** 本地时间 HH:MM:SS */
function formatClock(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 本地时间 YYYY-MM-DD HH:mm:ss */
function formatDateTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatClock(ms)}`;
}

/** 毫秒 → 可读时长 */
function formatDuration(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num < 0) return '未知';
  if (num < 60_000) return `${(num / 1000).toFixed(1)} 秒`;
  const minutes = Math.floor(num / 60_000);
  const seconds = Math.round((num % 60_000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}

/** 目录时间戳：把 ISO 中的 : 和 . 换成 -，便于做文件夹名 */
function toDirStamp(ms) {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

/**
 * 归一化「是否已恢复」：布尔直接使用；未提供 outcome 时以 recoveredAt 是否存在判断；
 * 字符串先排除未恢复语义，再匹配恢复语义。
 */
function isRecovered(outcome, recoveredAt) {
  if (typeof outcome === 'boolean') return outcome;
  if (outcome == null) return recoveredAt != null;
  const text = String(outcome);
  if (/unrecover|not.?recov|fail|error|未恢复|失败|offline/i.test(text)) return false;
  return /recover|恢复|正常|online/i.test(text);
}

/** 目录是否存在（fs 不支持 stat 时视为不存在） */
async function dirExists(fs, target) {
  try {
    const stat = await fs.stat(target);
    return Boolean(stat && (stat.isDirectory ? stat.isDirectory() : true));
  } catch {
    return false;
  }
}

/**
 * 创建事故记录存储。
 * @param {object} [options] 选项
 * @param {string} [options.dir] 存储根目录（默认 home/.dsh-network-guard）
 * @param {string} [options.home=process.env.HOME] 用户主目录
 * @param {() => number} [options.now=Date.now] 可注入时钟
 * @param {object} [options.fs] 可注入 fs/promises 兼容对象（测试用）
 * @param {(msg:string)=>void} [options.log] 失败日志回调
 * @returns {{begin:Function, note:Function, finish:Function, updateSnapshot:Function, dir:string, incidentsDir:string, summaryFile:string}} 存储实例
 */
export function createIncidentStore(options = {}) {
  const {
    dir,
    home = process.env.HOME,
    now = Date.now,
    fs = fsp,
    log = () => {},
  } = options;

  const baseDir = dir || path.join(home || os.homedir(), DEFAULT_DIR_NAME);
  const incidentsDir = path.join(baseDir, 'incidents');
  const summaryFile = path.join(baseDir, SUMMARY_FILE);
  const clock = typeof now === 'function' ? now : Date.now;

  /** 内存中的活动事故：id -> 状态 */
  const active = new Map();
  /** 最近一次 begin：{ id, at }，用于 60s 去重 */
  let lastBegin = null;

  /** 原子写：先 .tmp 再 rename；失败返回 false 并回调 log */
  async function atomicWrite(file, content) {
    const tmp = `${file}.tmp`;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(tmp, content, 'utf8');
      await fs.rename(tmp, file);
      return true;
    } catch (err) {
      log(`[incident] 写入失败 ${file}: ${err?.message || err}`);
      try {
        await fs.unlink(tmp);
      } catch {
        /* 忽略清理失败 */
      }
      return false;
    }
  }

  /** 写 snapshot.json */
  async function writeSnapshot(id, snapshot) {
    const file = path.join(incidentsDir, id, SNAPSHOT_FILE);
    return atomicWrite(file, `${JSON.stringify(snapshot, null, 2)}\n`);
  }

  /** 读 snapshot.json（进程重启后 finish 兜底） */
  async function readSnapshot(id) {
    try {
      const content = await fs.readFile(path.join(incidentsDir, id, SNAPSHOT_FILE), 'utf8');
      return JSON.parse(content);
    } catch (err) {
      log(`[incident] 读取快照失败 ${id}: ${err?.message || err}`);
      return null;
    }
  }

  /** 追加一行 JSONL（读旧内容 + 原子重写，保持原子语义） */
  async function appendJsonl(file, record) {
    let existing = '';
    try {
      existing = await fs.readFile(file, 'utf8');
    } catch {
      existing = '';
    }
    return atomicWrite(file, `${existing}${JSON.stringify(record)}\n`);
  }

  /**
   * 开始记录一次事故；60s 内重复调用返回同一 incidentId。
   * @param {{trigger?:string, sessions?:unknown, probes?:object[], diagnostics?:object, details?:unknown}} [payload] 现场数据
   * @returns {Promise<string>} 事故 ID（即目录时间戳）
   */
  async function begin(payload = {}) {
    const at = clock();
    if (lastBegin && at - lastBegin.at < RATE_LIMIT_MS) {
      const id = lastBegin.id;
      const stillExists = await dirExists(fs, path.join(incidentsDir, id));
      if (stillExists) {
        const state = active.get(id);
        if (state) state.notes.push({ at, text: '重复触发（60s 内），复用同一事故记录' });
        return id;
      }
    }
    const id = toDirStamp(at);
    lastBegin = { id, at };
    const snapshot = {
      id,
      at,
      startedAt: new Date(at).toISOString(),
      trigger: payload.trigger ?? 'unknown',
      version: payload.version ?? null,
      sessions: payload.sessions ?? null,
      probes: Array.isArray(payload.probes) ? payload.probes.slice(-20) : [],
      diagnostics: payload.diagnostics ?? null,
      details: payload.details ?? null,
      environment: {
        platform: process.platform,
        arch: process.arch,
        hostname: os.hostname(),
        node: process.versions.node,
        v8: process.versions.v8,
      },
    };
    active.set(id, { id, at, snapshot, notes: [], finished: false });
    await writeSnapshot(id, snapshot);
    return id;
  }

  /**
   * 事后补充快照字段（例如异步补采完成的 diagnostics），原子重写 snapshot.json。
   * @param {string} id 事故 ID
   * @param {object} [patch] 要合并进快照的字段
   * @returns {Promise<boolean>} 是否写入成功
   */
  async function updateSnapshot(id, patch = {}) {
    let state = active.get(id);
    if (!state) {
      const snapshot = await readSnapshot(id);
      if (!snapshot) {
        log(`[incident] updateSnapshot 忽略：未找到事故 ${id}`);
        return false;
      }
      state = { id, at: snapshot.at ?? clock(), snapshot, notes: [], finished: false };
      active.set(id, state);
    }
    state.snapshot = { ...state.snapshot, ...patch, updatedAt: clock() };
    return writeSnapshot(id, state.snapshot);
  }

  /**
   * 给事故时间线追加一条笔记。
   * @param {string} id 事故 ID
   * @param {string} text 笔记内容
   * @returns {Promise<boolean>} 是否写入成功
   */
  async function note(id, text) {
    const state = active.get(id);
    if (!state) {
      log(`[incident] note 忽略：未找到事故 ${id}`);
      return false;
    }
    state.notes.push({ at: clock(), text: String(text ?? '') });
    const content = `${state.notes.map((item) => JSON.stringify(item)).join('\n')}\n`;
    return atomicWrite(path.join(incidentsDir, id, NOTES_FILE), content);
  }

  /**
   * 结束事故：落盘报告并追加 incidents.jsonl 摘要。
   * @param {string} id 事故 ID
   * @param {{recoveredAt?:number, durationMs?:number, outcome?:string|boolean}} [result] 结束信息
   * @returns {Promise<{ok:boolean, reportPath?:string, summary?:object, error?:string}>} 结果
   */
  async function finish(id, result = {}) {
    let state = active.get(id);
    if (!state) {
      const snapshot = await readSnapshot(id);
      if (!snapshot) {
        log(`[incident] finish 忽略：未找到事故 ${id}`);
        return { ok: false, error: `事故不存在：${id}` };
      }
      state = { id, at: snapshot.at ?? clock(), snapshot, notes: [], finished: false };
      active.set(id, state);
    }
    const endAt = Number.isFinite(Number(result.recoveredAt)) ? Number(result.recoveredAt) : clock();
    const durationMs = Number.isFinite(Number(result.durationMs))
      ? Math.max(0, Number(result.durationMs))
      : Math.max(0, endAt - state.at);
    const recovered = isRecovered(result.outcome, result.recoveredAt);
    const report = buildReport({
      snapshot: state.snapshot,
      notes: state.notes,
      endAt,
      durationMs,
      recovered,
      outcome: result.outcome,
    });
    const reportPath = path.join(incidentsDir, id, REPORT_FILE);
    const reportWritten = await atomicWrite(reportPath, report);
    const findings = state.snapshot?.diagnostics?.findings;
    const summary = {
      id,
      startedAt: new Date(state.at).toISOString(),
      durationMs,
      trigger: state.snapshot?.trigger ?? 'unknown',
      findings: Array.isArray(findings) ? findings.map((item) => item.code) : [],
      recovered,
    };
    const summaryWritten = await appendJsonl(summaryFile, summary);
    state.finished = true;
    return {
      ok: reportWritten,
      reportPath: reportWritten ? reportPath : undefined,
      summary,
      error: summaryWritten ? undefined : 'incidents.jsonl 追加失败',
    };
  }

  return { begin, note, finish, updateSnapshot, dir: baseDir, incidentsDir, summaryFile };
}

/** 组装中文诊断报告 Markdown */
function buildReport({ snapshot, notes, endAt, durationMs, recovered, outcome }) {
  const diagnostics = snapshot?.diagnostics || null;
  const probes = Array.isArray(snapshot?.probes) ? snapshot.probes : [];
  const failedProbes = probes.filter((item) => item && item.ok === false);
  const findings = Array.isArray(diagnostics?.findings) ? diagnostics.findings : [];
  const suggestions = Array.isArray(diagnostics?.suggestions) ? diagnostics.suggestions : [];
  const lines = [];
  const push = (line = '') => lines.push(line);

  push('# DSH 网络守护 · 诊断报告');
  push('');
  push('## 摘要');
  push('');
  push('| 项目 | 内容 |');
  push('| --- | --- |');
  push(`| 事故 ID | \`${snapshot?.id ?? 'unknown'}\` |`);
  push(`| 开始时间 | ${formatDateTime(snapshot?.at ?? endAt)} |`);
  push(`| 结束时间 | ${formatDateTime(endAt)} |`);
  push(`| 持续时长 | ${formatDuration(durationMs)} |`);
  push(`| 结果 | ${recovered ? '已恢复（网络重新可用）' : '未恢复 / 状态未知'} |`);
  push(`| 触发原因 | ${snapshot?.trigger ?? 'unknown'} |`);
  push(`| 探测失败次数 | ${failedProbes.length} / ${probes.length} |`);
  const findingText = findings.length > 0
    ? findings.map((item) => `${item.code}(${item.severity})`).join('、')
    : '无（未采集或未发现异常）';
  push(`| 关键发现 | ${findingText} |`);
  push('');

  push('## 触发原因');
  push('');
  push(String(snapshot?.trigger ?? 'unknown'));
  if (snapshot?.details != null) {
    push('');
    push('```json');
    push(JSON.stringify(snapshot.details, null, 2));
    push('```');
  }
  if (snapshot?.sessions != null) {
    push('');
    push(`相关会话：${typeof snapshot.sessions === 'string' ? snapshot.sessions : JSON.stringify(snapshot.sessions)}`);
  }
  push('');

  push('## 时间线');
  push('');
  push(`- \`${formatClock(snapshot?.at ?? endAt)}\` 开始记录事故（trigger: ${snapshot?.trigger ?? 'unknown'}）`);
  for (const probe of failedProbes) {
    push(
      `- \`${formatClock(Number(probe.at) || Number(snapshot?.at))}\` 探测失败：${probe.target || 'unknown'}（阶段 ${probe.phase}，耗时 ${probe.totalMs ?? '?'}ms，${probe.error || '无错误信息'}）`,
    );
  }
  for (const item of notes) {
    push(`- \`${formatClock(Number(item.at) || endAt)}\` 记录：${item.text}`);
  }
  push(`- \`${formatClock(endAt)}\` 结束事故：${outcome != null ? String(outcome) : recovered ? '网络恢复' : '未恢复'}`);
  push('');

  push('## 探测证据');
  push('');
  if (probes.length === 0) {
    push('未采集到探测结果。');
  } else {
    push('| # | 时间 | 目标 | 结果 | 阶段 | DNS(ms) | TCP(ms) | TLS(ms) | 总耗时(ms) | 状态码 | 错误 |');
    push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    probes.forEach((probe, index) => {
      const cell = (value) => (value === undefined || value === null ? '' : String(value).replace(/\|/g, '\\|'));
      push(
        `| ${index + 1} | ${formatClock(Number(probe.at) || Number(snapshot?.at))} | ${cell(probe.target)} | ${probe.ok ? 'ok' : 'fail'} | ${cell(probe.phase)} | ${cell(probe.dnsMs)} | ${cell(probe.connectMs)} | ${cell(probe.tlsMs)} | ${cell(probe.totalMs)} | ${cell(probe.status)} | ${cell(probe.error)} |`,
      );
    });
  }
  push('');

  push('## 环境证据');
  push('');
  if (!diagnostics) {
    push('未采集到环境快照（collectDiagnostics 未执行或失败）。');
  } else {
    push('### VPN');
    push('');
    const services = Array.isArray(diagnostics.vpn?.services) ? diagnostics.vpn.services : [];
    if (services.length === 0) {
      push('- 无 VPN 服务或 `scutil --nc list` 读取失败。');
    } else {
      for (const service of services) {
        const mark = service.isTailscale ? '（Tailscale，正常）' : '';
        push(`- ${service.name || 'unknown'}：${service.status}${mark}`);
      }
    }
    push('');
    push('### 系统代理');
    push('');
    push(`- ${diagnostics.proxy?.enabled ? '已开启（HTTP/HTTPS/SOCKS/PAC 至少一项为 1）' : '未开启'}`);
    push('');
    push('### 默认路由');
    push('');
    push(`- gateway：${diagnostics.route?.gateway ?? '缺失'}`);
    push(`- interface：${diagnostics.route?.interface ?? '缺失'}`);
    push('');
    push('### Wi-Fi');
    push('');
    if (diagnostics.wifi?.available) {
      push(`- SSID：${diagnostics.wifi.ssid ?? '未知（可能被系统隐藏）'}`);
      push(`- 信号：${diagnostics.wifi.rssi ?? '未知'} dBm`);
      push(`- 信道：${diagnostics.wifi.channel ?? '未知'}`);
    } else {
      push('- 未检测到可用 Wi-Fi（可能使用有线网络，或 system_profiler 读取失败）。');
    }
    push('');
    push('### 网络接口');
    push('');
    const interfaces = Array.isArray(diagnostics.interfaces) ? diagnostics.interfaces : [];
    if (interfaces.length === 0) {
      push('- 未解析到 en*/utun* 接口。');
    } else {
      push('| 接口 | UP | IPv4 | IPv6 |');
      push('| --- | --- | --- | --- |');
      for (const item of interfaces) {
        push(`| ${item.name} | ${item.up ? 'up' : 'down'} | ${(item.ipv4 || []).join(', ')} | ${(item.ipv6 || []).join(', ')} |`);
      }
    }
  }
  push('');

  push('## 结论与建议');
  push('');
  if (findings.length === 0) {
    push('- 未发现明确的本机网络配置异常。');
  } else {
    for (const finding of findings) {
      push(`- [${finding.severity}] ${finding.code}：${finding.message}`);
    }
  }
  push('');
  if (suggestions.length === 0) {
    push('- 建议：继续观察探测日志；若复现 TRANSPORT 失败，保留本报告。');
  } else {
    for (const tip of suggestions) push(`- 建议：${tip}`);
  }
  push('');

  push('## 下一步');
  push('');
  push('1. 若再次出现 `DeepSeek Messages transport failed`（TRANSPORT），保留本报告与 `incidents.jsonl`。');
  push('2. 按「网络红线」：连接/断开 VPN、改代理/DNS/路由均由用户在 DSH 会话外手动操作，本工具只读。');
  push('3. 处理后重跑 `node src/host/cli.mjs doctor`，确认 verdict 恢复为 online。');
  push('');
  return lines.join('\n');
}

export default createIncidentStore;
