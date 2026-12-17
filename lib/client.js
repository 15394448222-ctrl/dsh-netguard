/**
 * 网络守护 · 客户端入口（dsh-network-guard）
 *
 * 纯浏览器端、无构建，通过 window.__ModuleLoader__.load 注册：
 *  - 左侧栏「网络守护」入口（图标带状态红点）
 *  - 主面板：状态、链路历史、传输失败/止损记录、事故与诊断报告、设置
 *  - 会话输入框下方常驻提示条（仅在网络异常/刚止损时出现）
 *  - 侧栏底部状态点
 *  - 设置页「网络守护」分节（同样的设置表单）
 *
 * 数据来自宿主只读路由 /api/dsh-network-guard/*（轮询）。
 *
 * @module dsh-network-guard/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-netguard',
  factory: (require) => {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef, useCallback } = React

    const PANEL_ID = 'netguard'
    const API = '/api/dsh-network-guard'
    const POLL_MS = 4000

    /** 由 apply() 注入：回到会话（layout.selectPanel(null)）。 */
    let goConversation = () => {}

    // ---------------------------------------------------------------- 状态样式
    const STATUS_META = {
      online: { label: '网络正常', color: '#2f9e44', bg: 'rgba(47,158,68,.12)', dot: '#2f9e44' },
      degraded: { label: '网络波动', color: '#e8590c', bg: 'rgba(232,89,12,.12)', dot: '#f08c00' },
      offline: { label: '网络不可用', color: '#e03131', bg: 'rgba(224,49,49,.12)', dot: '#e03131' },
      unknown: { label: '启动中', color: '#868e96', bg: 'rgba(134,142,150,.12)', dot: '#adb5bd' },
    }

    function statusMeta(status) {
      return STATUS_META[status] || STATUS_META.unknown
    }

    function fmtTime(ms) {
      if (!ms) return '—'
      const d = new Date(ms)
      const p = (n) => String(n).padStart(2, '0')
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }

    function fmtDuration(ms) {
      const n = Number(ms)
      if (!Number.isFinite(n) || n < 0) return '—'
      if (n < 1000) return `${Math.round(n)}ms`
      if (n < 60000) return `${(n / 1000).toFixed(1)}s`
      return `${Math.floor(n / 60000)}分${Math.round((n % 60000) / 1000)}秒`
    }

    function hostOf(url) {
      try {
        return new URL(url).host
      } catch {
        return String(url || '')
      }
    }

    // ---------------------------------------------------------------- 数据轮询
    const store = {
      data: null,
      error: null,
      loading: false,
      lastAt: 0,
      listeners: new Set(),
      timer: null,
      inflight: false,
      subscribe(listener) {
        store.listeners.add(listener)
        store.ensurePolling()
        if (store.data === null) void store.refresh()
        return () => {
          store.listeners.delete(listener)
          if (store.listeners.size === 0) {
            clearInterval(store.timer)
            store.timer = null
          }
        }
      },
      notify() {
        for (const listener of [...store.listeners]) {
          try {
            listener()
          } catch {
            /* 单个组件异常不影响其它组件 */
          }
        }
      },
      ensurePolling() {
        if (store.timer !== null) return
        store.timer = setInterval(() => {
          if (document.hidden) return
          void store.refresh()
        }, POLL_MS)
      },
      async refresh() {
        if (store.inflight) return
        store.inflight = true
        try {
          const response = await fetch(`${API}/status`, { cache: 'no-store' })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          store.data = await response.json()
          store.error = null
          store.lastAt = Date.now()
        } catch (error) {
          store.error = String(error?.message || error)
        } finally {
          store.inflight = false
          store.notify()
        }
      },
    }

    async function apiCall(path, options) {
      const response = await fetch(`${API}${path}`, {
        cache: 'no-store',
        ...options,
        headers: { 'content-type': 'application/json', ...(options?.headers || {}) },
      })
      const text = await response.text()
      let body = null
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        body = { ok: false, error: text.slice(0, 300) }
      }
      if (!response.ok) throw new Error(body?.error || `HTTP ${response.status}`)
      return body
    }

    function useGuard() {
      const [view, setView] = useState({ data: store.data, error: store.error })
      useEffect(() => {
        const unsubscribe = store.subscribe(() =>
          setView({ data: store.data, error: store.error }),
        )
        return unsubscribe
      }, [])
      return {
        data: view.data,
        error: view.error,
        refresh: () => store.refresh(),
      }
    }

    // ---------------------------------------------------------------- 样式注入
    const STYLE_ID = 'dsh-network-guard-style'
    function injectStyles() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = `
        .ng-root { font-size: 13px; line-height: 1.6; color: var(--dsh-text-color, #1f2328); }
        .ng-card { border: 1px solid rgba(128,128,128,.22); border-radius: 12px; padding: 14px 16px; background: rgba(128,128,128,.045); margin-bottom: 12px; }
        .ng-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .ng-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
        .ng-kv { border: 1px solid rgba(128,128,128,.18); border-radius: 10px; padding: 8px 10px; }
        .ng-kv b { display: block; font-size: 12px; opacity: .62; font-weight: 500; margin-bottom: 2px; }
        .ng-num { font-variant-numeric: tabular-nums; font-size: 18px; font-weight: 650; }
        .ng-btn { border: 1px solid rgba(128,128,128,.32); background: transparent; color: inherit; border-radius: 8px; padding: 5px 11px; font-size: 12px; cursor: pointer; }
        .ng-btn:hover { background: rgba(128,128,128,.12); }
        .ng-btn.primary { border-color: rgba(47,158,68,.5); color: #2f9e44; }
        .ng-btn.danger { border-color: rgba(224,49,49,.45); color: #e03131; }
        .ng-btn:disabled { opacity: .45; cursor: default; }
        .ng-input { border: 1px solid rgba(128,128,128,.3); border-radius: 8px; padding: 5px 8px; font-size: 12px; background: transparent; color: inherit; width: 92px; }
        .ng-table { width: 100%; border-collapse: collapse; font-size: 12px; }
        .ng-table th, .ng-table td { text-align: left; padding: 5px 8px; border-bottom: 1px solid rgba(128,128,128,.15); }
        .ng-table th { font-weight: 600; opacity: .7; }
        .ng-muted { opacity: .62; }
        .ng-pill { display: inline-flex; align-items: center; gap: 6px; border-radius: 999px; padding: 2px 10px; font-size: 12px; font-weight: 600; }
        .ng-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
        .ng-pre { font-size: 11px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; max-height: 420px; overflow: auto; border: 1px solid rgba(128,128,128,.2); border-radius: 10px; padding: 10px; background: rgba(0,0,0,.035); }
        .ng-section-title { font-size: 12px; font-weight: 650; letter-spacing: .04em; opacity: .7; margin: 4px 0 8px; }
        .ng-banner { display: flex; align-items: center; gap: 8px; font-size: 12px; padding: 6px 10px; border-radius: 9px; margin: 6px 0; }
        .ng-settings label { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 5px 0; }
        .ng-settings .ng-hint { opacity: .55; font-size: 11px; }
        .ng-scroll { max-height: 240px; overflow: auto; }
        .ng-badge { position: absolute; right: -3px; top: -3px; width: 8px; height: 8px; border-radius: 50%; border: 1.5px solid var(--dsh-sidebar-bg, #fff); }
        .ng-menu-row { display: flex; align-items: center; gap: 8px; width: 100%; box-sizing: border-box; padding: 8px 12px; border: none; border-radius: 8px; background: transparent; color: inherit; font: inherit; font-size: 14px; line-height: 22px; text-align: left; cursor: pointer; }
        .ng-menu-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); }
        .ng-menu-row:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #4d6bfe); outline-offset: -2px; }
        .ng-menu-glyph { display: inline-flex; flex: none; align-items: center; }
        .ng-menu-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .ng-menu-hint { display: inline-flex; align-items: center; margin-left: auto; font-size: 12px; opacity: .85; }
      `
      document.head?.appendChild(style)
    }

    // ---------------------------------------------------------------- 小部件
    function StatusPill({ status, pulse }) {
      const meta = statusMeta(status)
      const dotStyle = { background: meta.dot }
      if (pulse) dotStyle.boxShadow = `0 0 0 3px ${meta.color}44`
      return h(
        'span',
        { className: 'ng-pill', style: { color: meta.color, background: meta.bg } },
        h('span', { className: 'ng-dot', style: dotStyle }),
        meta.label,
      )
    }

    function Sparkline({ history }) {
      const items = Array.isArray(history) ? history.slice(-60) : []
      if (items.length === 0) return h('div', { className: 'ng-muted' }, '还没有探测记录')
      const W = 300
      const Hh = 44
      const barW = Math.max(2, Math.min(7, Math.floor((W - 4) / items.length) - 1))
      const maxMs = Math.max(400, ...items.map((item) => Number(item.totalMs) || 0))
      return h(
        'svg',
        { viewBox: `0 0 ${W} ${Hh + 10}`, width: '100%', height: Hh + 10, role: 'img', 'aria-label': '探测延迟历史' },
        items.map((item, index) => {
          const ms = Number(item.totalMs) || 0
          const height = item.ok ? Math.max(2, Math.round((ms / maxMs) * Hh)) : Hh
          const x = 2 + index * ((W - 4) / items.length)
          const color = item.ok ? (ms > 1500 ? '#f08c00' : '#2f9e44') : '#e03131'
          return h('rect', {
            key: index,
            x,
            y: Hh - height,
            width: barW,
            height,
            rx: 1,
            fill: color,
            opacity: item.ok ? 0.85 : 0.95,
          })
        }),
        h('line', { x1: 0, y1: Hh + 2, x2: W, y2: Hh + 2, stroke: 'rgba(128,128,128,.25)', strokeWidth: 1 }),
      )
    }

    /** 「更多」菜单里的一行：网络守护（点击打开面板）。 */
    function GuardMoreRow(props) {
      const { data } = useGuard()
      const status = data?.status ?? 'unknown'
      const meta = statusMeta(status)
      const alert = status === 'offline' || status === 'degraded'
      const onSelect = () => {
        try {
          props?.onDismiss?.()
        } catch {
          /* 菜单关闭失败不影响导航 */
        }
        try {
          props?.navigate?.()
        } catch (error) {
          console.warn('[dsh-netguard] 打开网络守护面板失败', error)
        }
      }
      return h(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          className: 'ng-menu-row',
          'aria-label': '网络守护',
          title: `网络守护 · ${meta.label}`,
          onClick: onSelect,
        },
        h(
          'span',
          { className: 'ng-menu-glyph', style: { color: alert ? meta.color : 'inherit' } },
          h(
            'svg',
            {
              width: 16,
              height: 16,
              viewBox: '0 0 24 24',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.8,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              'aria-hidden': 'true',
              focusable: 'false',
            },
            h('path', { d: 'M12 3.2 5.4 5.9v5.3c0 4.2 2.7 7.5 6.6 9.6 3.9-2.1 6.6-5.4 6.6-9.6V5.9L12 3.2Z' }),
            h('path', { d: 'M8.9 11.8 11.2 14l4-4.2' }),
          ),
        ),
        h('span', { className: 'ng-menu-label' }, '网络守护'),
        alert
          ? h(
              'span',
              { className: 'ng-menu-hint', style: { color: meta.color } },
              h('span', { className: 'ng-dot', style: { background: meta.color, marginRight: 4 } }),
              meta.label,
            )
          : null,
      )
    }

    function FooterDot(props) {
      const { data } = useGuard()
      if (!data) return null
      const meta = statusMeta(data.status)
      const wide = props?.wide !== false
      const last = data.lastProbe
      const title = `${meta.label}｜${hostOf(data.probeUrl)}｜最后探测 ${last ? `${fmtTime(last.at)} ${last.ok ? `${Math.round(last.totalMs)}ms` : '失败'}` : '尚未探测'}`
      return h(
        'div',
        {
          title,
          className: 'ng-row',
          style: { gap: 6, padding: '2px 6px', fontSize: 11, opacity: data.status === 'online' ? 0.8 : 1 },
        },
        h('span', { className: 'ng-dot', style: { background: meta.dot, boxShadow: data.status === 'offline' ? '0 0 0 3px rgba(224,49,49,.2)' : 'none' } }),
        wide ? h('span', { style: { color: meta.color } }, meta.label) : null,
      )
    }

    function GuardBanner() {
      const { data } = useGuard()
      if (!data) return null
      const status = data.status
      if (status === 'online' || status === 'unknown') return null
      const meta = statusMeta(status)
      const last = data.lastProbe
      const details = last
        ? `${last.ok ? '探测成功' : `探测失败（${last.phase} 阶段，${fmtDuration(last.totalMs)}）`}`
        : '等待探测结果'
      const recentlyCut = Array.isArray(data.events)
        ? data.events.some((event) => event.kind === 'cutoff' && Date.now() - event.at < 5 * 60 * 1000)
        : false
      return h(
        'div',
        { className: 'ng-banner', style: { color: meta.color, background: meta.bg, border: `1px solid ${meta.color}55` }, role: 'status' },
        h('span', { className: 'ng-dot', style: { background: meta.color } }),
        h(
          'span',
          { style: { flex: '1 1 auto' } },
          status === 'offline'
            ? `网络守护：到 ${hostOf(data.probeUrl)} 的链路不可用（${details}）${recentlyCut ? '，已自动止损、不再空耗重试' : ''}。`
            : `网络守护：链路不稳定（${details}），继续失败将自动止损。`,
          h('span', { className: 'ng-muted', style: { marginLeft: 6 } }, '可打开左侧栏「网络守护」查看诊断报告。'),
        ),
      )
    }

    function Kv({ label, value, tone }) {
      return h(
        'div',
        { className: 'ng-kv' },
        h('b', null, label),
        h('div', { style: { color: tone || 'inherit' } }, value),
      )
    }

    // ---------------------------------------------------------------- 设置表单
    function SettingsForm({ initial, onSaved }) {
      const [form, setForm] = useState(() => normalize(initial))
      const [saving, setSaving] = useState(false)
      const [message, setMessage] = useState(null)
      const [busy, setBusy] = useState(null)

      useEffect(() => {
        setForm(normalize(initial))
      }, [initial])

      function normalize(value) {
        const src = value || {}
        return {
          enabled: src.enabled !== false,
          probeUrl: src.probeUrl || 'https://api.deepseek.com/',
          probeIntervalMs: Number(src.probeIntervalMs) || 20000,
          probeTimeoutMs: Number(src.probeTimeoutMs) || 4000,
          failThreshold: Number(src.failThreshold) || 2,
          recoverThreshold: Number(src.recoverThreshold) || 1,
          notifySystem: src.notifySystem !== false,
          notifyRecovery: src.notifyRecovery !== false,
          notifyTransport: src.notifyTransport !== false,
          cutoffEnabled: src.cutoffEnabled !== false,
          autoDiagnose: src.autoDiagnose !== false,
        }
      }

      const save = useCallback(async () => {
        setSaving(true)
        setMessage(null)
        try {
          const result = await apiCall('/settings', { method: 'POST', body: JSON.stringify(form) })
          await store.refresh()
          setMessage({ ok: true, text: '设置已保存' })
          onSaved?.(result?.settings)
        } catch (error) {
          setMessage({ ok: false, text: `保存失败：${error.message}` })
        } finally {
          setSaving(false)
        }
      }, [form, onSaved])

      const run = useCallback(
        async (kind) => {
          setBusy(kind)
          setMessage(null)
          try {
            if (kind === 'probe') {
              const result = await apiCall('/probe', { method: 'POST' })
              setMessage({ ok: true, text: `探测完成：${result.probe?.ok ? '通' : '失败'}（${fmtDuration(result.probe?.totalMs)}）` })
            } else if (kind === 'diagnose') {
              await apiCall('/diagnose', { method: 'POST' })
              setMessage({ ok: true, text: '体检完成，详情见上方「最近体检」' })
            } else if (kind === 'notify') {
              await apiCall('/notify-test', { method: 'POST' })
              setMessage({ ok: true, text: '已发送测试通知（macOS 通知中心）' })
            }
            await store.refresh()
          } catch (error) {
            setMessage({ ok: false, text: `操作失败：${error.message}` })
          } finally {
            setBusy(null)
          }
        },
        [],
      )

      const numberRow = (key, label, hint, min, max, step) =>
        h(
          'label',
          { key },
          h(
            'span',
            null,
            label,
            hint ? h('div', { className: 'ng-hint' }, hint) : null,
          ),
          h('input', {
            className: 'ng-input',
            type: 'number',
            min,
            max,
            step,
            value: form[key],
            onChange: (event) => setForm((prev) => ({ ...prev, [key]: Number(event.target.value) })),
          }),
        )
      const toggleRow = (key, label, hint) =>
        h(
          'label',
          { key },
          h('span', null, label, hint ? h('div', { className: 'ng-hint' }, hint) : null),
          h('input', {
            type: 'checkbox',
            checked: form[key] === true,
            onChange: (event) => setForm((prev) => ({ ...prev, [key]: event.target.checked })),
          }),
        )

      const secondRow = (key, label, min, max) =>
        h(
          'label',
          { key },
          h('span', null, label),
          h('input', {
            className: 'ng-input',
            type: 'number',
            min,
            max,
            value: Math.round(Number(form[key] || 0) / 1000),
            onChange: (event) => setForm((prev) => ({ ...prev, [key]: Math.max(1, Number(event.target.value) || 1) * 1000 })),
          }),
        )

      return h(
        'div',
        { className: 'ng-settings' },
        h(
          'div',
          { className: 'ng-row', style: { marginBottom: 8 } },
          h('button', { className: 'ng-btn', disabled: busy === 'probe', onClick: () => run('probe') }, busy === 'probe' ? '探测中…' : '立即探测'),
          h('button', { className: 'ng-btn', disabled: busy === 'diagnose', onClick: () => run('diagnose') }, busy === 'diagnose' ? '体检中…' : '立即体检'),
          h('button', { className: 'ng-btn', disabled: busy === 'notify', onClick: () => run('notify') }, busy === 'notify' ? '发送中…' : '测试通知'),
        ),
        toggleRow('enabled', '启用网络守护', '关闭后不再定时探测、不再拦截止损，仅保留面板'),
        toggleRow('cutoffEnabled', '自动止损（截止）', '网络确认不可用时，第一次 TRANSPORT 失败即终止本轮，避免空耗 5 次重试'),
        toggleRow('notifySystem', 'macOS 系统通知', '网络异常、止损、恢复时发系统通知'),
        toggleRow('notifyTransport', '单次传输失败也通知', '网络正常但出现一次传输失败时提示（默认节流 2 分钟）'),
        toggleRow('notifyRecovery', '网络恢复通知', '故障恢复时发通知'),
        toggleRow('autoDiagnose', '故障自动取证', '故障时自动采集只读环境快照并写入诊断报告'),
        h(
          'label',
          { style: { flexDirection: 'column', alignItems: 'stretch', gap: 4 } },
          h('span', null, '探测地址', h('div', { className: 'ng-hint' }, '默认 https://api.deepseek.com/；修改后需重载插件生效')),
          h('input', {
            className: 'ng-input',
            style: { width: '100%' },
            type: 'text',
            value: form.probeUrl,
            onChange: (event) => setForm((prev) => ({ ...prev, probeUrl: event.target.value })),
          }),
        ),
        h(
          'div',
          { className: 'ng-row', style: { gap: 18, marginTop: 4 } },
          secondRow('probeIntervalMs', '探测间隔（秒）', 5, 600),
          secondRow('probeTimeoutMs', '探测超时（秒）', 1, 15),
        ),
        h(
          'div',
          { className: 'ng-row', style: { gap: 18 } },
          numberRow('failThreshold', '失败阈值（连续失败次数）', '达到后判定网络不可用', 1, 10, 1),
          numberRow('recoverThreshold', '恢复阈值（连续成功次数）', '达到后判定网络恢复', 1, 10, 1),
        ),
        h(
          'div',
          { className: 'ng-row', style: { marginTop: 10, justifyContent: 'flex-end' } },
          message ? h('span', { style: { color: message.ok ? '#2f9e44' : '#e03131', marginRight: 10 } }, message.text) : null,
          h('button', { className: 'ng-btn primary', disabled: saving, onClick: save }, saving ? '保存中…' : '保存设置'),
        ),
      )
    }

    // ---------------------------------------------------------------- 主面板
    function MainPanel() {
      const { data, error } = useGuard()
      const [incidents, setIncidents] = useState(null)
      const [report, setReport] = useState(null)
      const [diagnostics, setDiagnostics] = useState(null)
      const [tab, setTab] = useState('status')

      useEffect(() => {
        let cancelled = false
        void (async () => {
          try {
            const result = await apiCall('/incidents')
            if (!cancelled) setIncidents(Array.isArray(result?.incidents) ? result.incidents : [])
          } catch {
            if (!cancelled) setIncidents([])
          }
        })()
        return () => {
          cancelled = true
        }
      }, [data?.activeIncident?.id, data?.incidents?.length])

      const loadReport = useCallback(async (id) => {
        setReport({ id, loading: true })
        try {
          const result = await apiCall(`/report?id=${encodeURIComponent(id)}`)
          setReport({ id, text: result?.text || '', path: result?.path })
        } catch (error) {
          setReport({ id, error: String(error.message || error) })
        }
      }, [])

      const meta = statusMeta(data?.status)
      const last = data?.lastProbe
      const history = data?.history ?? []
      const transportErrors = data?.transportErrors ?? []
      const notifications = data?.notifications ?? []
      const events = data?.events ?? []
      const incidentsDir = data?.incidentsDir || '~/.dsh-network-guard'

      if (!data) {
        return h(
          'div',
          { className: 'ng-root', style: { padding: 24 } },
          error ? `网络守护：宿主未就绪（${error}）。` : '网络守护：正在读取状态…',
        )
      }

      const settingsInitial = data.settings

      return h(
        'div',
        { className: 'ng-root', style: { padding: '18px 22px', maxWidth: 980, margin: '0 auto' } },
        // 头部
        h(
          'div',
          { className: 'ng-row', style: { justifyContent: 'space-between', marginBottom: 12 } },
          h(
            'div',
            null,
            h('div', { style: { fontSize: 19, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 10 } }, '网络守护', h(StatusPill, { status: data.status, pulse: data.status === 'offline' })),
            h('div', { className: 'ng-muted' }, `持续探测 ${hostOf(data.probeUrl)} · 每 ${Math.round(Number(data.settings?.probeIntervalMs || 20000) / 1000)}s · 故障即时通知并自动止损`),
          ),
          h(
            'div',
            { className: 'ng-row' },
            h('button', { className: 'ng-btn', onClick: () => goConversation() }, '← 返回会话'),
            h('button', { className: 'ng-btn', onClick: () => store.refresh() }, '刷新'),
          ),
        ),

        // 顶部状态卡
        h(
          'div',
          { className: 'ng-card' },
          h(
            'div',
            { className: 'ng-grid' },
            h(Kv, { label: '当前状态', value: meta.label, tone: meta.color }),
            h(Kv, { label: '最后探测', value: last ? `${fmtTime(last.at)} · ${last.ok ? `${Math.round(last.totalMs)}ms` : '失败'}` : '等待中' }),
            h(Kv, { label: '连续失败', value: `${data.consecutiveFailures ?? 0} 次（阈值 ${data.settings?.failThreshold ?? 2}）` }),
            h(Kv, { label: '已止损', value: `${data.cutoffs ?? 0} 次`, tone: data.cutoffs > 0 ? '#e03131' : undefined }),
          ),
          last && !last.ok
            ? h('div', { style: { marginTop: 10, color: '#e03131', fontSize: 12 } }, `最近失败：${last.phase} 阶段 · ${last.error || last.errorChain || 'unknown'}`)
            : null,
          data.activeIncident
            ? h(
                'div',
                { style: { marginTop: 10, padding: '8px 10px', borderRadius: 9, background: 'rgba(224,49,49,.09)', border: '1px solid rgba(224,49,49,.3)', fontSize: 12 } },
                `进行中的事故：${data.activeIncident.trigger === 'probe' ? '周期探测失败' : '会话传输失败'}（开始于 ${fmtTime(data.activeIncident.startedAt)}）`,
                h('div', { className: 'ng-muted' }, `报告目录：${incidentsDir}/incidents`),
              )
            : null,
        ),

        // 链路历史
        h(
          'div',
          { className: 'ng-card' },
          h('div', { className: 'ng-section-title' }, `链路延迟历史（最近 ${Math.min(history.length, 60)} 次，绿=正常 橙=偏慢 红=失败）`),
          h(Sparkline, { history }),
        ),

        // Tabs
        h(
          'div',
          { className: 'ng-row', style: { marginBottom: 10 } },
          ['status', 'incidents', 'settings'].map((key) =>
            h(
              'button',
              {
                key,
                className: `ng-btn${tab === key ? ' primary' : ''}`,
                onClick: () => setTab(key),
              },
              { status: '传输失败与通知', incidents: '事故与报告', settings: '设置' }[key],
            ),
          ),
        ),

        tab === 'status'
          ? h(
              'div',
              null,
              h(
                'div',
                { className: 'ng-card' },
                h('div', { className: 'ng-section-title' }, `传输失败记录（问题码 TRANSPORT/TIMEOUT；共 ${transportErrors.length} 条，已止损的标红）`),
                transportErrors.length === 0
                  ? h('div', { className: 'ng-muted' }, '暂无传输失败记录。')
                  : h(
                      'div',
                      { className: 'ng-scroll' },
                      h(
                        'table',
                        { className: 'ng-table' },
                        h('thead', null, h('tr', null, ['时间', '会话', '代码', '止损', '信息'].map((label) => h('th', { key: label }, label)))),
                        h(
                          'tbody',
                          null,
                          transportErrors
                            .slice()
                            .reverse()
                            .map((item, index) =>
                              h(
                                'tr',
                                { key: index },
                                h('td', null, fmtTime(item.at)),
                                h('td', { title: item.sessionId || '' }, (item.sessionId || '').slice(0, 12) || '—'),
                                h('td', null, item.code || '—'),
                                h('td', { style: { color: item.cutoff ? '#e03131' : 'inherit', fontWeight: item.cutoff ? 650 : 400 } }, item.cutoff ? '是' : '否'),
                                h('td', { title: item.message || '' }, String(item.message || '').slice(0, 80)),
                              ),
                            ),
                        ),
                      ),
                    ),
              ),
              h(
                'div',
                { className: 'ng-card' },
                h('div', { className: 'ng-section-title' }, '通知记录'),
                notifications.length === 0
                  ? h('div', { className: 'ng-muted' }, '暂无通知。')
                  : h(
                      'div',
                      { className: 'ng-scroll' },
                      notifications.map((item, index) =>
                        h(
                          'div',
                          { key: index, style: { padding: '6px 0', borderBottom: '1px solid rgba(128,128,128,.12)' } },
                          h('div', { className: 'ng-row', style: { justifyContent: 'space-between' } },
                            h('span', { style: { fontWeight: 600 } }, item.title || '通知'),
                            h('span', { className: 'ng-muted' }, `${fmtTime(item.at)}${item.throttled ? ' · 已节流' : ''}`),
                          ),
                          h('div', { className: 'ng-muted' }, item.body || ''),
                        ),
                      ),
                    ),
              ),
              h(
                'div',
                { className: 'ng-card' },
                h('div', { className: 'ng-section-title' }, '最近体检（只读）'),
                h(
                  'div',
                  { className: 'ng-row', style: { marginBottom: 8 } },
                  h('button', {
                    className: 'ng-btn',
                    onClick: async () => {
                      try {
                        const result = await apiCall('/diagnose', { method: 'POST' })
                        setDiagnostics(result?.diagnostics ?? null)
                      } catch (error) {
                        setDiagnostics({ error: String(error.message || error) })
                      }
                    },
                  }, '立即体检'),
                ),
                h(DiagnosticsView, { value: diagnostics || data.lastDiagnostics }),
              ),
            )
          : null,

        tab === 'incidents'
          ? h(
              'div',
              { className: 'ng-card' },
              h('div', { className: 'ng-section-title' }, `历史事故（${incidents === null ? '读取中…' : `${incidents.length} 条`}）· 报告在 ${incidentsDir}/incidents/`),
              incidents === null
                ? null
                : incidents.length === 0
                  ? h('div', { className: 'ng-muted' }, '还没有事故记录。网络异常发生时会自动生成。')
                  : incidents.map((item, index) =>
                      h(
                        'div',
                        { key: index, style: { padding: '8px 0', borderBottom: '1px solid rgba(128,128,128,.12)' } },
                        h('div', { className: 'ng-row', style: { justifyContent: 'space-between' } },
                          h('span', { style: { fontWeight: 600 } }, `${String(item.startedAt || '').replace('T', ' ').slice(0, 19)} · ${item.trigger === 'transport' ? '传输失败' : '探测失败'}`),
                          h(
                            'span',
                            null,
                            h('span', { className: 'ng-muted', style: { marginRight: 8 } }, item.durationMs ? `持续 ${fmtDuration(item.durationMs)}` : ''),
                            item.hasReport
                              ? h('button', { className: 'ng-btn', onClick: () => loadReport(item.id) }, '查看报告')
                              : h('span', { className: 'ng-muted' }, '无报告'),
                          ),
                        ),
                        (item.findings || []).length
                          ? h('div', { className: 'ng-muted' }, `发现：${item.findings.join('、')}`)
                          : null,
                      ),
                    ),
              report
                ? h(
                    'div',
                    { className: 'ng-card' },
                    h('div', { className: 'ng-row', style: { justifyContent: 'space-between' } },
                      h('div', { className: 'ng-section-title' }, `诊断报告 · ${report.id}`),
                      h('div', { className: 'ng-row' },
                        h('button', { className: 'ng-btn', onClick: () => report.text && navigator.clipboard?.writeText(report.text).catch(() => {}) }, '复制全文'),
                        h('button', { className: 'ng-btn', onClick: () => setReport(null) }, '关闭'),
                      ),
                    ),
                    report.loading
                      ? h('div', { className: 'ng-muted' }, '读取中…')
                      : report.error
                        ? h('div', { style: { color: '#e03131' } }, report.error)
                        : h('pre', { className: 'ng-pre' }, report.text),
                    report.path ? h('div', { className: 'ng-muted', style: { marginTop: 6 } }, report.path) : null,
                  )
                : null,
            )
          : null,

        tab === 'settings'
          ? h(
              'div',
              { className: 'ng-card' },
              h('div', { className: 'ng-section-title' }, '设置'),
              h(SettingsForm, { initial: settingsInitial, onSaved: () => store.refresh() }),
              h('div', { className: 'ng-muted', style: { marginTop: 10, fontSize: 11 } }, '数据位置：~/.dsh-network-guard（settings.json / incidents/ / incidents.jsonl）。插件只读网络状态，不连接/断开 VPN，不改路由/DNS/hosts。'),
            )
          : null,
      )
    }

    function DiagnosticsView({ value }) {
      if (!value) return h('div', { className: 'ng-muted' }, '暂无体检数据（点击「立即体检」采集一次只读快照）')
      if (value.error) return h('div', { style: { color: '#e03131' } }, value.error)
      const findings = Array.isArray(value.findings) ? value.findings : []
      const suggestions = Array.isArray(value.suggestions) ? value.suggestions : []
      return h(
        'div',
        null,
        h('div', { className: 'ng-row', style: { gap: 16, marginBottom: 6 } },
          h('span', null, `VPN：${value.vpn?.nonTailscaleConnected ? '⚠ 有非 Tailscale VPN 已连接' : '无异常'}`),
          h('span', null, `代理：${value.proxy?.enabled ? '⚠ 已开启' : '未开启'}`),
          h('span', null, `路由：${value.route?.gateway ? `${value.route.gateway}（${value.route.interface || '?'}）` : '⚠ 缺失'}`),
          h('span', null, `Wi-Fi：${value.wifi?.available ? `${value.wifi.ssid || '未知'} ${value.wifi.rssi ?? ''}dBm` : '未检测到'}`),
        ),
        findings.length > 0
          ? h('ul', { style: { margin: '6px 0 0 18px', padding: 0 } }, findings.map((item, index) => h('li', { key: index, style: { color: item.severity === 'critical' ? '#e03131' : '#e8590c' } }, `${item.code}：${item.message}`)))
          : h('div', null, '未发现明确异常。'),
        suggestions.length > 0
          ? h('ul', { style: { margin: '6px 0 0 18px', padding: 0 } }, suggestions.map((text, index) => h('li', { key: index }, text)))
          : null,
        h('details', { style: { marginTop: 8 } }, h('summary', { className: 'ng-muted' }, '原始 JSON'), h('pre', { className: 'ng-pre' }, JSON.stringify(value, null, 2))),
      )
    }

    // ---------------------------------------------------------------- 设置页分节
    function SettingsSection() {
      const { data } = useGuard()
      if (!data) return h('div', { className: 'ng-root' }, '网络守护：正在读取状态…')
      const meta = statusMeta(data.status)
      return h(
        'div',
        { className: 'ng-root' },
        h('div', { className: 'ng-row', style: { marginBottom: 6 } }, h(StatusPill, { status: data.status }), h('span', { className: 'ng-muted' }, `探测 ${hostOf(data.probeUrl)}`)),
        h(SettingsForm, { initial: data.settings, onSaved: () => store.refresh() }),
        h('div', { className: 'ng-muted', style: { marginTop: 8, fontSize: 11 } }, `当前状态：${meta.label}；事故报告目录 ${data.incidentsDir || '~/.dsh-network-guard'}/incidents`),
      )
    }

    // ---------------------------------------------------------------- 插件入口
    function apply(ctx) {
      injectStyles()
      const slots = ctx.get('slots')
      if (!slots || typeof slots.register !== 'function') return
      const register = (options, component) => {
        try {
          if (typeof slots.inject === 'function') {
            slots.inject(options.name, () => slots.register(options, component))
          } else {
            slots.register(options, component)
          }
        } catch (error) {
          console.warn('[dsh-network-guard] 注册插槽失败', options?.name, error)
        }
      }

      // 侧边栏不再直接露出「网络守护」入口：面板仍通过 main 键注册（可选中），
      // 入口改为「更多」菜单里的一行（sidebar.panellist.actions），点击用 layout.selectPanel 打开。
      const selectPanel = (id) => {
        try {
          const layout = ctx.get('layout')
          if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(id)
          else console.warn('[dsh-netguard] layout 服务不可用，无法切换面板')
        } catch (error) {
          console.warn('[dsh-netguard] 切换面板失败', error)
        }
      }
      const navigate = () => selectPanel(PANEL_ID)
      goConversation = () => selectPanel(null)
      register(
        {
          name: 'sidebar.panellist.actions',
          id: 'netguard-more',
          order: 10,
          label: '网络守护',
          inject: () => ({ navigate }),
        },
        GuardMoreRow,
      )
      register({ name: 'main', key: PANEL_ID }, MainPanel)
      register({ name: 'conversation.composer.dock', id: 'network-guard-banner', order: 9 }, GuardBanner)
      register({ name: 'sidebar.footer.action', id: 'network-guard-status', order: 2 }, FooterDot)
      register({ name: 'settings.section', id: PANEL_ID, order: 60, label: '网络守护' }, SettingsSection)

      const workbenches = ctx.get('desktopWorkbenches')
      if (workbenches && typeof workbenches.register === 'function') {
        ctx.effect(
          () =>
            workbenches.register(
              {
                title: '网络守护',
                description: '链路探测、故障通知、自动止损与诊断报告。',
                icon: '🛡️',
                category: '系统工具',
              },
              MainPanel,
            ),
          'network-guard: desktop workbench',
        )
      }
    }

    return { apply, inject: ['desktopWorkbenches', 'slots'] }
  },
})
