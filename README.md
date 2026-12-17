# 网络守护（dsh-netguard）

把 **2026-11-16 的「TRANSPORT」故障复盘**（见 `docs/事故复盘-2026-11-16.md`）变成 DSH 里的常驻守护：
持续探测 DSH 到 DeepSeek 的链路，故障时**立刻通知**你，并**自动止损**——不再空耗 5 次重试后整轮失败，
同时只读取证、生成中文诊断报告。

## 它解决什么问题

2026-11-16 那次故障：Wi-Fi 反复重配/切网 → 到 `api.deepseek.com` 的 TCP 连接超时 → DSH 默认重试 5 次
（每次 16–28 秒）全部失败 → 整轮 `TRANSPORT` 失败。当时你只看到「处理失败」，不知道原因，
也不知道网络什么时候恢复，重试还白白烧了多轮请求。

网络守护在你的 DSH 里做四件事：

1. **持续探测**：默认每 20 秒对 `https://api.deepseek.com/` 做 DNS → TCP → TLS → HTTP 分段计时，
   连续失败达到阈值判定「离线」。
2. **及时通知**：网络异常/恢复、以及任何会话出现传输失败时，发 macOS 系统通知，并在会话输入框下方
   出现提示条、侧栏底部状态点亮红点、面板里记录事件。
3. **自动止损（截止）**：会话第一次网络类失败（`TRANSPORT`/`TIMEOUT`）时，插件会立即快速复核网络；
   确认断网就**接管重试并直接终止本轮**（不调用 `next()`），不再空耗 5 次请求。网络正常时则放行
   DSH 原有重试，不干扰正常抖动恢复。
4. **自动取证**：故障瞬间做只读体检（探测记录、VPN 服务、系统代理、默认路由、网卡、Wi-Fi），
   生成 `~/.dsh-network-guard/incidents/<时间>/诊断报告.md` + JSONL 索引，面板里可直接查看/复制。

## 红线

插件**只读**网络状态，绝不连接/断开 VPN，不改路由、DNS、hosts、代理设置（遵守 AGENTS.md「网络红线」）。
所有体检命令都带超时；插件本身不占用新端口，HTTP 路由挂在 DSH 现有连接服务上。

## 使用

- **左侧栏「更多」→「网络守护」**（侧栏不再直接占一行；异常时该行显示状态红点）：
  状态、链路延迟历史、传输失败/止损记录、通知记录、最近体检、历史事故与诊断报告、设置。
- 会话输入框下方：网络异常/刚止损时出现常驻提示条，网络正常时自动隐藏。
- 设置 →「网络守护」分节：探测间隔/超时、失败/恢复阈值、macOS 通知开关、自动止损开关、自动取证开关，
  以及「立即探测」「立即体检」「测试通知」按钮。
- 设置保存在 `~/.dsh-network-guard/settings.json`。

## 数据位置

- 设置：`~/.dsh-network-guard/settings.json`
- 事故报告：`~/.dsh-network-guard/incidents/<ISO 时间>/诊断报告.md` + `snapshot.json`
- 事故索引：`~/.dsh-network-guard/incidents.jsonl`

## 安装 / 更新

在 DSH Desktop 中通过「安装本地工作台」安装：

```
dist/dsh-netguard-0.1.6.tgz
```

首次安装（全新包）通常返回 `"application": "applied"`，无需重启；**更新已安装的插件**时插件管理器
返回 `"application": "restart-required"`（`package-moved`），需要重启一次 DSH Desktop 让新版本生效。
当前运行中的 0.1.4 不受影响。

**开发注意（踩坑记录）**：同一套 DSH 进程里，一旦某个 bundle patch 行（`cordis.patch.yml` 的 `id`）
以有缺陷的版本被加载过，HMR 会在后续重装时复用那一行并持续报旧错误。修复方式是**换一个新的行 id/包名**
再安装（本项目 0.1.4 起使用 `id: netguard` / 包名 `dsh-netguard`；旧的 `id: network-guard` 行仍留在
历史 generation 目录里，不影响使用）。

## 验证记录（2026-11-19 本机）

- 单元测试：`node --test` → **50/50 通过**（探测、体检、事故报告、守护状态机、宿主入口）
- 真实探测：`node src/host/cli.mjs doctor` → verdict=online，DNS 21ms / TCP 44ms / TLS 58ms，HTTP 401（可达）
- 安装：plugin manager `application: applied`，`include:netguard` fiberPhase=active
- 工作台注册：`desktop-workbenches/state.json` 出现 `local:dsh-netguard`
- 通知通道：`osascript display notification` 实测可用（exit 0）
- 宿主路由：`/api/dsh-netguard/health|status|probe|diagnose|settings|notify-test|incidents|report`（DSH 鉴权保护）

## 目录

```
lib/index.js              宿主插件：探测循环、通知、止损拦截、HTTP 路由
lib/client.js             客户端插件：左侧栏入口 + 主面板 + 会话提示条 + 设置分节（React，无构建）
src/host/probe.mjs        DNS/TCP/TLS/HTTP 分段探测
src/host/diagnostics.mjs  只读环境体检（VPN/代理/路由/网卡/Wi-Fi）
src/host/incident.mjs     事故记录与诊断报告生成
src/host/guard.mjs        守护状态机（三态、事故生命周期、止损决策，纯逻辑可单测）
test/                     node --test 单元测试
docs/                     复盘与设计文档
research/                 DSH 插件 API 调研笔记与验证脚本
```

## 兼容性

- DSH core 0.2.2-rc.1（Desktop 0.14.0）
- Node ≥ 22.19（使用 node:test、AbortSignal.any 等）

## 许可

MIT（见 [LICENSE](LICENSE)）。
