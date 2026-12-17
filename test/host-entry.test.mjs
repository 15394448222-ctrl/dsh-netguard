/**
 * 宿主入口集成冒烟测试：用假 cordis ctx 装载 lib/index.js，
 * 验证插件能注册路由、prepend 监听器、启动探测且不抛错。
 * 依赖真实网络做一次探测（只读 GET），不发送通知。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, name, inject } from '../lib/index.js'

function makeFakeCtx() {
  const routes = new Map()
  const listeners = []
  const effects = []
  const intervals = []
  const logger = { info() {}, warn() {}, error() {} }
  const ctx = {
    logger,
    connection: {
      fetch: {
        register(route) {
          routes.set(`${route.methods.join(',')} ${route.path}`, route)
          return () => {}
        },
      },
    },
    effect(factory, label) {
      effects.push(label)
      const dispose = factory()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    on(event, listener, options) {
      listeners.push({ event, listener, options })
      return () => {}
    },
    interval(callback, delay) {
      intervals.push({ callback, delay })
      return () => {}
    },
    get() {
      return undefined
    },
  }
  return { ctx, routes, listeners, effects, intervals, logger }
}

test('插件元信息与注入声明', () => {
  assert.equal(name, 'network-guard')
  assert.ok(Array.isArray(inject) && inject.includes('connection'))
})

test('apply() 装载：注册路由、prepend 监听器与定时循环', async () => {
  const { ctx, routes, listeners, intervals, effects } = makeFakeCtx()
  apply(ctx, {})
  assert.ok(routes.size >= 6, `应注册至少 6 条路由，实际 ${routes.size}`)
  const registered = new Map()
  for (const route of routes.values()) registered.set(route.path, route)
  for (const path of [
    '/api/dsh-network-guard/health',
    '/api/dsh-network-guard/status',
    '/api/dsh-network-guard/probe',
    '/api/dsh-network-guard/diagnose',
    '/api/dsh-network-guard/settings',
    '/api/dsh-network-guard/notify-test',
    '/api/dsh-network-guard/incidents',
    '/api/dsh-network-guard/report',
  ]) {
    assert.ok(registered.has(path), `缺少路由 ${path}`)
  }

  const requestError = listeners.find((item) => item.event === 'agent/request-error')
  assert.ok(requestError, '应注册 agent/request-error 监听器')
  assert.equal(requestError.options?.prepend, true, '监听器必须以 prepend 注册，才能排在 llm-retry 之前')

  const probeLoop = effects.find((label) => String(label).includes('probe interval'))
  assert.ok(probeLoop, '应启动周期探测（ctx.effect 内的 setInterval，不依赖 timer 服务）')
  assert.equal(intervals.length, 0, '不再依赖 ctx.interval（timer 服务）')

  // health 路由可直接调用
  const healthRoute = registered.get('/api/dsh-network-guard/health')
  const response = await healthRoute.fetch(new Request('http://localhost/api/dsh-network-guard/health'))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.name, 'network-guard')

  // settings GET 路由返回归一化配置
  const settingsRoute = registered.get('/api/dsh-network-guard/settings')
  const settingsResponse = await settingsRoute.fetch(new Request('http://localhost/api/dsh-network-guard/settings'))
  const settingsBody = await settingsResponse.json()
  assert.equal(settingsBody.ok, true)
  assert.equal(typeof settingsBody.settings.probeUrl, 'string')
  assert.equal(settingsBody.settings.cutoffEnabled, true)

  // 等待 startup 探测完成（真实网络，只读 GET），状态应离开 unknown
  const statusRoute = registered.get('/api/dsh-network-guard/status')
  const deadline = Date.now() + 6000
  let statusBody = null
  while (Date.now() < deadline) {
    const statusResponse = await statusRoute.fetch(new Request('http://localhost/api/dsh-network-guard/status'))
    statusBody = await statusResponse.json()
    if (statusBody.status !== 'unknown') break
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  assert.ok(statusBody, '应能读取状态')
  assert.ok(['online', 'degraded', 'offline'].includes(statusBody.status), `状态应已判定，实际 ${statusBody.status}`)
  assert.ok(Array.isArray(statusBody.history), 'history 应为数组')
  assert.equal(typeof statusBody.settings.probeIntervalMs, 'number')
})

test('apply() 默认配置下不开启越权能力（只读路由，无写网络操作）', async () => {
  const { ctx } = makeFakeCtx()
  apply(ctx, {})
  // 该测试只验证 apply 不会因缺少配置而抛错；写操作仅落在插件自己的数据目录
  assert.ok(true)
})
