<div align="center">

# 多模型用量看板

**面向 [Orca](https://orca.so) 的本地优先、100% 只读多模型 Token 用量与费用参考插件**<br />
在一个交互式侧栏面板中统一汇总 **Antigravity · Claude Code · Codex · OpenCode · Gemini CLI · pi** 用量。

[![Release](https://img.shields.io/badge/release-v0.2.0-58a6ff?style=flat-square)](https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.0)
[![Orca](https://img.shields.io/badge/Orca-%3E%3D1.4.248-1f6feb?style=flat-square)](https://orca.so)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18.0-3fb950?style=flat-square)](https://nodejs.org)
[![Read-Only](https://img.shields.io/badge/来源读取-100%25%20只读-2ea043?style=flat-square)](#六类来源全部只读)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b949e?style=flat-square)](./LICENSE)

[English](./README.md) · **简体中文**

[安装方式](#安装方式) · [操作演示](#操作引导与界面演示) · [核心能力](#核心能力) · [六类来源](#六类来源全部只读) · [配置说明](#配置说明)

<br />

<img src="./assets/cover.zh-CN.png" alt="多模型用量看板封面" width="100%" />

</div>

> **隐私与只读承诺：** 所有来源文件与数据库均以**只读方式**打开，不上传、不写回任何来源文件，不采集对话正文。

## 安装方式

环境要求：**Orca**（`>=1.4.248`）与 **Node.js**（`>=22.18.0`），开箱零配置即可使用。下方提供三种安装方式标签页（默认展开方式 1，点击任意折叠栏即可展开对应步骤与独立演示动图）：

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <strong>1 · 命令行一键安装</strong><br />
      <sub>推荐 · 快速安装与一键升级</sub><br /><br />
      <code>orca plugin install</code><br /><br />
      <a href="#install-cli">查看步骤与演示 ↓</a>
    </td>
    <td width="33%" align="center" valign="top">
      <strong>2 · Orca 界面 / 插件商城</strong><br />
      <sub>图形化点击，无需终端</sub><br /><br />
      <strong>Settings → Plugins</strong> · <a href="https://www.onorca.dev/plugins/Eleanore2018/orca-usage-dashboard">onorca.dev</a><br /><br />
      <a href="#install-gui">查看步骤与演示 ↓</a>
    </td>
    <td width="33%" align="center" valign="top">
      <strong>3 · 本地 <code>git clone</code></strong><br />
      <sub>二次开发与改码热重载</sub><br /><br />
      <code>orca plugin dev load .</code><br /><br />
      <a href="#install-dev">查看步骤与演示 ↓</a>
    </td>
  </tr>
</table>

<a id="install-cli"></a>
<details open>
<summary><strong>Tab 1 · 命令行一键安装（推荐）</strong> — 通过 Orca CLI 从 GitHub 直接安装与更新</summary>

<br />

```bash
# 1. 从 GitHub 一键安装（默认拉取最新 vX.Y.Z 标签）
# 首次安装会列出权限清单，按终端提示附带 --approve <fingerprint> 重新执行即可启用
orca plugin install Eleanore2018/orca-usage-dashboard

# 2. 后续一键更新至最新版本
orca plugin update eleanore2018.multi-model-usage

# 可选：卸载插件
orca plugin uninstall eleanore2018.multi-model-usage
```

> **首次权限确认说明：** 由于本插件运行本地只读 `trusted-worker`（申请 `storage:own`、`settings:own`、`workspace:read` 权限），首次安装时 Orca 会展示完整权限摘要并给出带 `--approve <fingerprint>` 的确认命令。

![命令行一键安装演示](./assets/install.zh-CN.gif)

</details>

<a id="install-gui"></a>
<details>
<summary><strong>Tab 2 · Orca 客户端界面 / 社区插件商城</strong> — 点击展开图形界面与 onorca.dev 商城安装演示</summary>

<br />

- **Orca 客户端直接安装：** 打开 Orca 的 **Settings → Plugins**，粘贴 `Eleanore2018/orca-usage-dashboard`（或完整仓库地址 `https://github.com/Eleanore2018/orca-usage-dashboard`），核对本地只读权限后点击 **Approve & Install** 即可。
- **社区插件商城搜装：** 待收录进 **Orca Community Plugins** 后，可在插件商城直接搜索 `多模型用量看板` / `multi-model-usage` 安装；也可访问收录页：[onorca.dev/plugins/Eleanore2018/orca-usage-dashboard](https://www.onorca.dev/plugins/Eleanore2018/orca-usage-dashboard)。

![Orca 客户端界面与社区插件商城安装演示](./assets/install-gui.zh-CN.gif)

</details>

<a id="install-dev"></a>
<details>
<summary><strong>Tab 3 · 本地 <code>git clone</code> 开发加载</strong> — 点击展开本地校验、热重载加载演示</summary>

<br />

```bash
# 1. 克隆仓库
git clone https://github.com/Eleanore2018/orca-usage-dashboard.git
cd orca-usage-dashboard

# 2. 校验插件清单
orca plugin validate .

# 3. 作为开发插件加载（首次按提示附带 --approve <fingerprint> 确认权限）
orca plugin dev load .

# 调试完成后如需移除开发版覆盖
orca plugin dev unload .
```

![本地 git clone 开发加载演示](./assets/install-dev.zh-CN.gif)

</details>

## 操作引导与界面演示

安装完成后，可通过以下任意方式打开侧栏用量看板：

- **底部状态栏：** 点击底部状态栏的今日用量条目，直接滑出右侧面板。
- **命令面板：** 执行「打开多模型用量看板」（`multi-model-usage.open`）或「刷新多模型用量」（`multi-model-usage.refresh`）。
- **命令行：**
  ```bash
  # 正式安装的插件
  orca plugin open eleanore2018.multi-model-usage --panel multi-model-usage

  # 本地 dev load 加载的开发插件
  orca plugin open local.multi-model-usage --panel multi-model-usage
  ```

![操作引导演示](./assets/demo.zh-CN.gif)

*操作演示（20 FPS）：点击底部状态栏滑出面板 → 浏览首次引导与「今天」视图 → 切换「近 7 天」查看多模型趋势与缓存命中率 → 切换「按工作区」下钻项目与分支 → 点击模型行查看单模型详情 → 翻阅「请求明细」分页记录。*

## 核心能力

- **六类本机来源**：Antigravity、Claude Code、Codex、OpenCode、Gemini CLI、pi，支持在插件设置中逐项开关。
- **中英文双语界面**：默认自动跟随 Orca 界面语言（`auto`），同时支持在侧栏右上角一键切换 `EN / 中文` 或在插件设置中固定语言，底部状态栏实时联动。
- **模型优先与工作区下钻**：支持按模型、来源、工作区（含 Git 分支分布）、今日/单日 24 小时分时趋势、多日趋势与冻结分页请求明细查看。
- **统一 Token 恒等式**：
  `totalTokens = inputTokens + cacheWriteTokens + outputTokens + reasoningTokens`
  其中 `inputTokens` 已含 `cachedInputTokens`（缓存读取只计一次，绝不二次累加）。
- **严谨计价口径**：优先保留来源上报费用；缺失时依次按本机自定义 `pricing.json`、可选 CC Switch `model_pricing`、内置公开模型族价格估算。无匹配规则的事件保持 `null`（未计价），绝不虚构金额。
- **本地 SQLite 账本与有界快照**：明细与扫描进度保存在 `~/.local/share/orca-usage-ledger/usage.sqlite`（目录 `0700`、文件 `0600`），日志轮转后仍可追溯历史；插件 storage 仅保存符合宿主限额的有界恢复快照（v3）。
- **零第三方运行时依赖**：基于 Node.js（`>=22.18.0`，内置 `node:sqlite` 与原生 TypeScript 执行）。

## 六类来源（全部只读）

| 来源 | 读取位置 | 说明 |
| --- | --- | --- |
| **Antigravity** | `~/.gemini/{antigravity,antigravity-cli}/brain` 与 Orca `agy-sessions/*/brain` 转录 JSONL、`conversation_summaries.db` | 明细优先；仅总量时降级为低置信度汇总 |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` 与 Orca `orca-claude-usage.json` | 流式分片按字段取最大值合并；日汇总仅补明细未覆盖的（日期+模型） |
| **Codex** | `~/.codex/sessions` 与 Orca `codex-runtime-home` 会话 | 64 KiB 分块逐行读取，支持超过 64 MiB 的大日志；按累计 total 去重并合并镜像副本 |
| **OpenCode** | `~/.local/share/opencode/opencode.db`（支持 `XDG_DATA_HOME`）与 Orca `orca-opencode-usage.json` | 按 `session_message` → `message` 优先级只读探测；DB 缺失或无事件时退回快照 |
| **Gemini CLI** | `~/.gemini/tmp/*/chats/*.json` | `tokens.input` 已含 cached；`thoughts` 单列为 `reasoning` |
| **pi** | `~/.pi/agent/sessions/**/*.jsonl` | 兼容 camelCase / snake_case；仅 total 时降置信度 |

## 配置说明

### 插件设置（`orca-plugin.json`）

- `language`（`"auto" | "en" | "zh-CN"`，默认 `"auto"`）：侧栏界面与底部状态栏语言；`auto` 自动跟随 Orca 语言，也可在侧栏右上角按钮一键切换。
- `sources.<source>.enabled`（`boolean`，默认 `true`）：分别启停 `antigravity`、`claude`、`codex`、`opencode`、`gemini`、`pi`。
- `externalDashboardUrl`（`string`，默认 `""`）：可选外部网页控制台地址（仅接受 `http://` / `https://`）；留空时侧栏隐藏「完整洞察 ↗」按钮。

### 可选本地配置（`~/.config/multi-model-usage/config.json`）

如需对接外部本机控制台、追加自定义报价文件或配置 OpenCode 路由覆盖日志，可在本机创建该文件（可通过环境变量 `ORCA_USAGE_CONFIG` 覆盖路径；Windows 默认位于 `%APPDATA%\multi-model-usage\config.json`）：

```json
{
  "externalDashboardUrl": "http://127.0.0.1:3000/#usage",
  "pricingFiles": [
    "~/path/to/custom-prices.json"
  ],
  "opencode": {
    "routingLogPath": "~/path/to/bot_routing_usage.jsonl",
    "routingConfigPath": "~/path/to/bot_routing.json"
  }
}
```

### 自定义模型价格（`~/.config/multi-model-usage/pricing.json`）

计价优先级（从高到低）：
1. 来源原生上报费用（`reported`）
2. 本地自定义价格（`~/.config/multi-model-usage/pricing.json` 与 `config.json` 中的 `pricingFiles`）
3. 本机 CC Switch `model_pricing` 表（`~/.cc-switch/cc-switch.db`，只读，如存在）
4. 内置公开模型族价格表（`src/pricing.ts`）

`~/.config/multi-model-usage/pricing.json` 示例（单位：每百万 Token，支持 USD 或按 `usd_rate` 折算 CNY，支持可选 `aliases`）：

```json
{
  "aliases": {
    "my-model-alias": "my-custom-model"
  },
  "prices": {
    "my-custom-model": {
      "input": 2.5,
      "cached": 0.25,
      "cacheWrite": 3.0,
      "output": 10.0
    },
    "my-cny-model": {
      "currency": "CNY",
      "usd_rate": 7.0,
      "input": 7.0,
      "cache_read": 0.7,
      "cache_write": 7.0,
      "output": 21.0
    }
  }
}
```

## 本地扩展接口说明

- **本机 Unix 套接字共享（`src/usage-link.ts`）**：macOS / Linux 下运行中的 Worker 会在当前用户私有目录 `~/.cache/orca-usage-v1/`（`0700`，校验 UID，不监听 TCP 端口）建立临时 Unix socket，允许本机外部工具直接复用 Worker 内存中的已提交全量视图，避免重复扫描。
- **分支到需求对账（`requirementLinks`）**：`buildInsights` 支持可选传入精确关联 `requirementLinks: Array<{ reqId, projectPath, gitBranch }>`，按「独占 / 共享重叠 / 未归属」三桶做全量对账，不按标题相似度猜测归属。

## 开发与测试

侧栏前端代码（`preview/i18n.js`、`preview/renderer.js`、`preview/pagination.js`、`preview/bridge.js`）已在仓库内完全自包含，修改后执行打包脚本即可更新 `preview/usage.js`：

```bash
# 重新打包侧栏脚本
npm run build:preview

# 运行 Node 单测（聚合 / 来源 / Worker / 协议 / 预览）
npm test

# 运行 Orca 插件集成测试与清单校验（需已安装 Orca CLI）
orca plugin test .
orca plugin validate .
```

## 许可证

[MIT](./LICENSE) © 2026 multi-model-usage contributors
