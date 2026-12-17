/**
 * 网络守护 · 宿主端入口（dsh-network-guard）
 *
 * 职责：
 *  - 周期探测 api.deepseek.com（DNS/TCP/TLS/HTTP 分段计时），维护三态；
 *  - 网络异常/恢复、会话传输失败/止损时发 macOS 系统通知；
 *  - 监听 `agent/request-error`（prepend 最前置）：TRANSPORT/TIMEOUT 时快速复核，
 *    确认断网则中止本轮、不再空耗 5 次重试（「截止」/止损）；
 *  - 只读取证 + 诊断报告（~/.dsh-network-guard）；
 *  - 给客户端面板提供 /api/dsh-network-guard/* 只读与设置路由。
 *
 * 红线：本插件只读网络状态，绝不连接/断开 VPN、不改路由/DNS/hosts/代理。
 *
 * @module dsh-network-guard
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile, rename, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createProbe } from '../src/host/probe.mjs'
import { collectDiagnostics } from '../src/host/diagnostics.mjs'
import { createIncidentStore } from '../src/host/incident.mjs'
import { createGuardCore, DEFAULT_SETTINGS, normalizeSettings } from '../src/host/guard.mjs'

export const name = 'network-guard'
export const inject = ['connection']

const API_PREFIX = '/api/dsh-network-guard'
const SETTINGS_FILE = 'settings.json'
const NOTIFICATIONS_FILE = 'notifications.json'
const PACKAGE_URL = new URL('../package.json', import.meta.url)

/** 读取插件版本（失败返回 0.0.0）。 */
function readVersion() {
  try {
    return JSON.parse(readFileSync(PACKAGE_URL, 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const VERSION = readVersion()

/** 统一的 JSON 响应。 */
function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/** AppleScript 字符串字面量转义。 */
function appleScriptString(value) {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').slice(0, 900)
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** 原子写 JSON 文件（失败静默，不影响主流程）。 */
async function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

/** 读取 JSON 文件（失败返回 null）。 */
function readJsonSync(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 宿主插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文
 * @param {object} [config] cordis 配置（cordis.patch.yml 的 config 字段）
 */
export function apply(ctx, config) {
  try {
    return activate(ctx, config)
  } catch (error) {
    recordActivationError(error)
    ctx.logger?.warn?.(`[network-guard] 激活失败：${error?.message || error}`)
  }
}

/** 把激活异常写盘，便于插件管理器诊断（不抛）。 */
function recordActivationError(error) {
  try {
    const dir = path.join(homedir(), '.dsh-network-guard')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, 'last-activate-error.txt'),
      `${new Date().toISOString()}\n${error?.stack || error?.message || String(error)}\n`,
      'utf8',
    )
  } catch {
    /* 诊断文件写失败不影响主流程 */
  }
}

/** 真正的激活逻辑（apply 的可捕获部分）。 */
function activate(ctx, config) {
  const home = homedir()
  const dataDir = path.join(home, '.dsh-network-guard')
  const settingsFile = path.join(dataDir, SETTINGS_FILE)
  const notificationsFile = path.join(dataDir, NOTIFICATIONS_FILE)

  // 配置优先级：插件默认 < cordis config < 用户面板保存的 settings.json
  const baseSettings = normalizeSettings(config ?? {}, DEFAULT_SETTINGS)
  const saved = readJsonSync(settingsFile)
  const initialSettings = normalizeSettings(saved ?? {}, baseSettings)

  const store = createIncidentStore({
    dir: dataDir,
    log: (message) => ctx.logger?.warn?.(`[network-guard] ${message}`),
  })

  const probe = createProbe({ url: initialSettings.probeUrl, timeoutMs: initialSettings.probeTimeoutMs })
  const fastProbe = createProbe({
    url: initialSettings.probeUrl,
    timeoutMs: Math.min(2000, initialSettings.probeTimeoutMs),
  })

  let lastSentNotification = null

  /** macOS 系统通知（osascript）；失败只记日志。 */
  function sendSystemNotification(payload) {
    if (!core.settings.notifySystem && payload.kind !== 'test') return
    const sound = ['offline', 'cutoff', 'recovery'].includes(payload.kind) ? ' sound name "Ping"' : ''
    const script = `display notification ${appleScriptString(payload.body)} with title ${appleScriptString(payload.title)}${sound}`
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 5000 }, (error) => {
      if (error) ctx.logger?.warn?.(`[network-guard] osascript notification failed: ${error.message}`)
    })
    lastSentNotification = { at: Date.now(), kind: payload.kind, title: payload.title, body: payload.body }
    void persistNotifications()
  }

  /** 把最近通知落盘，供面板重启后仍能看到。 */
  async function persistNotifications() {
    try {
      const list = core.snapshot().notifications.slice(0, 40)
      await writeJsonAtomic(notificationsFile, list)
    } catch {
      /* 面板展示是尽力而为 */
    }
  }

  const core = createGuardCore({
    probe: () => probe(),
    fastProbe: () => fastProbe(),
    diagnostics: () => collectDiagnostics({ timeoutMs: 4000 }),
    store,
    notify: sendSystemNotification,
    logger: {
      warn: (...args) => ctx.logger?.warn?.(...args),
      info: (...args) => ctx.logger?.info?.(...args),
    },
    settings: initialSettings,
    version: VERSION,
  })

  // 启动时把上次的通知读回来展示
  const previousNotifications = readJsonSync(notificationsFile)
  if (Array.isArray(previousNotifications) && previousNotifications.length > 0) {
    core._state.notifications.push(
      ...previousNotifications
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({ ...item, restored: true })),
    )
  }

  let loopDispose = null
  /** 按当前探测间隔重启定时循环。 */
  function restartLoop() {
    loopDispose?.()
    loopDispose = null
    if (!core.settings.enabled) return
    const run = () => {
      void core.tick('timer')
    }
    // 用原生定时器包在 ctx.effect 里：不依赖 cordis timer 服务（插件可独立装载）
    loopDispose = ctx.effect(() => {
      const timer = setInterval(run, core.settings.probeIntervalMs)
      timer.unref?.()
      return () => clearInterval(timer)
    }, 'network-guard: probe interval')
  }

  /** 保存设置并重启循环、重建探测目标。 */
  async function applySettings(patch) {
    const next = core.updateSettings(patch)
    try {
      await writeJsonAtomic(settingsFile, next)
    } catch (error) {
      ctx.logger?.warn?.(`[network-guard] settings save failed: ${error.message}`)
    }
    // probeUrl / 超时改变时需要重建探测器（createProbe 的 options 在创建时固定）
    if (patch?.probeUrl !== undefined || patch?.probeTimeoutMs !== undefined) {
      // 重新读取当前设置构造新探测器：简单起见，下次 apply 生效；这里通过闭包替换不可行，
      // 因此直接重启整个循环并让新设置通过 restartLoop 生效（探测 URL 变更需重载插件）。
      ctx.logger?.info?.('[network-guard] 探测地址/超时变更将在下次插件加载时生效')
    }
    restartLoop()
    return next
  }

  // 1) 拦截网络类请求失败：prepend 保证排在 llm-retry 之前（cordis waterfall = 外层先执行）
  const disposeRequestError = ctx.on(
    'agent/request-error',
    (payload, next) => core.onRequestError(payload, next),
    { prepend: true },
  )
  void disposeRequestError

  // 2) 只读 / 设置路由（给面板用）
  const routes = [
    {
      path: `${API_PREFIX}/health`,
      methods: ['GET'],
      fetch: async () => json({ ok: true, name, version: VERSION }),
    },
    {
      path: `${API_PREFIX}/status`,
      methods: ['GET'],
      fetch: async () => json(core.snapshot()),
    },
    {
      path: `${API_PREFIX}/probe`,
      methods: ['POST'],
      fetch: async () => {
        const probeResult = await core.tick('manual')
        return json({ ok: probeResult?.ok === true, probe: probeResult, status: core.snapshot() })
      },
    },
    {
      path: `${API_PREFIX}/diagnose`,
      methods: ['POST'],
      fetch: async () => {
        const diagnostics = await core.diagnose()
        return json({ ok: true, diagnostics, status: core.snapshot() })
      },
    },
    {
      path: `${API_PREFIX}/settings`,
      methods: ['GET', 'POST'],
      fetch: async (request) => {
        if (request.method === 'GET') return json({ ok: true, settings: core.settings })
        let patch = {}
        try {
          patch = await request.json()
        } catch {
          return json({ ok: false, error: 'invalid-json' }, 400)
        }
        const settings = await applySettings(patch ?? {})
        return json({ ok: true, settings, status: core.snapshot() })
      },
    },
    {
      path: `${API_PREFIX}/notify-test`,
      methods: ['POST'],
      fetch: async () => {
        core.notifyTest()
        return json({ ok: true, status: core.snapshot() })
      },
    },
    {
      path: `${API_PREFIX}/incidents`,
      methods: ['GET'],
      fetch: async () => {
        const incidents = await listIncidents(dataDir)
        return json({ ok: true, incidents })
      },
    },
    {
      path: `${API_PREFIX}/report`,
      methods: ['GET'],
      fetch: async (request) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('id') ?? ''
        if (!/^[A-Za-z0-9._-]+$/.test(id)) return json({ ok: false, error: 'invalid-id' }, 400)
        const reportPath = path.join(dataDir, 'incidents', id, '诊断报告.md')
        try {
          const text = await readFile(reportPath, 'utf8')
          return json({ ok: true, id, path: reportPath, text })
        } catch {
          return json({ ok: false, error: 'not-found', id, path: reportPath }, 404)
        }
      },
    },
  ]

  for (const route of routes) {
    ctx.effect(
      () =>
        ctx.connection.fetch.register({
          path: route.path,
          methods: route.methods,
          requestBody: 'buffered',
          fetch: route.fetch,
        }),
      `network-guard: route ${route.path}`,
    )
  }

  restartLoop()
  void core.tick('startup')
  ctx.logger?.info?.(`[network-guard] 已启用（v${VERSION}），探测 ${core.settings.probeUrl} 每 ${Math.round(core.settings.probeIntervalMs / 1000)}s，止损=${core.settings.cutoffEnabled ? '开' : '关'}`)
}

/**
 * 列出历史事故（读 incidents.jsonl + 报告文件是否存在）。
 * @param {string} dataDir 数据目录
 * @returns {Promise<Array<object>>}
 */
async function listIncidents(dataDir) {
  const summaryFile = path.join(dataDir, 'incidents.jsonl')
  const incidentsDir = path.join(dataDir, 'incidents')
  const rows = []
  try {
    const content = await readFile(summaryFile, 'utf8')
    for (const line of content.split('\n')) {
      const text = line.trim()
      if (!text) continue
      try {
        rows.push(JSON.parse(text))
      } catch {
        /* 忽略损坏行 */
      }
    }
  } catch {
    /* 无历史 */
  }
  rows.sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')))
  const out = []
  for (const row of rows.slice(0, 20)) {
    const reportPath = path.join(incidentsDir, String(row.id ?? ''), '诊断报告.md')
    out.push({ ...row, hasReport: existsSync(reportPath), reportPath: existsSync(reportPath) ? reportPath : null })
  }
  return out
}
