<a id="top"></a>

<div align="center">

<img src="./assets/icon.svg" alt="多模型用量看板图标" width="84" height="84" />

# 多模型用量看板

**面向 [Orca](https://orca.so) 的本地优先、100% 只读多模型 Token 用量与费用参考插件**<br />
在一个交互式侧栏面板中统一汇总 **Antigravity · Claude Code · Codex · OpenCode · Gemini CLI · pi** 用量。

[![Release](https://img.shields.io/badge/release-v0.2.4-58a6ff?style=flat-square&labelColor=161b22)](https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.4)
[![CI](https://img.shields.io/github/actions/workflow/status/Eleanore2018/orca-usage-dashboard/ci.yml?branch=main&style=flat-square&label=CI&labelColor=161b22)](https://github.com/Eleanore2018/orca-usage-dashboard/actions/workflows/ci.yml)
[![Orca](https://img.shields.io/badge/Orca-%3E%3D1.4.248-1f6feb?style=flat-square&labelColor=161b22)](https://orca.so)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18.0-3fb950?style=flat-square&labelColor=161b22)](https://nodejs.org)
<br />
[![Read-Only](https://img.shields.io/badge/来源读取-100%25%20只读-2ea043?style=flat-square&labelColor=161b22)](#架构与隐私边界)
[![Zero Dependencies](https://img.shields.io/badge/运行时依赖-0-bc8cff?style=flat-square&labelColor=161b22)](#架构与隐私边界)
[![Platforms](https://img.shields.io/badge/支持平台-macOS%20%7C%20Linux%20%7C%20Windows-8b949e?style=flat-square&labelColor=161b22)](#常见问题与排障)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b949e?style=flat-square&labelColor=161b22)](./LICENSE)

<br />

[English](./README.md) &nbsp;·&nbsp; **简体中文** &nbsp;·&nbsp; [更新日志](./CHANGELOG.md)

[核心亮点](#核心亮点) · [安装方式](#安装方式) · [操作演示](#操作引导与界面演示) · [架构与隐私](#架构与隐私边界) · [六类来源](#六类来源全部只读) · [统计与计价](#统计口径与计价规则) · [配置说明](#配置说明) · [常见问题](#常见问题与排障)

<br />

<img src="./assets/cover.zh-CN.png" alt="多模型用量看板封面" width="100%" />

</div>

> [!IMPORTANT]
> **架构级隐私承诺 — 默认零出站网络请求。** 所有本机来源日志与 SQLite 数据库均严格以**只读方式**打开，不写回任何来源文件，不采集也不上传对话正文与用量指标。仅当你主动开启默认关闭的 `checkUpdates` 设置项时，Worker 才会每 6 小时匿名查询 GitHub Releases 公开接口检查新版本（绝不携带任何本机路径或用量数据，侧栏前端始终保持零网络请求）。

---

## 核心亮点

同时使用多款本机 AI 编程 Agent 时，用量分散、缓存命中率看不清、日志轮转后历史丢失，且不少统计工具会误把缓存读取二次计入总量。**多模型用量看板**以零第三方依赖在 Orca 侧栏原生解决这些问题。

<table>
  <tr>
    <td width="33%" valign="top">
      <strong>六类本机 Agent 统一汇总</strong><br />
      <sub>原生覆盖 Antigravity、Claude Code、Codex、OpenCode、Gemini CLI 与 pi，插件设置中支持逐项启停。</sub>
    </td>
    <td width="33%" valign="top">
      <strong>精确 Token 恒等式</strong><br />
      <sub>绝不重复累加缓存读；自动合并流式分片、去重 Codex 累计总量与重叠日快照。</sub>
    </td>
    <td width="33%" valign="top">
      <strong>严谨四级计价口径</strong><br />
      <sub>优先保留来源实报费用，支持自定义 USD/CNY 单价，无规则模型如实标为「未计价」，绝不虚构金额。</sub>
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <strong>自适应热力图与 Git 分支下钻</strong><br />
      <sub>支持折线、柱状与自适应五档热力图（分时条、每日×24h、30d 柔和月历、53 周贡献墙与星期作息），以及工作区 Git 分支分布与分页明细。</sub>
    </td>
    <td width="33%" valign="top">
      <strong>中英文双语 · 实时切换</strong><br />
      <sub>默认跟随 Orca 界面语言（<code>auto</code>），侧栏右上角支持一键切换 <code>EN / 中文</code>，状态栏同步联动。</sub>
    </td>
    <td width="33%" valign="top">
      <strong>私有 SQLite 账本 · 零依赖</strong><br />
      <sub>基于 Node.js 22+ 内置能力，历史记录落盘至 <code>0600</code> 私有账本，来源日志轮转后依然可追溯。</sub>
    </td>
  </tr>
</table>

### 对比传统单工具统计

| 维度 | 传统单工具 / 命令行统计 | 多模型用量看板（Orca 插件） |
| --- | --- | --- |
| **覆盖范围** | 单一 CLI 工具或单厂商账单页 | **统一汇总 6 类本机 Agent**（Antigravity、Claude Code、Codex、OpenCode、Gemini CLI、pi） |
| **缓存去重口径** | 容易重复累加 `cachedInputTokens` 或流式分片 | **严格 Token 恒等式**（`cachedInputTokens ⊆ inputTokens`）并跨源去重 |
| **历史留存** | 来源日志轮转或清理后即丢失 | **私有 `0600` SQLite 账本**持久留存，跨日志轮转依然可追溯 |
| **计价透明度** | 硬编码估算，或把未知模型虚构为 `$0.00` | **四级计价优先级**（实报 → 自定义 USD/CNY → CC Switch → 内置），无规则标为「未计价」 |
| **交互与归因** | 独立终端命令或网页标签，仅看平铺总计 | **Orca 原生侧栏与底部状态栏**，支持按 **Git 分支 / 工作区** 与单模型下钻 |

---

## 安装方式

环境要求：**Orca**（`>=1.4.248`）与 **Node.js**（`>=22.18.0`），开箱零配置即可使用。下方提供三种安装方式（默认展开方式 1，点击任意折叠栏即可展开对应步骤与独立演示动图）：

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

> [!NOTE]
> 由于本插件运行本地只读 `trusted-worker`（仅申请 `storage:own`、`settings:own` 两项插件自有权限），首次安装时 Orca 会展示完整权限摘要并给出带 `--approve <fingerprint>` 的确认命令。

![命令行一键安装演示](./assets/install.zh-CN.gif)

</details>

<a id="install-gui"></a>
<details>
<summary><strong>Tab 2 · Orca 客户端界面 / 社区插件商城</strong> — 点击展开图形界面与 onorca.dev 商城安装演示</summary>

<br />

- **Orca 客户端直接安装：** 打开 Orca 的 **Settings → Plugins**，粘贴 `Eleanore2018/orca-usage-dashboard`（或完整仓库地址 `https://github.com/Eleanore2018/orca-usage-dashboard`），核对本地只读权限后点击 **Approve & Install** 即可。
- **社区插件商城搜装：** 在 **Orca Community Plugins** 直接搜索 `Multi-Model Usage Dashboard` / `multi-model-usage` 安装；也可访问收录页：[onorca.dev/plugins/Eleanore2018/orca-usage-dashboard](https://www.onorca.dev/plugins/Eleanore2018/orca-usage-dashboard)。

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

---

## 操作引导与界面演示

安装完成后，可通过以下任意方式随时打开侧栏用量看板：

- **底部状态栏：** 点击底部状态栏「今日 … tokens」条目，直接滑出右侧面板。
- **命令面板：** 执行 **Open Multi-Model Usage Dashboard**（`multi-model-usage.open`）或 **Refresh Multi-Model Usage**（`multi-model-usage.refresh`）。
- **命令行：**
  ```bash
  # 正式安装的插件
  orca plugin open eleanore2018.multi-model-usage --panel multi-model-usage

  # 本地 dev load 加载的开发插件
  orca plugin open local.multi-model-usage --panel multi-model-usage
  ```

![操作引导演示](./assets/demo.zh-CN.gif)

*操作演示（20 FPS）：点击底部状态栏滑出面板 → 浏览 v0.2.0 首次引导与「今天」分时视图 → 切换「近 7 天」查看多模型趋势与缓存命中率 → 切换「按工作区」下钻仓库与 Git 分支 → 点击模型行查看单模型详情 → 翻阅「请求明细」分页记录。*

---

## 架构与隐私边界

```mermaid
flowchart LR
  subgraph Sources["6 类本机来源（严格只读）"]
    direction TB
    S1["Antigravity · Claude Code · Codex"]
    S2["OpenCode · Gemini CLI · pi"]
  end

  subgraph Worker["Trusted Worker（默认零出站网络）"]
    direction TB
    W1["增量扫描与多源去重"]
    W2["Token 恒等式与四级计价"]
    W3["可选版本检查（默认关闭）"]
    W1 --> W2
  end

  subgraph Outputs["本机私有状态与 Orca 界面"]
    direction TB
    L[("私有 SQLite 账本（0600）")]
    UI["右侧栏看板与底部状态栏（EN / 中文）"]
  end

  Sources -->|"只读读取"| Worker
  Worker -->|"事务提交"| L
  Worker -->|"有界快照"| UI
```

### 权限与读写边界审计

| 能力 / 存储 | 作用范围 | 具体用途 | 绝不触碰 |
| --- | --- | --- | --- |
| `storage:own` | 插件自有存储 | 保存符合宿主限额的 v3 恢复快照、引导卡已读版本与已忽略更新版本（`ui.dismissedUpdateVersion`） | 其他插件数据 |
| `settings:own` | 插件自有设置 | 保存 `language`、各来源开关、可选 `externalDashboardUrl` 与默认关闭的 `checkUpdates` | 宿主凭证或密钥 |
| 本机 SQLite 账本 | `~/.local/share/orca-usage-ledger/usage.sqlite` | 持久化历史用量与扫描位点（目录 `0700`、文件 `0600`、校验 UID、拒绝软链） | 对话正文、提示词或任何用量上报 |
| 可选更新检查 | 仅 Worker 侧（需手动开启 `checkUpdates`） | 每 6 小时匿名 `GET` GitHub 公开 `releases/latest` 接口（5 秒超时、失败静默）；侧栏前端零网络调用 | 提示词、本机路径、Token 或遥测数据 |

---

## 六类来源（全部只读）

所有来源日志与数据库均严格以**只读模式**打开，绝不修改原始文件。

| 来源 | 读取位置 | 解析与去重说明 |
| --- | --- | --- |
| **Antigravity** | `~/.gemini/{antigravity,antigravity-cli}/brain`、Orca `agy-sessions/*/brain` 转录 JSONL、`conversation_summaries.db` | 明细优先；仅总量时降级为低置信度汇总 |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` 与 Orca `orca-claude-usage.json` | 流式分片按字段取最大值合并；日汇总仅补明细未覆盖的 `(日期, 模型)` |
| **Codex** | `~/.codex/sessions` 与 Orca `codex-runtime-home` 会话 | 64 KiB 分块逐行读取，支持超过 64 MiB 的大日志；按累计 total 去重并合并镜像副本 |
| **OpenCode** | `~/.local/share/opencode/opencode.db`（支持 `XDG_DATA_HOME`）与 Orca `orca-opencode-usage.json` | 按 `session_message` → `message` 优先级只读探测；DB 缺失或无事件时退回快照 |
| **Gemini CLI** | `~/.gemini/tmp/*/chats/*.json` | `tokens.input` 已含缓存读；`thoughts` 单列为 `reasoning` |
| **pi** | `~/.pi/agent/sessions/**/*.jsonl` | 同时兼容 `camelCase` 与 `snake_case` 字段 |

---

## 统计口径与计价规则

### 统一 Token 恒等式

```text
totalTokens = inputTokens + cacheWriteTokens + outputTokens + reasoningTokens
              └── 已包含 cachedInputTokens（缓存读取只计一次，绝不二次累加）
```

- 估算费用时，未命中缓存的输入 Token 按 `max(0, inputTokens - cachedInputTokens)` 计算，避免缓存读重复计费。
- 推理 Token（`reasoningTokens`）统一按对应模型的输出单价计费。

### 四级计价优先级

| 优先级 | 计价来源 | 说明 |
| --- | --- | --- |
| **1** | 来源原生实报费用（`reported`） | 只要来源日志自带费用字段，优先原样保留 |
| **2** | 本地自定义单价（`pricing.json` 及 `pricingFiles`） | 支持 USD 或按 `usd_rate` 折算 CNY，支持自定义模型 `aliases` |
| **3** | 本机 CC Switch `model_pricing`（`~/.cc-switch/cc-switch.db`，只读） | 若本机存在 CC Switch 数据库则自动作为只读兜底 |
| **4** | 内置公开模型族价格表（`src/pricing.ts`） | 内置 **Claude 4 / 4.5 / 3.5**、**GPT-5 / 4o / 4.1 / o1 / o3 / o4-mini**、**Gemini 2.5 / 3**、**DeepSeek V4**、**Qwen 4** |

> [!TIP]
> 无匹配规则的模型事件保持 `null`（显示为**未计价**），绝不虚构 `$0.00` 或猜测金额。在 [`pricing.json`](#custom-pricing) 补充单价后点击「刷新」即可实时生效，无需重扫历史日志。

---

## 配置说明

### 插件设置（`orca-plugin.json`）

| 设置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `language` | `"auto" \| "en" \| "zh-CN"` | `"auto"` | 侧栏界面与底部状态栏语言；`auto` 自动跟随 Orca，也可在侧栏右上角一键切换 |
| `sources.<source>.enabled` | `boolean` | `true` | 分别启停 `antigravity`、`claude`、`codex`、`opencode`、`gemini`、`pi` |
| `externalDashboardUrl` | `string` | `""` | 可选 `http://` / `https://` 外部网页控制台地址；留空时自动隐藏「完整洞察 ↗」按钮 |
| `checkUpdates` | `boolean` | `false` | 可选更新提醒（默认关闭以保持零出站网络）；开启后仅由 Worker 每 6 小时静默检查 GitHub Latest Release，有新版时在底部状态栏追加 `· ↑` 并在侧栏顶部展示可关闭更新条，支持一键立即更新（调用官方 `orca plugin update`，权限扩张时自动降级展示 `--approve` 命令复制） |

<details>
<summary><strong>进阶配置 · 本地配置文件（<code>~/.config/multi-model-usage/config.json</code>）</strong></summary>

<br />

无需改源码即可对接外部本机控制台、追加自定义报价文件或配置 OpenCode 路由日志（支持环境变量 `ORCA_USAGE_CONFIG` 覆盖路径；Windows 默认位于 `%APPDATA%\multi-model-usage\config.json`）：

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

</details>

<a id="custom-pricing"></a>
<details>
<summary><strong>进阶配置 · 自定义模型单价（<code>~/.config/multi-model-usage/pricing.json</code>）</strong></summary>

<br />

单位为**每百万 Token**（默认 USD，也支持通过 `usd_rate` 折算 CNY），并支持 `aliases` 映射：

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

</details>

<details>
<summary><strong>进阶扩展 · 本机 Unix 套接字共享（IPC）与分支需求对账</strong></summary>

<br />

- **本机 Unix 套接字共享（`src/usage-link.ts`）：** macOS / Linux 下运行中的 Worker 会在当前用户私有目录 `~/.cache/orca-usage-v1/`（`0700`，校验 UID，不监听 TCP 端口）建立临时 Unix socket，允许本机外部工具直接复用 Worker 内存中的已提交全量视图，避免重复扫描。
- **分支到需求对账（`requirementLinks`）：** `buildInsights` 支持可选传入精确关联 `requirementLinks: Array<{ reqId, projectPath, gitBranch }>`，按「独占 / 共享重叠 / 未归属」三桶做全量对账，不按标题相似度猜测归属。

</details>

---

## 常见问题与排障

<details>
<summary><strong>首次安装为什么会提示附带 <code>--approve &lt;fingerprint&gt;</code>？</strong></summary>

<br />

Orca 的插件安全模型要求在启用任意 `trusted-worker` 插件前，由用户显式确认权限指纹。首次执行 `orca plugin install` 时终端会打印 2 项自有权限（`storage:own`、`settings:own`）及确认命令，按提示执行一次（或在图形界面点击 **Approve & Install**）即可完成启用。

</details>

<details>
<summary><strong>为什么部分模型显示「未计价」而不是 <code>$0.00</code>？</strong></summary>

<br />

为避免误导账单，私有中转模型、自定义别名或纯订阅制未报价模型默认保持 `null`（未计价）。你可以在 `~/.config/multi-model-usage/pricing.json`（详见[自定义模型单价](#custom-pricing)）补充单价或别名后点击「刷新」，新价格会直接作用于已有账本记录，无需重扫日志。

</details>

<details>
<summary><strong>为什么这里的总 Token 比某些其他统计工具略低？</strong></summary>

<br />

部分工具会把已含在 `inputTokens` 内的 `cachedInputTokens` 二次累加，或重复计入流式分片与汇总快照。本插件严格执行 `totalTokens = inputTokens + cacheWriteTokens + outputTokens + reasoningTokens`，并对 Codex 累计计数与跨源镜像副本做严格去重。

</details>

<details>
<summary><strong>某个 Agent 显示无数据怎么排查？</strong></summary>

<br />

1. 检查 **Settings → Plugins → Multi-Model Usage Dashboard** 中对应来源开关是否已开启。
2. 核对[六类来源](#六类来源全部只读)对应的本机日志路径是否存在且至少完成过一次会话回合。
3. 点击侧栏右上角「刷新」；若某来源读取异常或仅存在汇总数据，工具栏下方会自动出现非阻断状态提示条。

</details>

<details>
<summary><strong>是否支持 macOS、Linux 和 Windows？账本与配置存在哪里？</strong></summary>

<br />

三平台均已通过 GitHub Actions CI（`ubuntu-latest` / `macos-latest` / `windows-latest` 全量 218 条单测）：
- **本地 SQLite 账本：** `~/.local/share/orca-usage-ledger/usage.sqlite`（Windows 为 `%USERPROFILE%\.local\share\orca-usage-ledger\usage.sqlite`）
- **可选配置 / 自定义价格：** `~/.config/multi-model-usage/`（Linux 支持 `$XDG_CONFIG_HOME/multi-model-usage/`，Windows 为 `%APPDATA%\multi-model-usage\`，也可通过 `ORCA_USAGE_CONFIG` 指定）

</details>

---

## 开发与参与贡献

侧栏前端代码（`preview/i18n.js`、`preview/renderer.js`、`preview/pagination.js`、`preview/bridge.js`）已在仓库内完全自包含，修改后执行打包脚本即可更新 `preview/usage.js`：

```bash
# 1. 修改 preview/*.js 后重新打包自包含侧栏脚本
npm run build:preview

# 2. 运行完整 Node 单测（218 条用例）
npm test

# 3. 运行 Orca 插件集成测试与清单校验（需已安装 Orca CLI）
orca plugin test .
orca plugin validate .
```

欢迎提交 PR 或 Issue！如需新增本地 Agent 解析器（`src/sources/`）或补充内置公开模型报价（`src/pricing.ts`），请前往 [Issues](https://github.com/Eleanore2018/orca-usage-dashboard/issues) 讨论或直接附带 `tests/` 单测提交 PR。

---

<div align="center">

[更新日志](./CHANGELOG.md) · [历史发行版](https://github.com/Eleanore2018/orca-usage-dashboard/releases) · [反馈问题](https://github.com/Eleanore2018/orca-usage-dashboard/issues) · [回到顶部 ↑](#top)

<sub>基于 <a href="./LICENSE">MIT License</a> 开源 © 2026 multi-model-usage contributors</sub>

</div>
