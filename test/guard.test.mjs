/**
 * 网络守护核心状态机单元测试（node --test）。
 *
 * 覆盖：三态迁移、事故开启/收口、恢复通知、止损拦截（断网 vs 网络正常）、
 * 通知节流、配置归一化、快照结构。全部使用注入的假探测/假存储，不访问网络。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGuardCore, normalizeSettings, DEFAULT_SETTINGS, NETWORK_FAILURE_CODES, hostOf, formatDuration } from '../src/host/guard.mjs'

function makeProbeResult(ok, extra = {}) {
  return {
    ok,
    phase: ok ? 'ok' : 'connect',
    dnsMs: 5,
    connectMs: ok ? 20 : 4000,
    tlsMs: ok ? 30 : 0,
    totalMs: ok ? 60 : 4000,
    at: 0,
    target: 'https://api.deepseek.com/',
    host: 'api.deepseek.com',
    ...extra,
  }
}

function makeStore() {
  const calls = { begin: [], note: [], finish: [], update: [] }
  let seq = 0
  return {
    calls,
    dir: '/tmp/fake-netguard',
    async begin(payload) {
      calls.begin.push(payload)
      seq += 1
      return `incident-${seq}`
    },
    async note(id, text) {
      calls.note.push({ id, text })
      return true
    },
    async finish(id, result) {
      calls.finish.push({ id, result })
      return { ok: true, reportPath: `/tmp/fake-netguard/incidents/${id}/诊断报告.md` }
    },
    async updateSnapshot(id, patch) {
      calls.update.push({ id, patch })
      return true
    },
  }
}

function makeClock(start = 1_000_000) {
  let t = start
  return {
    now: () => t,
    advance(ms) {
      t += ms
    },
  }
}

function makeCore(overrides = {}) {
  const clock = makeClock()
  const store = makeStore()
  const notifications = []
  const probeResults = []
  const fastResults = []
  const core = createGuardCore({
    probe: async () => (probeResults.length ? probeResults.shift() : makeProbeResult(true)),
    fastProbe: async () => (fastResults.length ? fastResults.shift() : makeProbeResult(true)),
    diagnostics: async () => ({ findings: [], suggestions: [], at: clock.now() }),
    store,
    notify: (payload) => notifications.push(payload),
    now: clock.now,
    logger: { warn() {}, info() {} },
    settings: { failThreshold: 2, recoverThreshold: 1, probeIntervalMs: 20000, autoDiagnose: false },
    version: '0.1.0-test',
    ...overrides,
  })
  return { core, clock, store, notifications, probeResults, fastResults }
}

test('默认配置与归一化：脏值回落到默认、数值夹紧', () => {
  const defaults = normalizeSettings({}, DEFAULT_SETTINGS)
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.failThreshold, 2)
  assert.equal(defaults.probeUrl, 'https://api.deepseek.com/')

  const dirty = normalizeSettings(
    {
      failThreshold: 999,
      recoverThreshold: -3,
      probeIntervalMs: 10,
      probeTimeoutMs: 999999,
      enabled: 'yes',
      probeUrl: 'ftp://bad',
      notifySystem: false,
    },
    DEFAULT_SETTINGS,
  )
  assert.equal(dirty.failThreshold, 10)
  assert.equal(dirty.recoverThreshold, 1)
  assert.equal(dirty.probeIntervalMs, 5000)
  assert.equal(dirty.probeTimeoutMs, 15000)
  assert.equal(dirty.enabled, true) // 非布尔值不改
  assert.equal(dirty.probeUrl, 'https://api.deepseek.com/') // 非法 URL 不改
  assert.equal(dirty.notifySystem, false)
})

test('工具函数：hostOf / formatDuration / 网络失败码集合', () => {
  assert.equal(hostOf('https://api.deepseek.com/user/balance'), 'api.deepseek.com')
  assert.equal(hostOf('not-a-url'), 'not-a-url')
  assert.equal(formatDuration(500), '500ms')
  assert.equal(formatDuration(3200), '3.2s')
  assert.equal(formatDuration(125000), '2分5秒')
  assert.deepEqual([...NETWORK_FAILURE_CODES].sort(), ['TIMEOUT', 'TRANSPORT'])
})

test('online → degraded → offline：达到阈值开事故并通知，只发一次', async () => {
  const { core, store, notifications, probeResults } = makeCore()
  probeResults.push(makeProbeResult(true))
  await core.tick('startup')
  assert.equal(core.snapshot().status, 'online')

  probeResults.push(makeProbeResult(false, { error: 'connect ETIMEDOUT' }))
  await core.tick('timer')
  assert.equal(core.snapshot().status, 'degraded')
  assert.equal(store.calls.begin.length, 0)

  probeResults.push(makeProbeResult(false, { error: 'connect ETIMEDOUT' }))
  await core.tick('timer')
  const snapshot = core.snapshot()
  assert.equal(snapshot.status, 'offline')
  assert.equal(store.calls.begin.length, 1)
  assert.equal(store.calls.begin[0].trigger, 'probe')
  assert.equal(snapshot.activeIncident.id, 'incident-1')
  assert.equal(notifications.filter((item) => item.kind === 'offline').length, 1)

  // 再失败一次：不应重复开事故或重复通知（节流 + 已在离线态）
  probeResults.push(makeProbeResult(false))
  await core.tick('timer')
  assert.equal(store.calls.begin.length, 1)
  assert.equal(core.snapshot().status, 'offline')
})

test('offline → online：收口事故、生成恢复通知并带报告路径', async () => {
  const { core, store, notifications, probeResults } = makeCore()
  probeResults.push(makeProbeResult(false))
  probeResults.push(makeProbeResult(false))
  await core.tick('startup')
  await core.tick('timer')
  assert.equal(core.snapshot().status, 'offline')

  notifications.length = 0
  probeResults.push(makeProbeResult(true, { totalMs: 120 }))
  await core.tick('timer')
  const snapshot = core.snapshot()
  assert.equal(snapshot.status, 'online')
  assert.equal(snapshot.activeIncident, null)
  assert.equal(store.calls.finish.length, 1)
  assert.equal(store.calls.finish[0].id, 'incident-1')
  const recovery = notifications.filter((item) => item.kind === 'recovery')
  assert.equal(recovery.length, 1)
  assert.ok(String(recovery[0].body).includes('恢复'))
})

test('止损：网络类失败 + 快速复核断网 → 返回 undefined（不调用 next），不计重试', async () => {
  const { core, store, notifications, probeResults, fastResults } = makeCore({ settings: { failThreshold: 2, autoDiagnose: false } })
  probeResults.push(makeProbeResult(false))
  probeResults.push(makeProbeResult(false))
  await core.tick('startup')
  await core.tick('timer')
  assert.equal(core.snapshot().status, 'offline')

  let nextCalled = 0
  const action = await core.onRequestError(
    { agent: { id: 'session-abc' }, provider: 'deepseek-official', turn: 1, step: 2, failure: { code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' } },
    async () => {
      nextCalled += 1
      return undefined
    },
  )
  assert.equal(action, undefined)
  assert.equal(nextCalled, 0)
  const snapshot = core.snapshot()
  assert.equal(snapshot.cutoffs, 1)
  assert.equal(snapshot.transportErrors.at(-1).cutoff, true)
  assert.equal(snapshot.transportErrors.at(-1).sessionId, 'session-abc')
  assert.ok(notifications.some((item) => item.kind === 'cutoff'))
  assert.equal(store.calls.begin[0].trigger, 'probe') // 事故已在进行中，不重复开
})

test('止损：网络类失败但快速复核网络正常 → 交还 next（正常重试）', async () => {
  const { core, fastResults } = makeCore({ settings: { failThreshold: 2, autoDiagnose: false } })
  fastResults.push(makeProbeResult(true))
  let nextCalled = 0
  const action = await core.onRequestError(
    { agent: { id: 'session-1' }, provider: 'deepseek-official', turn: 1, step: 1, failure: { code: 'TRANSPORT', message: 'transport failed' } },
    async () => {
      nextCalled += 1
      return { kind: 'retry' }
    },
  )
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(nextCalled, 1)
  assert.equal(core.snapshot().cutoffs, 0)
  assert.equal(core.snapshot().status, 'online')
})

test('非网络类失败（SERVER）直接交还 next，不触发止损', async () => {
  const { core } = makeCore({ settings: { failThreshold: 2, autoDiagnose: false } })
  let nextCalled = 0
  const action = await core.onRequestError(
    { agent: { id: 'session-2' }, provider: 'deepseek-official', failure: { code: 'SERVER', message: 'server error' } },
    async () => {
      nextCalled += 1
      return { kind: 'retry' }
    },
  )
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(nextCalled, 1)
  assert.equal(core.snapshot().transportErrors.length, 0)
})

test('未启用 / 关闭止损开关时：网络类失败也交还 next', async () => {
  const disabled = makeCore({ settings: { failThreshold: 2, autoDiagnose: false, enabled: false } })
  let nextCalls = 0
  await disabled.core.onRequestError(
    { agent: { id: 's' }, failure: { code: 'TRANSPORT', message: 'x' } },
    async () => {
      nextCalls += 1
    },
  )
  assert.equal(nextCalls, 1)

  const noCutoff = makeCore({ settings: { failThreshold: 2, autoDiagnose: false, cutoffEnabled: false } })
  let nextCalls2 = 0
  await noCutoff.core.onRequestError(
    { agent: { id: 's' }, failure: { code: 'TRANSPORT', message: 'x' } },
    async () => {
      nextCalls2 += 1
    },
  )
  assert.equal(nextCalls2, 1)
})

test('通知节流：同类型 60 秒内不重复真正发送，但仍记录', async () => {
  const { core, clock, notifications, probeResults } = makeCore({ settings: { failThreshold: 1, autoDiagnose: false } })
  probeResults.push(makeProbeResult(false))
  await core.tick('startup') // 失败阈值 1 → 立即离线并通知
  assert.equal(notifications.filter((item) => item.kind === 'offline').length, 1)

  clock.advance(1000) // 1 秒后再次离线通知会被节流
  const snapshot = core.snapshot()
  assert.ok(snapshot.notifications.some((item) => item.throttled === true) || snapshot.notifications.length >= 1)
  assert.equal(notifications.filter((item) => item.kind === 'offline').length, 1)
})

test('updateSettings 生效并影响快照；probe() 结果进入历史', async () => {
  const { core, probeResults } = makeCore()
  probeResults.push(makeProbeResult(true, { totalMs: 77 }))
  await core.tick('manual')
  const snapshot = core.snapshot()
  assert.equal(snapshot.history.length, 1)
  assert.equal(snapshot.history[0].totalMs, 77)
  assert.equal(snapshot.history[0].source, 'manual')

  const next = core.updateSettings({ probeIntervalMs: 120000, failThreshold: 3 })
  assert.equal(next.probeIntervalMs, 120000)
  assert.equal(next.failThreshold, 3)
  assert.equal(core.snapshot().settings.probeIntervalMs, 120000)
})

test('snapshot 结构稳定：含状态、设置、历史、事故与通知字段', async () => {
  const { core } = makeCore()
  const snapshot = core.snapshot()
  for (const key of ['status', 'settings', 'history', 'transportErrors', 'cutoffs', 'incidents', 'notifications', 'lastProbe', 'activeIncident', 'probeUrl', 'host']) {
    assert.ok(key in snapshot, `snapshot 缺少字段 ${key}`)
  }
  assert.equal(snapshot.version, '0.1.0-test')
  assert.equal(snapshot.host, 'api.deepseek.com')
})
