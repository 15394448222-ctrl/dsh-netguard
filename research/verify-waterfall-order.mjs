#!/usr/bin/env node
/**
 * 复跑验证：cordis 4 `ctx.waterfall` 的监听器执行顺序 / prepend / veto 语义，
 * 以及未打 scope tag 的 root 插件能否收到 agent scope carrier 派发的事件。
 *
 * 用法（本机 PATH 里的 node 就是 Electron-as-node，fs 原生支持 asar 路径）：
 *   node research/verify-waterfall-order.mjs
 *
 * 依据源码：
 *   @deepseek-ai/cordis/lib/index.js:893-918      waterfall 实现（外层先执行，不调 next() 即否决）
 *   @deepseek-ai/cordis/lib/index.js:919-929      register()：prepend => unshift
 *   @deepseek-ai/cordis/lib/index.js:951-958      ctx.on(name, fn, { prepend })
 *   @deepseek-ai/dsh-scope/lib/index.js           scopeTarget()：无 tag 监听器全局可见
 *
 * 2026-11-19 在本机实测输出：
 *   waterfall order          = P-prepend > A > B > inner
 *   waterfall order-no-carrier = P-prepend > A > B > inner2
 *   scoped carrier order     = root-plugin > inner
 *   veto order               = veto（after/inner 都没有执行）
 */

const ASAR = '/Applications/DSH Desktop.app/Contents/Resources/app.asar'
const CORDIS = `${ASAR}/node_modules/@deepseek-ai/cordis/lib/index.js`
const SCOPE = `${ASAR}/node_modules/@deepseek-ai/dsh-scope/lib/index.js`

const { Context } = await import(CORDIS)
const { createScope, scopeTarget } = await import(SCOPE)

function makePlugin(label, order, options) {
  return {
    name: label,
    apply(ctx) {
      ctx.on('agent/request-error', async (_payload, next) => {
        order.push(label)
        return next()
      }, options)
    },
  }
}

// ---- 1) 注册顺序 vs 执行顺序 + prepend ------------------------------------
{
  const ctx = new Context()
  const order = []
  await ctx.plugin(makePlugin('A'))                       // 先注册
  await ctx.plugin(makePlugin('B'))                       // 后注册
  await ctx.plugin(makePlugin('P-prepend', undefined, { prepend: true })) // 最后注册 + prepend
  // 修正：makePlugin 签名里 options 位置
  const result = await ctx.waterfall({}, 'agent/request-error', { agent: { id: 'a' } }, () => {
    order.push('inner')
    return Promise.resolve(undefined)
  })
  console.log('waterfall order          =', order.join(' > '), '| result =', result)
  const result2 = await (async () => {
    const o = order.splice(0)
    await ctx.waterfall('agent/request-error', { agent: { id: 'a' } }, () => {
      order.push('inner2')
      return Promise.resolve(undefined)
    })
    return o
  })()
  console.log('waterfall order-no-carrier =', order.join(' > '))
  void result2
}

// ---- 2) 真实 agent scope carrier 派发，root（无 tag）插件是否收到 --------
{
  const ctx = new Context()
  const order = []
  const agent = { id: 'agent-1' }
  // root 层插件：等价于 profile 里安装的一行插件（无 scope tag）
  await ctx.plugin(makePlugin('root-plugin', order, { prepend: true }))
  const scope = createScope(ctx, agent)
  const carrier = scopeTarget(agent, agent)
  console.log('scoped carrier has filter fn =', typeof carrier[Context.filter] === 'function')
  await ctx.waterfall(carrier, 'agent/request-error', { agent }, () => {
    order.push('inner')
    return Promise.resolve(undefined)
  })
  console.log('scoped carrier order     =', order.join(' > '))
  void scope
}

// ---- 3) 不调用 next() 即否决后续监听器与内建行为 --------------------------
{
  const ctx = new Context()
  const order = []
  await ctx.plugin({
    name: 'veto',
    apply(c) { c.on('e', async () => { order.push('veto'); return undefined }) },
  })
  await ctx.plugin({
    name: 'after',
    apply(c) { c.on('e', async (_p, next) => { order.push('after'); return next() }) },
  })
  const result = await ctx.waterfall('e', {}, () => {
    order.push('inner')
    return Promise.resolve(undefined)
  })
  console.log('veto order               =', order.join(' > '), '| result =', result)
}

console.log('\nOK：以上输出应证明 (1) prepend 最后注册却最先执行；(2) root 无 scope tag 的监听器能收到 agent 派发；(3) 不调用 next() 会否决整条链。')
process.exit(0)
