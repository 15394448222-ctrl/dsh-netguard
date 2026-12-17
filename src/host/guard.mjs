/**
 * 网络守护核心状态机（宿主端，纯逻辑、无 DSH 依赖、可单测）。
 *
 * 职责：
 * 1. 周期探测 → 维护 online / degraded / offline 三态与探测历史；
 * 2. 状态由好变坏时开启「事故」（incident）并通知，恢复时收口并通知；
 * 3. 拦截 agent/request-error：网络类失败（TRANSPORT/TIMEOUT）时快速复核，
 *    确认断网则「止损」——不调用 next()、终止本轮，避免空耗 5 次重试；
 * 4. 记录传输失败、通知、事件，供客户端面板展示。
 *
 * 设计依据见 docs/事故复盘-2026-11-16.md 与 research/host-api.md。
 * 注意：本模块只读网络状态，绝不连接/断开 VPN、不改路由/DNS/hosts。
 *
 * @module dsh-network-guard/guard
 */

/** 视为「网络类失败」的失败码：这些才可能触发止损。 */
export const NETWORK_FAILURE_CODES = new Set(['TRANSPORT', 'TIMEOUT'])

/** 默认配置。 */
export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  probeUrl: 'https://api.deepseek.com/',
  probeIntervalMs: 20000,
  probeTimeoutMs: 4000,
  failThreshold: 2,
  recoverThreshold: 1,
  notifySystem: true,
  notifyRecovery: true,
  notifyTransport: true,
  cutoffEnabled: true,
  autoDiagnose: true,
  historyLimit: 120,
  maxTransportErrors: 40,
  maxNotifications: 40,
})

/** 各通知类型的最小间隔（毫秒），避免刷屏。 */
const NOTIFY_MIN_INTERVAL = {
  offline: 60_000,
  transport: 120_000,
  cutoff: 90_000,
  recovery: 20_000,
  test: 0,
}

/**
 * 归一化配置：只接受已知字段并夹在合理范围内，脏值回落到默认值。
 * @param {object} input 外部传入的配置片段
 * @param {object} base 基准配置（通常是当前生效配置）
 * @returns {object} 新配置
 */
export function normalizeSettings(input, base = DEFAULT_SETTINGS) {
  const out = { ...base }
  const src = input && typeof input === 'object' ? input : {}
  const clamp = (value, min, max, fallback) => {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, Math.round(n)))
  }
  if (typeof src.enabled === 'boolean') out.enabled = src.enabled
  if (typeof src.probeUrl === 'string' && /^https?:\/\//.test(src.probeUrl.trim())) {
    out.probeUrl = src.probeUrl.trim()
  }
  out.probeIntervalMs = clamp(src.probeIntervalMs, 5000, 600000, out.probeIntervalMs)
  out.probeTimeoutMs = clamp(src.probeTimeoutMs, 1000, 15000, out.probeTimeoutMs)
  out.failThreshold = clamp(src.failThreshold, 1, 10, out.failThreshold)
  out.recoverThreshold = clamp(src.recoverThreshold, 1, 10, out.recoverThreshold)
  for (const key of ['notifySystem', 'notifyRecovery', 'notifyTransport', 'cutoffEnabled', 'autoDiagnose']) {
    if (typeof src[key] === 'boolean') out[key] = src[key]
  }
  out.historyLimit = clamp(src.historyLimit, 20, 600, out.historyLimit)
  out.maxTransportErrors = clamp(src.maxTransportErrors, 5, 200, out.maxTransportErrors)
  out.maxNotifications = clamp(src.maxNotifications, 5, 200, out.maxNotifications)
  return out
}

/** 毫秒 → 可读时长。 */
export function formatDuration(ms) {
  const num = Number(ms)
  if (!Number.isFinite(num) || num < 0) return '-'
  if (num < 1000) return `${Math.round(num)}ms`
  if (num < 60_000) return `${(num / 1000).toFixed(1)}s`
  const min = Math.floor(num / 60_000)
  return `${min}分${Math.round((num % 60_000) / 1000)}秒`
}

/** 从 URL 取 host（失败时原样返回）。 */
export function hostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return String(url)
  }
}

/** 把错误压成一行短文本。 */
function shortError(result) {
  const text = result?.errorChain ?? result?.error ?? 'unknown'
  return String(text).replace(/\s+/g, ' ').slice(0, 240)
}

/**
 * 创建守护核心。
 *
 * @param {object} deps 依赖注入，便于单测
 * @param {() => Promise<object>} deps.probe 正常探测（带完整超时）
 * @param {() => Promise<object>} deps.fastProbe 快速探测（止损前复核，约 2s）
 * @param {() => Promise<object>} [deps.diagnostics] 只读取证
 * @param {object} [deps.store] 事故存储（begin/note/finish；可选 updateSnapshot）
 * @param {(payload: object) => void} [deps.notify] 通知出口（macOS 通知由入口实现）
 * @param {() => number} [deps.now] 时钟
 * @param {object} [deps.logger] console 风格日志
 * @param {object} [deps.settings] 初始配置
 * @param {string|null} [deps.version] 插件版本
 */
export function createGuardCore(deps = {}) {
  const now = deps.now ?? (() => Date.now())
  const logger = deps.logger ?? console
  const store = deps.store ?? null
  const version = deps.version ?? null
  if (typeof deps.probe !== 'function' || typeof deps.fastProbe !== 'function') {
    throw new TypeError('createGuardCore: probe 与 fastProbe 必须是函数')
  }

  let settings = normalizeSettings(deps.settings ?? {}, DEFAULT_SETTINGS)

  const state = {
    startedAt: now(),
    status: 'unknown', // unknown | online | degraded | offline
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    lastProbe: null,
    history: [],
    fastProbe: null,
    lastDiagnostics: null,
    activeIncident: null,
    incidents: [],
    transportErrors: [],
    cutoffs: 0,
    notifications: [],
    events: [],
    lastNotifyAt: Object.create(null),
    tickInFlight: false,
    fastProbeInFlight: false,
  }

  function pushCapped(list, item, limit) {
    list.push(item)
    while (list.length > limit) list.shift()
    return list
  }

  function recordEvent(kind, text, extra = {}) {
    pushCapped(state.events, { at: now(), kind, text, ...extra }, 120)
  }

  function recordNotification(kind, title, body, extra = {}) {
    const minInterval = NOTIFY_MIN_INTERVAL[kind] ?? 60_000
    const last = state.lastNotifyAt[kind] ?? 0
    const at = now()
    const throttled = at - last < minInterval
    const entry = { at, kind, title, body, throttled, ...extra }
    pushCapped(state.notifications, entry, settings.maxNotifications)
    if (throttled) return { ...entry, sent: false }
    state.lastNotifyAt[kind] = at
    try {
      deps.notify?.({ at, kind, title, body, ...extra })
    } catch (error) {
      logger.warn?.('[network-guard] notify failed: %s', String(error))
    }
    return { ...entry, sent: true }
  }

  function recordProbe(result, source) {
    const item = {
      ok: result?.ok === true,
      phase: result?.phase ?? 'unknown',
      dnsMs: result?.dnsMs ?? 0,
      connectMs: result?.connectMs ?? 0,
      tlsMs: result?.tlsMs ?? 0,
      totalMs: result?.totalMs ?? 0,
      ...(result?.status === undefined ? {} : { status: result.status }),
      ...(result?.error === undefined ? {} : { error: String(result.error).slice(0, 300) }),
      ...(result?.errorChain === undefined ? {} : { errorChain: String(result.errorChain).slice(0, 600) }),
      ...(result?.target === undefined ? {} : { target: result.target }),
      ...(result?.host === undefined ? {} : { host: result.host }),
      ...(result?.ip === undefined ? {} : { ip: result.ip }),
      source,
      at: Number(result?.at) > 0 ? Number(result.at) : now(),
    }
    state.lastProbe = item
    if (source === 'fast') state.fastProbe = item
    pushCapped(state.history, item, settings.historyLimit)
    return item
  }

  function incidentDir() {
    return store?.dir ?? null
  }

  /**
   * 开启一次事故（已有活动事故则不重复开启）。
   * @param {'probe'|'transport'|'manual'} trigger 触发源
   * @param {object} [extra] 现场附加信息
   * @returns {Promise<object>} 活动事故对象
   */
  async function beginIncident(trigger, extra = {}) {
    if (state.activeIncident) return state.activeIncident
    const startedAt = now()
    const incident = { id: null, startedAt, trigger, reportPath: null }
    state.activeIncident = incident
    const snapshot = {
      trigger,
      startedAt,
      version,
      probes: state.history.slice(-8),
      diagnostics: state.lastDiagnostics,
      sessions: extra.sessionId ?? null,
      details: { ...extra, settings: { ...settings } },
    }
    try {
      const id = await store?.begin?.(snapshot)
      if (typeof id === 'string') incident.id = id
    } catch (error) {
      logger.warn?.('[network-guard] incident begin failed: %s', String(error))
    }
    if (!incident.id) incident.id = `local-${startedAt}`
    pushCapped(state.incidents, { id: incident.id, startedAt, trigger, status: 'active' }, 30)
    recordEvent('incident', `事故开始：${trigger === 'probe' ? '周期探测失败' : trigger === 'transport' ? '会话传输失败' : trigger}`, { incidentId: incident.id })
    if (settings.autoDiagnose && typeof deps.diagnostics === 'function') {
      void captureDiagnostics(incident)
    }
    return incident
  }

  /** 异步补采环境体检，写入事故快照/笔记（不阻塞通知）。 */
  async function captureDiagnostics(incident) {
    try {
      const diag = await deps.diagnostics()
      state.lastDiagnostics = diag
      const id = incident?.id
      if (!id) return
      if (typeof store?.updateSnapshot === 'function') {
        await store.updateSnapshot(id, { diagnostics: diag })
      } else if (typeof store?.note === 'function') {
        await store.note(id, `## 环境体检\n\n\`\`\`json\n${JSON.stringify(diag, null, 2)}\n\`\`\``)
      }
      recordEvent('diagnostics', '自动体检完成', { incidentId: id })
    } catch (error) {
      logger.warn?.('[network-guard] diagnostics failed: %s', String(error))
    }
  }

  /**
   * 收口当前事故（网络恢复时调用）。
   * @param {('recovered'|'stopped'|string)} outcome 结果
   * @returns {Promise<{durationMs:number, reportPath:string|null}|null>}
   */
  async function endIncident(outcome = 'recovered') {
    const active = state.activeIncident
    if (!active) return null
    const recoveredAt = now()
    const durationMs = Math.max(0, recoveredAt - active.startedAt)
    let reportPath = null
    try {
      const result = await store?.finish?.(active.id, { recoveredAt, durationMs, outcome })
      reportPath = result?.reportPath ?? null
    } catch (error) {
      logger.warn?.('[network-guard] incident finish failed: %s', String(error))
    }
    const row = state.incidents.find((item) => item.id === active.id)
    if (row) {
      row.status = outcome
      row.recoveredAt = recoveredAt
      row.durationMs = durationMs
      row.reportPath = reportPath
    }
    state.activeIncident = null
    recordEvent('incident', `事故结束：${outcome === 'recovered' ? '网络恢复' : outcome}（持续 ${formatDuration(durationMs)}）`, { incidentId: active.id })
    return { durationMs, reportPath }
  }

  /** 根据一次探测结果推进三态与事故生命周期。 */
  async function applyProbe(result) {
    if (result.ok) {
      state.consecutiveSuccesses += 1
      state.consecutiveFailures = 0
      if (state.status === 'offline') {
        if (state.consecutiveSuccesses >= settings.recoverThreshold) {
          state.status = 'online'
          const ended = await endIncident('recovered')
          if (settings.notifyRecovery) {
            recordNotification(
              'recovery',
              'DSH 网络守护：网络已恢复',
              `到 ${hostOf(settings.probeUrl)} 的探测恢复（${Math.round(result.totalMs ?? 0)}ms）` +
                `${ended?.durationMs ? `，本次故障持续 ${formatDuration(ended.durationMs)}` : ''}。可以回到会话重试了。`,
              { reportPath: ended?.reportPath ?? null },
            )
          }
          recordEvent('probe', `网络恢复：${Math.round(result.totalMs ?? 0)}ms`)
        }
      } else {
        state.status = 'online'
        if (state.activeIncident) await endIncident('recovered')
      }
      return
    }

    state.consecutiveFailures += 1
    state.consecutiveSuccesses = 0
    if (state.status === 'offline') {
      recordEvent('probe', `仍在离线：${shortError(result)}`)
      return
    }

    if (state.consecutiveFailures >= settings.failThreshold) {
      state.status = 'offline'
      const incident = await beginIncident('probe')
      recordEvent('probe', `探测失败 ${state.consecutiveFailures} 次：${shortError(result)}`)
      recordNotification(
        'offline',
        'DSH 网络守护：网络不可用',
        `连续 ${state.consecutiveFailures} 次探测 ${hostOf(settings.probeUrl)} 失败（${result.phase} 阶段：${shortError(result)}）。` +
          `已自动取证${incidentDir() ? `，报告目录：${incidentDir()}/incidents` : ''}；网络恢复后会再通知你。`,
      )
      return
    }

    state.status = 'degraded'
    recordEvent('probe', `探测失败 ${state.consecutiveFailures}/${settings.failThreshold}：${shortError(result)}`)
  }

  /** 是否已有足够新鲜、足够可信的结论判定「当前断网」。 */
  async function ensureOfflineForCutoff() {
    const last = state.lastProbe
    if (last && now() - last.at <= 5000) return last.ok === false
    if (state.fastProbeInFlight) return state.status === 'offline'
    state.fastProbeInFlight = true
    try {
      const result = await deps.fastProbe()
      recordProbe(result, 'fast')
      recordEvent('probe', `止损前复核：${result.ok ? '网络通' : `断网（${shortError(result)}）`}`)
      if (result.ok) {
        if (state.status === 'unknown') state.status = 'online'
      } else if (state.status !== 'offline') {
        state.status = 'offline'
      }
      return result.ok !== true
    } catch (error) {
      logger.warn?.('[network-guard] fast probe failed: %s', String(error))
      return state.status === 'offline'
    } finally {
      state.fastProbeInFlight = false
    }
  }

  /**
   * 周期探测（由入口的定时器调用）。
   * @param {'startup'|'timer'|'manual'} [trigger]
   */
  async function tick(trigger = 'timer') {
    if (state.tickInFlight) return state.lastProbe
    state.tickInFlight = true
    try {
      const result = await deps.probe()
      const item = recordProbe(result, trigger === 'manual' ? 'manual' : 'timer')
      await applyProbe(item)
      return item
    } catch (error) {
      const item = recordProbe(
        { ok: false, phase: 'probe', error: String(error), errorChain: String(error), totalMs: 0 },
        trigger === 'manual' ? 'manual' : 'timer',
      )
      await applyProbe(item)
      return item
    } finally {
      state.tickInFlight = false
    }
  }

  /**
   * agent/request-error 拦截器（waterfall 监听器）。
   * 网络类失败且确认断网时：返回 undefined 终止本轮（不调用 next，止损）。
   * 否则调用 next() 交还 DSH 原有重试逻辑。
   *
   * @param {object} payload { agent, turn, step, provider, failure, retryPolicy, signal }
   * @param {() => Promise<unknown>} next DSH waterfall 下游
   */
  async function onRequestError(payload, next) {
    const failure = payload?.failure ?? {}
    const code = String(failure.code ?? '')
    if (!NETWORK_FAILURE_CODES.has(code)) return next()

    const entry = {
      at: now(),
      sessionId: typeof payload?.agent?.id === 'string' ? payload.agent.id : null,
      provider: payload?.provider ?? null,
      turn: payload?.turn ?? null,
      step: payload?.step ?? null,
      code,
      message: String(failure.message ?? '').slice(0, 300),
      cutoff: false,
    }
    pushCapped(state.transportErrors, entry, settings.maxTransportErrors)

    if (!settings.enabled) return next()

    let offline = state.status === 'offline'
    if (settings.cutoffEnabled) offline = await ensureOfflineForCutoff()

    if (settings.cutoffEnabled && offline) {
      entry.cutoff = true
      state.cutoffs += 1
      if (state.status !== 'offline') state.status = 'offline'
      const incident = await beginIncident('transport', { sessionId: entry.sessionId, code, provider: entry.provider })
      recordEvent('cutoff', `已止损：会话 ${entry.sessionId ?? '?'} 的请求因网络故障失败，未再重试（${code}）`, { incidentId: incident.id })
      recordNotification(
        'cutoff',
        'DSH 网络守护：已止损（不再重试）',
        `会话 ${entry.sessionId ?? ''} 的模型请求失败（${code}），网络复核不可用，已终止本轮、不再空耗重试。` +
          `已自动取证${incidentDir() ? `，报告：${incidentDir()}/incidents` : ''}；网络恢复后再试。`,
        { incidentId: incident.id },
      )
      return undefined
    }

    if (settings.notifyTransport) {
      recordNotification(
        'transport',
        'DSH 网络守护：检测到一次传输失败',
        `会话 ${entry.sessionId ?? ''} 的请求失败（${code}）：${entry.message}。${offline ? '' : '网络复核正常，已交由 DSH 原有重试处理。'}`,
      )
    }
    recordEvent('transport', `传输失败（${code}）${offline ? '，网络不可用' : '，网络正常'}`)
    return next()
  }

  /** 运行一次完整只读体检。 */
  async function diagnose() {
    if (typeof deps.diagnostics !== 'function') return null
    const diag = await deps.diagnostics()
    state.lastDiagnostics = diag
    const active = state.activeIncident
    if (active?.id) {
      try {
        if (typeof store?.updateSnapshot === 'function') await store.updateSnapshot(active.id, { diagnostics: diag })
        else await store?.note?.(active.id, `## 手动体检\n\n\`\`\`json\n${JSON.stringify(diag, null, 2)}\n\`\`\``)
      } catch (error) {
        logger.warn?.('[network-guard] incident note failed: %s', String(error))
      }
    }
    recordEvent('diagnostics', '手动体检完成')
    return diag
  }

  /** 更新配置并返回归一化后的结果。 */
  function updateSettings(patch) {
    settings = normalizeSettings(patch, settings)
    recordEvent('settings', '配置已更新')
    return { ...settings }
  }

  /** 发送一条测试通知（绕过节流）。 */
  function notifyTest() {
    return recordNotification('test', 'DSH 网络守护：通知通道正常', `这是一条测试通知（${new Date().toLocaleTimeString('zh-CN', { hour12: false })}）。正式告警会在网络异常/止损/恢复时自动发送。`)
  }

  /** 供客户端展示的状态快照。 */
  function snapshot() {
    return {
      version,
      at: now(),
      startedAt: state.startedAt,
      status: state.status,
      settings: { ...settings },
      lastProbe: state.lastProbe,
      history: state.history.slice(-120),
      transportErrors: state.transportErrors.slice(-settings.maxTransportErrors),
      cutoffs: state.cutoffs,
      activeIncident: state.activeIncident ? { ...state.activeIncident } : null,
      incidents: state.incidents.slice(0, 20),
      notifications: state.notifications.slice(-settings.maxNotifications).reverse(),
      events: state.events.slice(-60).reverse(),
      lastDiagnostics: state.lastDiagnostics,
      consecutiveFailures: state.consecutiveFailures,
      consecutiveSuccesses: state.consecutiveSuccesses,
      probeUrl: settings.probeUrl,
      host: hostOf(settings.probeUrl),
      incidentsDir: incidentDir(),
    }
  }

  return {
    tick,
    onRequestError,
    diagnose,
    updateSettings,
    notifyTest,
    snapshot,
    // 测试用
    _state: state,
    _internals: { applyProbe, beginIncident, endIncident, ensureOfflineForCutoff, recordProbe, captureDiagnostics },
    get settings() {
      return settings
    },
  }
}
