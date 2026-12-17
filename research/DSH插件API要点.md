# DSH 插件 API 要点（本插件实际依赖的契约）

> 依据：DSH Desktop 0.14.0 / core `@deepseek-ai/dsh` 0.2.2-rc.1。
> asar 内路径前缀：`/Applications/DSH Desktop.app/Contents/Resources/app.asar/node_modules/@deepseek-ai/`。
> 本地可用 `node research/tools/asar-grep.mjs '<正则>'` 检索（PATH 里的 node 是 Electron node，`fs` 原生支持 asar 路径）。

## 1. `agent/request-error` waterfall（止损的关键）

- 签名（`dsh-tool-cordis/lib/types/api-catalog.js:4706`）：
  `'agent/request-error'(payload: { agent, turn, step, provider, failure: LlmFailure, retryPolicy, signal }, next) => Promise<RequestErrorAction>`
- `RequestErrorAction = { kind: 'retry' } | undefined`（同上 `:7833`）。
- 语义（`cordis/lib/index.js:893-918`）：
  - 监听器**外层先执行**，调用 `next()` 委托下一层，不调用则**否决**后续（含 llm-retry）。
  - 不调用 `next()` 并返回 `undefined` → agent-loop 认为本轮失败终止（`dsh-agent-loop/lib/index.js:929-939`）。
  - 不调用 `next()` 并返回 `{kind:'retry'}` → 立即重试（无退避），本插件不使用。
- `ctx.on(name, fn, { prepend: true })`（`cordis/lib/index.js:919-959`）会把监听器插到队首，
  因此本插件能稳定排在 `dsh-llm-retry` 之前接管网络类失败。
- `LlmFailure` 字段只有 `{ message, code, status?, providerRetryAfterMs?, requestId?, offloadImages? }`（无 cause 链）；
  网络类失败码：`TRANSPORT`（provider 包装非 LlmError 异常，`dsh-llm-deepseek/lib/index.js:2170`）、`TIMEOUT`。
- 默认重试策略：`maxRetries=5`，可重试码 `EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT`，
  退避 500ms ~ 10s（`dsh-llm/lib/types/retry-policy.js`）。

## 2. 宿主插件形态

```js
export const name = 'netguard'
export const inject = ['connection']        // 需要 connection.fetch 注册路由
export function apply(ctx, config) { ... }
```

- `ctx.effect(fn, label)`：注册随插件卸载自动清理的资源（返回 disposer）。
- 定时器：**不要用 `ctx.interval`**，它依赖 cordis timer 服务；未在 `inject` 声明 `timer` 时会抛
  `cannot get property "timer" without inject`。本插件在 `ctx.effect` 里用原生 `setInterval`。
- `ctx.logger.info/warn` 可用；`ctx.on(event, fn, options)` 随 fiber 自动清理。

## 3. HTTP 路由（给面板用）

```js
ctx.effect(() => ctx.connection.fetch.register({
  path: '/api/dsh-netguard/status',
  methods: ['GET', 'POST'],
  requestBody: 'buffered',
  fetch: async (request) => new Response(JSON.stringify(data), {
    status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  }),
}), 'netguard: route')
```

- POST 请求体用 `await request.json()` 读取。
- 路由受 DSH 连接服务鉴权：直接 `curl` 会得到 401（浏览器端带 token 正常）。

## 4. 客户端插件与插槽

- 入口：`window.__ModuleLoader__.load({ id, factory })`，`factory(require)` 里 `require('react')`，
  返回 `{ apply, inject: [...] }`；`apply(ctx)` 用 `ctx.get('slots')` / `ctx.get('desktopWorkbenches')`。
- 本插件使用的 slot（契约见 `dsh-cordis-client-runner/lib/client.js` 的 slot 目录）：
  - `sidebar.panellist`（list，图标 props `{size, active}`）→ 左侧栏入口，`main` keyed slot 打开面板
  - `conversation.composer.dock`（list，session 域）→ 输入框下方提示条
  - `sidebar.footer.action`（list，props `{wide}`）→ 侧栏底部状态点
  - `settings.section`（list）→ 设置页「网络守护」分节
  - `slots.inject(name, () => slots.register(options, Component))` 等待宿主插槽声明后再注册。
- `desktopWorkbenches.register({ title, description, icon, category }, Component)` 注册为工作台卡片。

## 5. 安装与踩坑

- 打包：`package.json` 必须有 `dsh.bundle.patch` 与 `dsh.client.platform = 'web'`，否则
  「安装本地工作台」拒绝（"must declare a named, versioned workbench with bundle and client entries"）。
- 安装后 plugin manager 返回 `"application": "applied"`，对应行 `include:<行id>` 为 `active`。
- **踩坑**：bundle patch 的行 `id` 一旦以有缺陷版本被 HMR 加载过，后续同 id 重装会复用旧行并持续报旧错误
  （本项目第一次安装时宿主用了 `ctx.interval`，之后所有重装都报 `cannot get property "timer" without inject`；
  换成新行 id/包名后立刻成功）。
- `peerDependencies: { "@deepseek-ai/cordis": ... }` 会触发 pnpm 缺 peer 警告（不影响运行，本项目已移除）。

## 6. 通知

- 宿主侧用 `child_process.execFile('/usr/bin/osascript', ['-e', 'display notification "<body>" with title "<title>" sound name "Ping"'])`
  发 macOS 通知，实测可用；文本需转义 `\` 与 `"`，并截断长度。
- 客户端 Web Notification 需要浏览器授权，作为备选；本插件以后端 osascript 为主。
