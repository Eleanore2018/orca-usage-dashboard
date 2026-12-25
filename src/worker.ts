// Worker 运行时核心：六类来源只读扫描 -> 去重聚合 -> 有界快照原子替换 -> 内存全量视图。
// 宿主硬限制（本机 Orca 实测）：storage 单值 <= 262144 字节、插件存储总量 <= 5242880 字节、
// 键数 <= 1024；面板请求响应 <= 1MiB。全量事件（本机约 29k 条 / 22MB）不能放入插件 storage，
// 因此采用「有界快照 + 内存全量」：
// - 持久化快照只保存恢复所需的有界数据：全量 summary、有界聚合行（模型/来源/项目/日趋势，
//   超预算时按用量保留头部行并显式记录截断元数据）、扫描来源状态、按字节预算保留的最新明细
//   （recentRequests）。整个快照文档（manifest + 全部块）受 SNAPSHOT_DOC_BUDGET_BYTES 约束。
// - 完整去重事件保留在 Worker 内存（liveEvents），getDashboard/refresh 的视图一律由内存全量
//   事件重算；worker 重启后首次刷新重建全量，恢复期视图由有界快照合成并显式标注降级。
// - 面板走 summaryOnly 与 getRequestPage，旧调用超预算时先缩减请求明细（requestsTruncated/requestsTotal），仍超限时
//   确定性缩减聚合行（aggregatesTruncated/aggregateRowCounts），绝不静默丢失或伪装完整。
// Token 总量口径（与设计规格裁定一致）：totalTokens = input + cacheWrite + output + reasoning；
// inputTokens 已含 cachedInputTokens 只计一次，缓存写入单列计入，绝不双计缓存读取。
// 不变式：
// 1. 刷新串行化：同一时刻至多一次扫描；刷新进行中的请求复用当前结果，且最多合并安排一次 pending refresh；
//    已安排未触发的 pending timer 也是待处理刷新，期间新请求加入该 pending 结果，绝不额外扫描或重复排队。
// 2. 快照替换原子性：先写 dashboard.snapshot.v1.tmp（超单值上限时拆为带 generation 的块 + manifest），
//    读回做全字段 schema 校验并核对聚合行恒等式（含截断省略量），再写正式键
//    dashboard.snapshot.v1；提交前任何失败都保留上一个成功快照并暴露 refreshError。
//    正式键写入 promise resolve = 不可回滚提交点，内存更新 + refreshError 清理紧随其后；
//    其后的 post/清理/设置/状态栏是 best-effort 副作用，失败或 dispose 都不把已提交的刷新报告为失败。
//    存储恢复同样过聚合恒等式门禁：损坏/篡改的 v3 文档被拒绝并清理，等待首次刷新重建。
// 3. 只读边界：scanUsage 只读来源与可选价格表。明细与扫描进度写入用户私有 SQLite，快照写入插件 storage，
//    本机网页经用户私有目录内的临时 Unix socket 读取视图。
// 4. 状态栏 best-effort：statusBar.update 失败只记日志，绝不使刷新失败。
// 5. dispose 语义：清理轮询/pending timer 并拒绝 pending 等待者；in-flight 扫描在提交前的门禁处终止
//    （禁止写正式键、更新内存、post 与状态栏），请求得到稳定错误；正式键写入 resolve 后的 dispose
//    不改变已提交刷新的成功结果，临时键/旧块清理照常。getDashboard 仍可读旧结果。
//    activate 保存全部 handler/command Disposable，重复 activate 或 deactivate 先释放旧注册项。
// 内存态 liveEvents / lastSnapshot / refreshing / pendingRefresh 是运行时权威；存储快照用于跨重启恢复。
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  SOURCE_LABELS,
  REQUEST_PAGE_SIZE,
  type RequestPage,
  type RequestPageInput,
  type AgentSource,
  isUsageEvent,
  isFiniteNonNegative,
  isStringOrNull,
  type DashboardDayRow,
  type DashboardModelRow,
  type DashboardProjectRow,
  type DashboardResponse,
  type DashboardSourceRow,
  type DashboardSummary,
  type InsightsResponse,
  type ModelDetail,
  type PluginUpdateResult,
  type SourceState,
  type SourceStatus,
  type UpdateAvailability,
  type UsageDashboard,
  type UsageEvent,
  type UsageFilter,
} from './protocol.ts'
import { defaultFilter, normalizeFilter, dedupeUsageEvents, buildDashboard, buildModelDetail, orderedRequests, resolveEventCost, aggregateMatched, filterUniqueEvents, matchedModelDetail } from './aggregate.ts'
import type { AllSourcesResult, SourceScanConfig } from './sources/index.ts'
import { scanUsage } from './usage-scan.ts'
import { toLocalDateKey } from './date-range.ts'
import { serveUsage } from './usage-link.ts'
import { buildInsights, normalizeScope, scopeEvents, USAGE_INTERVAL_MS, type InsightsRequest } from './insights.ts'
import { loadLocalConfig, sanitizeExternalUrl } from './local-config.ts'

const SNAPSHOT_KEY = 'dashboard.snapshot.v1'
const SNAPSHOT_TMP_KEY = 'dashboard.snapshot.v1.tmp'
const SNAPSHOT_CHUNK_PREFIX = 'dashboard.snapshot.v1.chunk.'
const SETTINGS_KEY = 'dashboard.settings.v1'
const HOST_LOCALE_KEY = 'ui.hostLocale'
const LANGUAGE_SETTING_KEY = 'language'
const CHECK_UPDATES_SETTING_KEY = 'checkUpdates'
const SNAPSHOT_VERSION = 3
const GITHUB_LATEST_RELEASE_URL = 'https://api.github.com/repos/Eleanore2018/orca-usage-dashboard/releases/latest'
const GITHUB_RELEASES_PREFIX = 'https://github.com/Eleanore2018/orca-usage-dashboard/releases/'
const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 5_000
const UPDATE_CLI_TIMEOUT_MS = 60_000

export interface CliExecResult {
  exitCode: number | null
  stdout: string
  stderr: string
  notFound?: boolean
  timedOut?: boolean
}

/** 可注入的只传参 CLI 执行器（绝不经 shell 拼接，防止命令注入；测试可替换）。 */
export type OrcaCliRunner = (bin: string, args: string[], timeoutMs: number) => Promise<CliExecResult>

const defaultCliRunner: OrcaCliRunner = (bin, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) {
        return resolve({ exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      }
      const err = error as NodeJS.ErrnoException & { code?: string | number; killed?: boolean; signal?: string }
      const notFound = err.code === 'ENOENT'
      const timedOut = Boolean(err.killed && err.signal)
      const exitCode = typeof err.code === 'number' ? err.code : null
      resolve({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), notFound, timedOut })
    })
  })

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** 从 `orca plugin update --json` 返回体或文本中提取官方给出的 `--approve` 命令。 */
function extractApproveCommand(pluginKey: string, parsed: Record<string, unknown> | null, rawText: string): string {
  const fallback = `orca plugin update ${pluginKey}`
  const cmdRegex = /orca\s+plugin\s+update\s+[^\n"'`]+--approve\s+[^\s"'`,;)]+/
  const candidates: string[] = []
  if (parsed) {
    const err = parsed.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : null
    if (typeof err?.message === 'string') candidates.push(err.message)
    const data = err?.data && typeof err.data === 'object' ? (err.data as Record<string, unknown>) : null
    if (typeof data?.approveCommand === 'string') candidates.push(data.approveCommand)
    if (typeof data?.command === 'string') candidates.push(data.command)
    if (Array.isArray(data?.nextSteps)) {
      for (const step of data.nextSteps) {
        if (typeof step === 'string') candidates.push(step)
      }
    }
    const fingerprint =
      (typeof data?.fingerprint === 'string' && data.fingerprint.trim()) ||
      (typeof data?.approvalFingerprint === 'string' && data.approvalFingerprint.trim()) ||
      (typeof data?.consentFingerprint === 'string' && data.consentFingerprint.trim()) ||
      ''
    if (fingerprint) {
      return `orca plugin update ${pluginKey} --approve ${fingerprint}`
    }
  }
  candidates.push(rawText)
  for (const text of candidates) {
    const match = cmdRegex.exec(text)
    if (match) return match[0].trim()
  }
  return fallback
}

export type UiLanguage = 'zh-CN' | 'en'

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string | null
  normalized: string
}

/** 解析 SemVer（支持可选前导 v/V 及预发布/构建后缀）；非法版本返回 null。 */
export function parseSemver(raw: unknown): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^[vV]/, '')
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  const prerelease = match[4] ?? null
  return { major, minor, patch, prerelease, normalized: prerelease ? `${major}.${minor}.${patch}-${prerelease}` : `${major}.${minor}.${patch}` }
}

/** SemVer 比较：a > b 返回 1，相等返回 0，a < b 返回 -1，任一非法返回 null。 */
export function compareSemver(aRaw: string, bRaw: string): number | null {
  const a = parseSemver(aRaw)
  const b = parseSemver(bRaw)
  if (!a || !b) return null
  for (const [x, y] of [[a.major, b.major], [a.minor, b.minor], [a.patch, b.patch]] as const) {
    if (x !== y) return x > y ? 1 : -1
  }
  if (a.prerelease === b.prerelease) return 0
  if (a.prerelease === null) return 1
  if (b.prerelease === null) return -1
  const aParts = a.prerelease.split('.')
  const bParts = b.prerelease.split('.')
  for (let i = 0; i < Math.max(aParts.length, bParts.length); i += 1) {
    const ap = aParts[i]
    const bp = bParts[i]
    if (ap === undefined) return -1
    if (bp === undefined) return 1
    if (ap === bp) continue
    const aNum = /^\d+$/.test(ap)
    const bNum = /^\d+$/.test(bp)
    if (aNum && bNum) return Number(ap) > Number(bp) ? 1 : -1
    if (aNum !== bNum) return aNum ? -1 : 1
    return ap > bp ? 1 : -1
  }
  return 0
}

/** 仅当 candidate 为合法稳定版（无预发布后缀）且严格高于 current 时返回 true。 */
export function isNewerStableVersion(current: string, candidate: string): boolean {
  const parsedCandidate = parseSemver(candidate)
  if (!parsedCandidate || parsedCandidate.prerelease !== null) return false
  const cmp = compareSemver(candidate, current)
  return cmp !== null && cmp > 0
}

let cachedManifestVersion: string | null = null

/** 从插件清单读取当前版本号（仅读一次并缓存，异常时回退 0.0.0）。 */
export function resolvePluginManifestVersion(): string {
  if (cachedManifestVersion !== null) return cachedManifestVersion
  try {
    const raw = readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed?.version === 'string' && parseSemver(parsed.version)) {
      cachedManifestVersion = parsed.version.trim().replace(/^[vV]/, '')
      return cachedManifestVersion
    }
  } catch {
    // ignore manifest read errors
  }
  cachedManifestVersion = '0.0.0'
  return cachedManifestVersion
}

function sanitizeReleaseUrl(rawUrl: unknown, latestVersion: string): string {
  const fallback = `${GITHUB_RELEASES_PREFIX}tag/v${latestVersion}`
  const safe = sanitizeExternalUrl(rawUrl)
  if (!safe || !safe.startsWith(GITHUB_RELEASES_PREFIX)) return fallback
  return safe
}

export type UpdateReleaseFetcher = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

const defaultReleaseFetcher: UpdateReleaseFetcher = (url, init) => fetch(url, init)

export function normalizeUiLanguage(raw: unknown): UiLanguage | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase()
  if (!value || value === 'auto') return null
  if (value === 'zh' || value.startsWith('zh-') || value.startsWith('zh_')) return 'zh-CN'
  if (value === 'en' || value.startsWith('en-') || value.startsWith('en_')) return 'en'
  return 'en'
}

function detectSystemLanguage(): UiLanguage {
  const envLocale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || ''
  const fromEnv = normalizeUiLanguage(envLocale.split('.')[0])
  if (fromEnv) return fromEnv
  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale
    const fromIntl = normalizeUiLanguage(intlLocale)
    if (fromIntl) return fromIntl
  } catch {
    // ignore Intl locale detection errors
  }
  return 'en'
}

function formatStatusBarCopy(
  lang: UiLanguage,
  totalTokens: number,
  updateAvailable: UpdateAvailability | null = null
): { text: string; tooltip: string } {
  const count = fmtTokens(totalTokens)
  if (lang === 'zh-CN') {
    if (updateAvailable) {
      return {
        text: `今日 ${count} tokens · ↑`,
        tooltip: `多模型用量看板：今天的 Token 总数 · 发现新版本 v${updateAvailable.latestVersion}（当前 v${updateAvailable.currentVersion}，点击查看更新）`
      }
    }
    return {
      text: `今日 ${count} tokens`,
      tooltip: '多模型用量看板：今天的 Token 总数（点击查看）'
    }
  }
  if (updateAvailable) {
    return {
      text: `Today ${count} tokens · ↑`,
      tooltip: `Multi-Model Usage Dashboard: Today's token total · Update available: v${updateAvailable.latestVersion} (current v${updateAvailable.currentVersion}, click to view)`
    }
  }
  return {
    text: `Today ${count} tokens`,
    tooltip: "Multi-Model Usage Dashboard: Today's token total (click to view)"
  }
}
// 宿主硬限制（本机 Orca 1.4.304 实测）：storage 单值 262144 字节、插件存储总量 5242880 字节、键数 1024；
// 面板请求响应 1MiB。全量事件（本机约 29k 条 / 22MB）无法整体持久化，快照只存有界恢复数据。
const STORAGE_VALUE_LIMIT_BYTES = 262_144
const CHUNK_BUDGET_BYTES = 200_000
const CHUNK_COUNT_LIMIT = 20
// 快照文档总预算：manifest + 全部事件块的序列化总量上限，为 settings 键与未来增长留余量，
// 远低于宿主 5MiB 总量上限。聚合行与近期明细都在该预算内确定性有界化。
const SNAPSHOT_DOC_BUDGET_BYTES = 2_000_000
// manifest（summary + 来源状态 + 聚合行 + 截断元数据）单独受宿主单值上限约束，留 12KB 余量。
const MANIFEST_BUDGET_BYTES = STORAGE_VALUE_LIMIT_BYTES - 12_288
// 响应预算：宿主对面板请求响应强制 1MiB 上限（实测 too_large）。整个响应（dashboard + modelDetail）
// 序列化后必须低于该值；明细先按条数/字节初裁，再按整体响应大小终裁，截断状态显式返回。
const RESPONSE_BUDGET_BYTES = 900_000
const RESPONSE_DETAIL_BUDGET_BYTES = 400_000
// 明细条数上限（与字节预算双重约束）：防止极端小事件下响应元素数失控。
const RESPONSE_REQUEST_LIMIT = 1_000
// 快照近期明细预算：7 天窗口内按字节预算保留最新事件（恢复期 today/week 视图的数据基础）。
const RECENT_WINDOW_MS = 7 * 86_400_000
const RECENT_BUDGET_BYTES = 1_200_000
const STATUS_BAR_ITEM_ID = 'usage-today'
const PANEL_ID = 'multi-model-usage'
const DEFAULT_POLL_INTERVAL_MS = USAGE_INTERVAL_MS
const DEFAULT_PENDING_REFRESH_DELAY_MS = 250
const OPEN_COMMAND_TIMEOUT_MS = 5_000

const ALL_SOURCES = Object.keys(SOURCE_LABELS) as AgentSource[]
const SOURCE_STATE_VALUES: readonly SourceState[] = ['loaded', 'missing', 'read-failed', 'aggregate-only', 'duplicate-detected']

/** 生产使用共享 scanUsage，测试可注入返回原始事件的扫描器。 */
export type DashboardScanner = (homeDir: string, config: SourceScanConfig) => AllSourcesResult | Promise<AllSourcesResult>

export interface DashboardWorkerDeps {
  scan?: DashboardScanner
  homeDir?: string
  now?: () => number
  /** 0 表示不启动轮询（测试用）。 */
  pollIntervalMs?: number
  pendingRefreshDelayMs?: number
  /** 可选更新检查的只读 HTTP 拉取器（测试注入，生产默认全局 fetch；仅在 checkUpdates=true 时调用）。 */
  fetchRelease?: UpdateReleaseFetcher
  /** 当前插件版本号覆盖（测试用；生产默认读取 orca-plugin.json）。 */
  currentVersion?: string
  /** 可选更新检查周期（毫秒，默认 6 小时；0 表示不启后台周期定时器）。 */
  updateCheckIntervalMs?: number
  /** 单次更新检查超时（毫秒，默认 5000ms）。 */
  updateCheckTimeoutMs?: number
  /** 一键更新调用本机 `orca plugin update` 的 CLI 执行器与候选列表（测试注入）。 */
  cliRunner?: OrcaCliRunner
  cliCandidates?: string[]
}

/** 单个聚合维度的有界化元数据：kept 为保留行数（按用量排序的头部），total 为截断前总行数，
 * omitted* 为被省略行的 Token/请求合计，保证 summary 全量口径可由「保留行 + 省略量」重建。 */
export interface DimensionBound {
  kept: number
  total: number
  omittedTokens: number
  omittedRequestCount: number
}

/** 快照聚合行有界化元数据：modelDailyDropped/dayModelsDropped 标记被整体丢弃的次级分解
 * （per-model daily 与 per-day models，面板趋势只用顶层 days），维度截断见各 DimensionBound。 */
export interface SnapshotAggregateBounds {
  modelDailyDropped: boolean
  dayModelsDropped: boolean
  models: DimensionBound
  projects: DimensionBound
  days: DimensionBound
}

/** 聚合行是否被有界化（任一次级分解被丢弃或任一维度行数被截断）。 */
export function aggregateBoundsTruncated(bounds: SnapshotAggregateBounds): boolean {
  return (
    bounds.modelDailyDropped ||
    bounds.dayModelsDropped ||
    bounds.models.kept < bounds.models.total ||
    bounds.projects.kept < bounds.projects.total ||
    bounds.days.kept < bounds.days.total
  )
}

/** 未截断（全量保留）的有界化元数据：供小快照与 check seed 使用。 */
export function fullAggregateBounds(models: DashboardModelRow[], projects: DashboardProjectRow[], days: DashboardDayRow[]): SnapshotAggregateBounds {
  const dimension = (rows: Array<{ totalTokens: number; requestCount: number }>): DimensionBound => ({
    kept: rows.length,
    total: rows.length,
    omittedTokens: 0,
    omittedRequestCount: 0
  })
  return { modelDailyDropped: false, dayModelsDropped: false, models: dimension(models), projects: dimension(projects), days: dimension(days) }
}

/** 持久化有界快照（v3）：全量口径 summary + 有界聚合行（含截断元数据）+ 扫描来源状态 + 字节预算内的最新明细。
 * 完整事件只在 Worker 内存（liveEvents）；重启后首次刷新重建全量，恢复期视图由本快照合成并标 degraded。
 * v1/v2 不再兼容：v1 体积必然超限，v2 总量口径不含 cacheWrite 且无聚合有界化元数据，均视为无快照由首次刷新重建。 */
export interface StoredSnapshot {
  version: number
  savedAtMs: number
  summary: DashboardSummary
  sourceStatuses: SourceStatus[]
  models: DashboardModelRow[]
  sources: DashboardSourceRow[]
  projects: DashboardProjectRow[]
  days: DashboardDayRow[]
  aggregateBounds: SnapshotAggregateBounds
  recentRequests: UsageEvent[]
  recentRequestsTruncated: boolean
  totalEventCount: number
}

/** 内存权威态：liveEvents 非 null 表示本进程已完成至少一次全量扫描；否则视图由有界快照合成（degraded）。 */
interface SnapshotState {
  snapshot: StoredSnapshot
  liveEvents: UsageEvent[] | null
}

export interface DashboardWorkerCore {
  /** 网页只从已完成提交的全量事件读取，手动刷新加入相同扫描。 */
  insights(request: InsightsRequest, summaryOnly?: boolean): Promise<InsightsResponse>
  /** 串行化刷新；扫描/校验失败时 reject（调用方决定如何暴露 refreshError）。 */
  requestRefresh(filter?: Partial<UsageFilter>, detailModel?: string): Promise<DashboardResponse>
  /** 面板 refresh 请求语义：失败不 reject，保留上一份快照并在响应中暴露 refreshError。 */
  refreshResponse(filter?: Partial<UsageFilter>, detailModel?: string, summaryOnly?: boolean): Promise<DashboardResponse>
  getDashboard(filter?: Partial<UsageFilter>, detailModel?: string, summaryOnly?: boolean): Promise<DashboardResponse>
  getRequestPage(input: RequestPageInput, panelId?: string): Promise<RequestPage>
  getSnapshot(): UsageDashboard
  getLanguage(): UiLanguage
  getUpdateAvailable(): UpdateAvailability | null
  checkForUpdates(force?: boolean): Promise<UpdateAvailability | null>
  runPluginUpdate(): Promise<PluginUpdateResult>
  dispose(): void
}

/** summary 校验：所有计数为非负有限数、cached <= input、总量恒等式成立；防止半份/损坏快照成为正式快照。 */
function validateSummary(summary: DashboardSummary): boolean {
  const counters = [
    summary.totalTokens,
    summary.inputTokens,
    summary.cachedInputTokens,
    summary.cacheWriteTokens,
    summary.outputTokens,
    summary.reasoningTokens,
    summary.requestCount,
    summary.activeModelCount,
    summary.pricedEventCount,
    summary.unpricedEventCount
  ]
  if (!counters.every(isFiniteNonNegative)) return false
  if (!isFiniteNonNegative(summary.cacheHitPercent) || summary.cacheHitPercent > 100) return false
  if (summary.costUsd !== null && !isFiniteNonNegative(summary.costUsd)) return false
  if (summary.cachedInputTokens > summary.inputTokens) return false
  return summary.totalTokens === summary.inputTokens + summary.cacheWriteTokens + summary.outputTokens + summary.reasoningTokens
}

/** SourceStatus 全字段 schema 校验：source/state 枚举、非负计数、可空时间与错误字段。 */
function isSourceStatus(value: unknown): value is SourceStatus {
  if (!value || typeof value !== 'object') return false
  const status = value as Record<string, unknown>
  return (
    ALL_SOURCES.includes(status.source as AgentSource) &&
    SOURCE_STATE_VALUES.includes(status.state as SourceState) &&
    isFiniteNonNegative(status.filesRead) &&
    isFiniteNonNegative(status.eventCount) &&
    isFiniteNonNegative(status.duplicateCount) &&
    (status.lastSuccessfulReadMs === null || isFiniteNonNegative(status.lastSuccessfulReadMs)) &&
    isStringOrNull(status.errorMessage)
  )
}

/** 单维度有界化元数据校验：计数非负、kept <= total、省略量非负；kept == total 时省略量必须为 0。 */
function isDimensionBound(value: unknown): value is DimensionBound {
  if (!value || typeof value !== 'object') return false
  const bound = value as Record<string, unknown>
  return (
    isFiniteNonNegative(bound.kept) &&
    isFiniteNonNegative(bound.total) &&
    isFiniteNonNegative(bound.omittedTokens) &&
    isFiniteNonNegative(bound.omittedRequestCount) &&
    (bound.kept as number) <= (bound.total as number) &&
    ((bound.kept as number) < (bound.total as number) || ((bound.omittedTokens as number) === 0 && (bound.omittedRequestCount as number) === 0))
  )
}

function isAggregateBounds(value: unknown): value is SnapshotAggregateBounds {
  if (!value || typeof value !== 'object') return false
  const bounds = value as Record<string, unknown>
  return (
    typeof bounds.modelDailyDropped === 'boolean' &&
    typeof bounds.dayModelsDropped === 'boolean' &&
    isDimensionBound(bounds.models) &&
    isDimensionBound(bounds.projects) &&
    isDimensionBound(bounds.days)
  )
}

/** 模型行 schema 校验：Token 恒等式（含 cacheWrite、cached <= input）、非负计数与 daily 结构。 */
function isModelRow(value: unknown): value is DashboardModelRow {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  const counters = [row.totalTokens, row.inputTokens, row.cachedInputTokens, row.cacheWriteTokens, row.outputTokens, row.reasoningTokens, row.requestCount, row.projectCount, row.sessionCount, row.pricedEventCount, row.unpricedEventCount]
  return (
    typeof row.model === 'string' &&
    Array.isArray(row.rawModels) && row.rawModels.every((item) => typeof item === 'string') &&
    Array.isArray(row.sources) && row.sources.every((item) => ALL_SOURCES.includes(item as AgentSource)) &&
    counters.every(isFiniteNonNegative) &&
    (row.cachedInputTokens as number) <= (row.inputTokens as number) &&
    (row.totalTokens as number) === (row.inputTokens as number) + (row.cacheWriteTokens as number) + (row.outputTokens as number) + (row.reasoningTokens as number) &&
    isFiniteNonNegative(row.sharePercent) && (row.sharePercent as number) <= 100 &&
    isFiniteNonNegative(row.cacheHitPercent) && (row.cacheHitPercent as number) <= 100 &&
    (row.costUsd === null || isFiniteNonNegative(row.costUsd)) &&
    (row.lastUsedAt === null || isFiniteNonNegative(row.lastUsedAt)) &&
    Array.isArray(row.daily) && row.daily.every(isDayRow)
  )
}

function isSourceRow(value: unknown): value is DashboardSourceRow {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return (
    ALL_SOURCES.includes(row.source as AgentSource) &&
    isFiniteNonNegative(row.totalTokens) &&
    isFiniteNonNegative(row.requestCount) &&
    (row.costUsd === null || isFiniteNonNegative(row.costUsd)) &&
    isFiniteNonNegative(row.sharePercent) &&
    (row.lastUsedAt === null || isFiniteNonNegative(row.lastUsedAt))
  )
}

function isProjectRow(value: unknown): value is DashboardProjectRow {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return (
    typeof row.projectName === 'string' &&
    isStringOrNull(row.projectPath) &&
    Array.isArray(row.gitBranches) && row.gitBranches.every((item) => typeof item === 'string') &&
    Array.isArray(row.sources) && row.sources.every((item) => ALL_SOURCES.includes(item as AgentSource)) &&
    isFiniteNonNegative(row.totalTokens) &&
    isFiniteNonNegative(row.requestCount) &&
    (row.lastUsedAt === null || isFiniteNonNegative(row.lastUsedAt))
  )
}

function isDayRow(value: unknown): value is DashboardDayRow {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return (
    typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date) &&
    isFiniteNonNegative(row.totalTokens) &&
    isFiniteNonNegative(row.requestCount) &&
    Array.isArray(row.models) &&
    row.models.every((item) => {
      if (!item || typeof item !== 'object') return false
      const entry = item as Record<string, unknown>
      return typeof entry.model === 'string' && isFiniteNonNegative(entry.totalTokens)
    })
  )
}

/** 存储快照解析（v3 有界快照）：结构损坏（版本不符、数组含坏元素、summary/聚合行/有界化元数据不合法）
 * 一律视为无快照，走空看板。v1/v2 快照不再兼容，由首次刷新重建（README 已说明升级丢弃语义）。 */
function parseStoredSnapshot(raw: unknown): StoredSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const doc = raw as Record<string, unknown>
  if (doc.version !== SNAPSHOT_VERSION) return null
  if (!isFiniteNonNegative(doc.savedAtMs)) return null
  if (!Array.isArray(doc.sourceStatuses) || !doc.sourceStatuses.every(isSourceStatus)) return null
  if (!doc.summary || typeof doc.summary !== 'object' || !validateSummary(doc.summary as DashboardSummary)) return null
  if (!Array.isArray(doc.models) || !doc.models.every(isModelRow)) return null
  if (!Array.isArray(doc.sources) || !doc.sources.every(isSourceRow)) return null
  if (!Array.isArray(doc.projects) || !doc.projects.every(isProjectRow)) return null
  if (!Array.isArray(doc.days) || !doc.days.every(isDayRow)) return null
  if (!isAggregateBounds(doc.aggregateBounds)) return null
  if (!Array.isArray(doc.recentRequests) || !doc.recentRequests.every(isUsageEvent)) return null
  if (typeof doc.recentRequestsTruncated !== 'boolean' || !isFiniteNonNegative(doc.totalEventCount)) return null
  return {
    version: SNAPSHOT_VERSION,
    savedAtMs: doc.savedAtMs,
    summary: doc.summary as DashboardSummary,
    sourceStatuses: doc.sourceStatuses as SourceStatus[],
    models: doc.models as DashboardModelRow[],
    sources: doc.sources as DashboardSourceRow[],
    projects: doc.projects as DashboardProjectRow[],
    days: doc.days as DashboardDayRow[],
    aggregateBounds: doc.aggregateBounds,
    recentRequests: doc.recentRequests as UsageEvent[],
    recentRequestsTruncated: doc.recentRequestsTruncated,
    totalEventCount: doc.totalEventCount as number
  }
}

/** 错误消息收敛：只保留稳定描述，避免把可能含路径或正文的原始堆栈透传给面板。 */
function stableErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message.slice(0, 200)
  return 'refresh failed (unexpected error)'
}

/** 有界快照一致性：summary 必须与「保留聚合行 + 显式省略量」恒等（模型/项目/日趋势的 Token 与请求总和）。
 * v3 快照只存近期明细，无法由明细重聚合全量 summary，改用聚合行恒等式核对读回文档；
 * 聚合行被有界化时，省略量必须恰好补齐差额，绝不允许静默丢量。 */
function boundedSnapshotConsistent(doc: StoredSnapshot): boolean {
  const bounds = doc.aggregateBounds
  const sumTokens = (rows: Array<{ totalTokens: number }>): number => rows.reduce((sum, row) => sum + row.totalTokens, 0)
  const sumRequests = (rows: Array<{ requestCount: number }>): number => rows.reduce((sum, row) => sum + row.requestCount, 0)
  const dimensionConsistent = (rows: Array<{ totalTokens: number; requestCount: number }>, bound: DimensionBound): boolean =>
    rows.length === bound.kept &&
    bound.total >= bound.kept &&
    sumTokens(rows) + bound.omittedTokens === doc.summary.totalTokens &&
    sumRequests(rows) + bound.omittedRequestCount === doc.summary.requestCount
  if (!dimensionConsistent(doc.models, bounds.models)) return false
  if (!dimensionConsistent(doc.projects, bounds.projects)) return false
  if (!dimensionConsistent(doc.days, bounds.days)) return false
  if (bounds.modelDailyDropped && doc.models.some((row) => row.daily.length > 0)) return false
  if (bounds.dayModelsDropped && doc.days.some((row) => row.models.length > 0)) return false
  return (
    doc.totalEventCount >= doc.recentRequests.length &&
    doc.recentRequestsTruncated === (doc.totalEventCount > doc.recentRequests.length)
  )
}

/** 快照文档拆分为可存储的 parts：小文档单 part（内联）；大文档 manifest + 近期明细块。
 * 块按累计 UTF-8 字节预算切分（含 JSON 分隔符余量），单事件超限直接失败而非静默截断。
 * manifest（含聚合行与有界化元数据）受宿主单值上限约束；manifest + 全部块的总量受
 * SNAPSHOT_DOC_BUDGET_BYTES 约束，超限直接失败（上游 buildBoundedSnapshot 已保证不会触发）。 */
function splitSnapshotDocument(candidate: StoredSnapshot, generation: number): { inline: StoredSnapshot | null; manifest: Record<string, unknown> | null; chunks: string[] } {
  // 用空明细文档加上每条 JSON 的字节数判断内联上限。分块时直接复用编码后的行。
  const rows = candidate.recentRequests.map(event => JSON.stringify(event))
  const size = jsonBytes({ ...candidate, recentRequests: [] }) +
    rows.reduce((sum, row) => sum + Buffer.byteLength(row), 0) + Math.max(0, rows.length - 1)
  if (size <= STORAGE_VALUE_LIMIT_BYTES) {
    return { inline: candidate, manifest: null, chunks: [] }
  }
  const chunks: string[] = []
  let group: string[] = []
  let groupBytes = 2
  const flush = (): void => {
    if (group.length === 0) return
    chunks.push('[' + group.join(',') + ']')
    group = []
    groupBytes = 2
  }
  for (const eventJson of rows) {
    const eventBytes = Buffer.byteLength(eventJson, 'utf8')
    if (eventBytes + 1 > CHUNK_BUDGET_BYTES) throw new Error('snapshot event exceeds storage chunk budget')
    if (group.length > 0 && groupBytes + eventBytes + 1 > CHUNK_BUDGET_BYTES) flush()
    group.push(eventJson)
    groupBytes += eventBytes + 1
  }
  flush()
  if (chunks.length > CHUNK_COUNT_LIMIT) throw new Error('snapshot exceeds storage chunk count limit')
  const manifest: Record<string, unknown> = {
    version: candidate.version,
    savedAtMs: candidate.savedAtMs,
    summary: candidate.summary,
    sourceStatuses: candidate.sourceStatuses,
    models: candidate.models,
    sources: candidate.sources,
    projects: candidate.projects,
    days: candidate.days,
    aggregateBounds: candidate.aggregateBounds,
    recentRequestsTruncated: candidate.recentRequestsTruncated,
    totalEventCount: candidate.totalEventCount,
    chunked: true,
    generation,
    chunkCount: chunks.length
  }
  const manifestBytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8')
  if (manifestBytes > STORAGE_VALUE_LIMIT_BYTES) {
    throw new Error('snapshot manifest exceeds storage value limit')
  }
  const docBytes = manifestBytes + chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk, 'utf8'), 0)
  if (docBytes > SNAPSHOT_DOC_BUDGET_BYTES) {
    throw new Error('snapshot document exceeds total budget')
  }
  return { inline: null, manifest, chunks }
}

/** 块键带 generation：新旧快照的块互不覆盖，提交前旧快照（含其块）始终完整可恢复。 */
function chunkKey(generation: number, index: number): string {
  return `${SNAPSHOT_CHUNK_PREFIX}${generation}.${index}`
}

/** 尽力删除指定 generation 的前 count 个事件块；清理失败只影响残留，不影响正确性。 */
async function deleteChunkRange(storage: OrcaWorkerApi['storage'], generation: number, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await storage.delete(chunkKey(generation, i)).catch(() => undefined)
  }
}

/** 读取并校验一份快照文档（内联或 chunked manifest）；任何结构损坏返回 null。
 * 块内容逐元素做 UsageEvent schema 校验；读回后由调用方做聚合行恒等式核对。 */
async function readSnapshotDocument(storage: OrcaWorkerApi['storage'], raw: unknown, expectedChunks?: string[]): Promise<StoredSnapshot | null> {
  const inline = parseStoredSnapshot(raw)
  if (inline) return inline
  if (!raw || typeof raw !== 'object') return null
  const doc = raw as Record<string, unknown>
  if (doc.version !== SNAPSHOT_VERSION || doc.chunked !== true) return null
  if (!isFiniteNonNegative(doc.savedAtMs) || !isFiniteNonNegative(doc.generation)) return null
  if (!Number.isInteger(doc.chunkCount) || (doc.chunkCount as number) < 1 || (doc.chunkCount as number) > CHUNK_COUNT_LIMIT) return null
  if (!Array.isArray(doc.sourceStatuses) || !doc.sourceStatuses.every(isSourceStatus)) return null
  if (!doc.summary || typeof doc.summary !== 'object' || !validateSummary(doc.summary as DashboardSummary)) return null
  if (!Array.isArray(doc.models) || !doc.models.every(isModelRow)) return null
  if (!Array.isArray(doc.sources) || !doc.sources.every(isSourceRow)) return null
  if (!Array.isArray(doc.projects) || !doc.projects.every(isProjectRow)) return null
  if (!Array.isArray(doc.days) || !doc.days.every(isDayRow)) return null
  if (!isAggregateBounds(doc.aggregateBounds)) return null
  if (typeof doc.recentRequestsTruncated !== 'boolean' || !isFiniteNonNegative(doc.totalEventCount)) return null
  const recentRequests: UsageEvent[] = []
  let chunkBytes = 0
  // 临时清单写完才校验每个独立块，同时核对原始字节和字段。恢复旧文档时仍按顺序读取并限制总量。
  const staged = expectedChunks && await Promise.all(expectedChunks.map((_, i) => storage.get(chunkKey(doc.generation as number, i))))
  for (let i = 0; i < (doc.chunkCount as number); i += 1) {
    const chunkRaw = staged ? staged[i] : await storage.get(chunkKey(doc.generation as number, i))
    if (typeof chunkRaw !== 'string') return null
    if (expectedChunks && chunkRaw !== expectedChunks[i]) return null
    chunkBytes += Buffer.byteLength(chunkRaw, 'utf8')
    if (chunkBytes > SNAPSHOT_DOC_BUDGET_BYTES) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(chunkRaw)
    } catch {
      return null
    }
    if (!Array.isArray(parsed) || !parsed.every(isUsageEvent)) return null
    recentRequests.push(...(parsed as UsageEvent[]))
  }
  // 读回文档同样受总预算约束：损坏/超大的存量文档不得成为正式恢复态。
  if (Buffer.byteLength(JSON.stringify(raw), 'utf8') + chunkBytes > SNAPSHOT_DOC_BUDGET_BYTES) return null
  return {
    version: SNAPSHOT_VERSION,
    savedAtMs: doc.savedAtMs as number,
    summary: doc.summary as DashboardSummary,
    sourceStatuses: doc.sourceStatuses as SourceStatus[],
    models: doc.models as DashboardModelRow[],
    sources: doc.sources as DashboardSourceRow[],
    projects: doc.projects as DashboardProjectRow[],
    days: doc.days as DashboardDayRow[],
    aggregateBounds: doc.aggregateBounds,
    recentRequests,
    recentRequestsTruncated: doc.recentRequestsTruncated,
    totalEventCount: doc.totalEventCount as number
  }
}

/** 写入进度跟踪器：失败路径按已写块数精确清理，绝不盲删未知计数。 */
interface ChunkWriteTracker {
  generation: number | null
  chunkCount: number
}

/** 先顺序写入事件块，临时清单写好后由调用方统一读回校验，最后写正式键提交。
 * generation 由调用方保证严格递增，避免同一毫秒内两次刷新覆盖旧快照的块。 */
async function writeSnapshotDocument(
  storage: OrcaWorkerApi['storage'],
  candidate: StoredSnapshot,
  generation: number,
  tracker: ChunkWriteTracker
): Promise<{ manifest: Record<string, unknown> | StoredSnapshot; generation: number | null; chunks: string[] }> {
  const parts = splitSnapshotDocument(candidate, generation)
  if (parts.inline) return { manifest: parts.inline, generation: null, chunks: [] }
  tracker.generation = generation
  for (let i = 0; i < parts.chunks.length; i += 1) {
    const key = chunkKey(generation, i)
    await storage.set(key, parts.chunks[i])
    tracker.chunkCount = i + 1
  }
  return { manifest: parts.manifest!, generation, chunks: parts.chunks }
}

function missingStatuses(): SourceStatus[] {
  return ALL_SOURCES.map((source) => ({
    source,
    state: 'missing',
    filesRead: 0,
    eventCount: 0,
    duplicateCount: 0,
    lastSuccessfulReadMs: null,
    errorMessage: null
  }))
}

function fmtTokens(total: number): string {
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M`
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k`
  return String(total)
}

/** 按 UTF-8 字节预算保留最新明细（输入须已按时间倒序）；返回截断后的列表与是否截断。 */
function capEventsByBudget(sortedDesc: UsageEvent[], budgetBytes: number, rowBudget = Infinity): { events: UsageEvent[]; truncated: boolean } {
  const kept: UsageEvent[] = []
  let bytes = 2
  for (const event of sortedDesc) {
    const eventBytes = Buffer.byteLength(JSON.stringify(event), 'utf8') + 1
    // 无法单独装入一个存储块的明细只留在内存。重启时走已有的降级恢复路径。
    if (eventBytes + 2 > rowBudget) continue
    if (bytes + eventBytes > budgetBytes) return { events: kept, truncated: true }
    kept.push(event)
    bytes += eventBytes
  }
  return { events: kept, truncated: kept.length < sortedDesc.length }
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

interface BoundedRow {
  totalTokens: number
  requestCount: number
}

/** 截断一个维度：保留按用量排序的头部 kept 行，显式记录省略行的 Token/请求合计。 */
function boundDimension<T extends BoundedRow>(rows: T[], kept: number): { rows: T[]; bound: DimensionBound } {
  const keptRows = rows.slice(0, kept)
  let omittedTokens = 0
  let omittedRequestCount = 0
  for (let i = kept; i < rows.length; i += 1) {
    omittedTokens += rows[i].totalTokens
    omittedRequestCount += rows[i].requestCount
  }
  return { rows: keptRows, bound: { kept: keptRows.length, total: rows.length, omittedTokens, omittedRequestCount } }
}

/** manifest 中除聚合行数组与有界化元数据外的固定字段字节数
 * （含 chunked/generation 等包装字段与 JSON 分隔符余量；generation 取最大位数做保守估计）。 */
function manifestFixedBytes(candidate: StoredSnapshot): number {
  const fixed = {
    version: candidate.version,
    savedAtMs: candidate.savedAtMs,
    summary: candidate.summary,
    sourceStatuses: candidate.sourceStatuses,
    sources: candidate.sources,
    recentRequestsTruncated: candidate.recentRequestsTruncated,
    totalEventCount: candidate.totalEventCount,
    chunked: true,
    generation: Number.MAX_SAFE_INTEGER,
    chunkCount: CHUNK_COUNT_LIMIT
  }
  return jsonBytes(fixed) + 64
}

/**
 * 由全量扫描结果构建有界快照（确定性有界化，绝不静默丢量）：
 * 1. 聚合行先全量保留；若 manifest 超预算，先丢弃次级分解（per-model daily、per-day models），
 *    再按用量排序保留各维度头部行并记录省略量（summary 恒等式由「保留行 + 省略量」维持）。
 * 2. 近期明细在 7 天窗口内按字节预算保留最新事件；预算取 RECENT_BUDGET_BYTES 与
 *    「文档总预算 - manifest 实际字节」的较小值，保证 manifest + 全部块 <= SNAPSHOT_DOC_BUDGET_BYTES。
 * 3. 任何截断/丢弃都写入 aggregateBounds / recentRequestsTruncated 显式元数据。
 */
function buildBoundedSnapshot(events: UsageEvent[], statuses: SourceStatus[], savedAtMs: number, full: UsageDashboard): StoredSnapshot {
  const base: StoredSnapshot = {
    version: SNAPSHOT_VERSION,
    savedAtMs,
    summary: full.summary,
    sourceStatuses: statuses,
    models: full.models,
    sources: full.sources,
    projects: full.projects,
    days: full.days,
    aggregateBounds: fullAggregateBounds(full.models, full.projects, full.days),
    recentRequests: [],
    recentRequestsTruncated: false,
    totalEventCount: events.length
  }
  const fixedBytes = manifestFixedBytes(base)
  const manifestBytesOf = (m: DashboardModelRow[], p: DashboardProjectRow[], d: DashboardDayRow[], bounds: SnapshotAggregateBounds): number =>
    fixedBytes + jsonBytes(m) + jsonBytes(p) + jsonBytes(d) + jsonBytes(bounds) + 32
  let models = full.models
  let projects = full.projects
  let days = full.days
  let bounds = base.aggregateBounds
  if (manifestBytesOf(models, projects, days, bounds) > MANIFEST_BUDGET_BYTES) {
    // 次级分解是体积大头且面板趋势只用顶层 days：先整体丢弃并显式标记。
    models = models.map((row) => ({ ...row, daily: [] }))
    days = days.map((row) => ({ ...row, models: [] }))
    bounds = { ...bounds, modelDailyDropped: true, dayModelsDropped: true }
    // 仍超限则按字节占比最大的维度减半保留头部行（确定性），直到 manifest 可容纳。
    let modelKept = models.length
    let projectKept = projects.length
    let dayKept = days.length
    for (let guard = 0; guard < 128; guard += 1) {
      const boundedModels = boundDimension(models, modelKept)
      const boundedProjects = boundDimension(projects, projectKept)
      const boundedDays = boundDimension(days, dayKept)
      const nextBounds: SnapshotAggregateBounds = { ...bounds, models: boundedModels.bound, projects: boundedProjects.bound, days: boundedDays.bound }
      const sizes = {
        models: jsonBytes(boundedModels.rows),
        projects: jsonBytes(boundedProjects.rows),
        days: jsonBytes(boundedDays.rows)
      }
      if (manifestBytesOf(boundedModels.rows, boundedProjects.rows, boundedDays.rows, nextBounds) <= MANIFEST_BUDGET_BYTES) {
        models = boundedModels.rows
        projects = boundedProjects.rows
        days = boundedDays.rows
        bounds = nextBounds
        break
      }
      const largest = sizes.projects >= sizes.models && sizes.projects >= sizes.days ? 'projects' : sizes.models >= sizes.days ? 'models' : 'days'
      if (largest === 'projects' && projectKept > 0) projectKept = Math.floor(projectKept / 2)
      else if (largest === 'models' && modelKept > 0) modelKept = Math.floor(modelKept / 2)
      else if (dayKept > 0) dayKept = Math.floor(dayKept / 2)
      else {
        // 极端兜底：清空全部聚合行，省略量补齐 summary（恒等式仍成立，显式标记截断）。
        models = boundedModels.rows
        projects = boundedProjects.rows
        days = boundedDays.rows
        bounds = nextBounds
        break
      }
    }
  }
  base.models = models
  base.projects = projects
  base.days = days
  base.aggregateBounds = bounds
  const manifestBytes = manifestBytesOf(models, projects, days, bounds)
  const recentBudget = Math.max(0, Math.min(RECENT_BUDGET_BYTES, SNAPSHOT_DOC_BUDGET_BYTES - manifestBytes))
  const cutoff = savedAtMs - RECENT_WINDOW_MS
  const recentDesc = events
    .filter((event) => event.timestampMs >= cutoff)
    .sort((a, b) => b.timestampMs - a.timestampMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const capped = capEventsByBudget(recentDesc, recentBudget, CHUNK_BUDGET_BYTES)
  base.recentRequests = capped.events
  base.recentRequestsTruncated = capped.events.length < events.length
  return base
}

/** 已校验的事件都是标量字段。与上次提交的全量事件按顺序直接比较，避免整批序列化及哈希碰撞。 */
function sameEvents(previous: UsageEvent[], current: UsageEvent[]): boolean {
  if (previous.length !== current.length) return false
  for (let i = 0; i < current.length; i++) {
    const a = previous[i]
    const b = current[i]
    if (a.id !== b.id || a.source !== b.source || a.timestampMs !== b.timestampMs || a.dedupeKey !== b.dedupeKey ||
        a.model !== b.model || a.rawModel !== b.rawModel || a.sessionId !== b.sessionId || a.sessionTitle !== b.sessionTitle ||
        a.projectPath !== b.projectPath || a.projectName !== b.projectName || a.gitBranch !== b.gitBranch ||
        a.inputTokens !== b.inputTokens || a.cachedInputTokens !== b.cachedInputTokens || a.cacheWriteTokens !== b.cacheWriteTokens ||
        a.outputTokens !== b.outputTokens || a.reasoningTokens !== b.reasoningTokens || a.requestCount !== b.requestCount ||
        a.costUsd !== b.costUsd || a.costKind !== b.costKind || a.status !== b.status ||
        a.dataKind !== b.dataKind || a.confidence !== b.confidence) return false
  }
  return true
}

/** 读取时间每轮更新，其余状态变化都要持久化，包括错误文本从 null 变为空字符串。 */
function sameStatuses(previous: SourceStatus[], current: SourceStatus[]): boolean {
  return previous.length === current.length && previous.every((a, i) => {
    const b = current[i]
    return a.source === b.source && a.state === b.state && a.filesRead === b.filesRead &&
      a.eventCount === b.eventCount && a.duplicateCount === b.duplicateCount && a.errorMessage === b.errorMessage
  })
}

/** 请求 detailModel 归一化：非空字符串且长度受限才接受。 */
function normalizeDetailModel(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 200 ? value : undefined
}

/** 响应构建：liveEvents 非 null 时用内存全量事件重算视图（明细按响应预算截断）；
 * 否则由有界快照合成恢复期视图（degraded=true）：默认「全部」筛选直接用快照内全量口径 summary
 * 与有界聚合行（截断时显式标注），其他筛选用近期明细重算；明细只覆盖快照保留的近期事件，
 * 显式标注截断，绝不伪装完整数据。 */
function buildResponse(
  state: SnapshotState | null,
  filter: UsageFilter,
  detailModel: string | undefined,
  nowMs: number,
  runtime: { refreshing: boolean; refreshError: string | null },
  summaryOnly = false
): DashboardResponse {
  const base = { refreshing: runtime.refreshing, refreshError: runtime.refreshError, ...(summaryOnly ? { summaryOnly } : {}) }
  const requestsLimit = summaryOnly ? 0 : RESPONSE_REQUEST_LIMIT
  if (!state) {
    const empty = buildDashboard([], filter, nowMs)
    return {
      ...base,
      dashboard: { ...empty, sourceStatuses: missingStatuses() },
      lastSuccessfulRefreshMs: null,
      degraded: false,
      ...(detailModel !== undefined ? { modelDetail: null } : {})
    }
  }
  const { snapshot, liveEvents } = state
  const capDetail = (detail: ModelDetail | null, forceTruncated: boolean): ModelDetail | null => {
    if (!detail) return null
    const capped = capEventsByBudget(detail.requests, RESPONSE_DETAIL_BUDGET_BYTES)
    return { ...detail, requests: capped.events, requestsTruncated: !summaryOnly && (forceTruncated || detail.requestsTruncated || capped.truncated) }
  }
  // 详情模型可能在刷新后消失，面板会用同一份响应直接回到列表。单日汇总需保留分时数据。
  if (liveEvents) {
    const matches = filterUniqueEvents(liveEvents, filter, nowMs)
    const dashboard = aggregateMatched(matches, filter, nowMs, mergeStatuses(snapshot.sourceStatuses), { requestsLimit, hourly: summaryOnly })
    const capped = capEventsByBudget(dashboard.requests, RESPONSE_DETAIL_BUDGET_BYTES)
    const detail = detailModel !== undefined ? capDetail(matchedModelDetail(matches, detailModel, requestsLimit), false) : undefined
    const response: DashboardResponse = {
      ...base,
      dashboard: {
        ...dashboard,
        requests: capped.events,
        requestsTruncated: !summaryOnly && (dashboard.requestsTruncated || capped.truncated)
      },
      lastSuccessfulRefreshMs: snapshot.savedAtMs,
      degraded: false,
      ...(detailModel !== undefined ? { modelDetail: detail } : {})
    }
    return fitResponseToBudget(response)
  }
  // 恢复期（重启后首次刷新前）：默认「全部」用快照全量口径 summary 与有界聚合行；其他筛选用近期明细重算。
  // 快照未截断（近期明细即全量且聚合行未截断）时视图与全量一致，不标 degraded/截断，避免虚假降级提示。
  const isDefaultAll = filter.range === 'all' && filter.sources.length === 0 && filter.modelQuery === '' && filter.selectedDate === null
  const recent = buildDashboard(snapshot.recentRequests, filter, nowMs, {
    requestsLimit, hourly: summaryOnly && !snapshot.recentRequestsTruncated
  })
  const recentCapped = capEventsByBudget(recent.requests, RESPONSE_DETAIL_BUDGET_BYTES)
  const snapshotAggregatesTruncated = aggregateBoundsTruncated(snapshot.aggregateBounds)
  const aggregates = isDefaultAll
    ? { summary: snapshot.summary, models: snapshot.models, sources: snapshot.sources, projects: snapshot.projects, days: snapshot.days, requestsTotal: snapshot.totalEventCount }
    : { summary: recent.summary, models: recent.models, sources: recent.sources, projects: recent.projects, days: recent.days, requestsTotal: recent.requestsTotal }
  const truncated = snapshot.recentRequestsTruncated || recentCapped.truncated
  const response: DashboardResponse = {
    ...base,
    dashboard: {
      generatedAt: nowMs,
      filter: { range: filter.range, sources: filter.sources.length > 0 ? [...filter.sources] : [...ALL_SOURCES], modelQuery: filter.modelQuery, selectedDate: filter.selectedDate },
      ...aggregates,
      ...(recent.hourlyTokens ? { hourlyTokens: recent.hourlyTokens } : {}),
      ...(isDefaultAll && snapshotAggregatesTruncated
        ? {
            aggregatesTruncated: true,
            aggregateRowCounts: {
              models: snapshot.aggregateBounds.models.total,
              sources: snapshot.sources.length,
              projects: snapshot.aggregateBounds.projects.total,
              days: snapshot.aggregateBounds.days.total
            }
          }
        : {}),
      requests: recentCapped.events,
      requestsTruncated: !summaryOnly && truncated,
      sourceStatuses: mergeStatuses(snapshot.sourceStatuses)
    },
    lastSuccessfulRefreshMs: snapshot.savedAtMs,
    degraded: snapshot.recentRequestsTruncated || snapshotAggregatesTruncated,
    ...(detailModel !== undefined ? {
      modelDetail: capDetail(buildModelDetail(snapshot.recentRequests, filter, detailModel, nowMs, { requestsLimit }), snapshot.recentRequestsTruncated)
    } : {})
  }
  return fitResponseToBudget(response)
}

/** 响应内聚合行截断元数据：截断前各维度总行数（sources 恒 ≤6 不截断）。 */
function responseRowCounts(dashboard: UsageDashboard): { models: number; sources: number; projects: number; days: number } {
  return (
    dashboard.aggregateRowCounts ?? {
      models: dashboard.models.length,
      sources: dashboard.sources.length,
      projects: dashboard.projects.length,
      days: dashboard.days.length
    }
  )
}

/**
 * 整体响应终裁（确定性收敛，保证序列化结果 <= RESPONSE_BUDGET_BYTES）：
 * 阶段 1：半缩减请求明细（dashboard.requests 与 modelDetail.requests），同步 requestsTruncated；
 * 阶段 2：明细清空后仍超限时，按半缩减聚合行——dashboard 的 projects/models/days 与
 *   modelDetail.projects 各保留按用量排序的头部行，summary 与 requestsTotal 保持全量口径，
 *   显式写入 aggregatesTruncated/aggregateRowCounts（详情为 projectsTotal）；
 * 阶段 3：极端兜底（超长字符串字段等）逐字段截断长文本，仍超限则清空非 summary 列表。
 * 任何缩减都带显式截断元数据，绝不静默丢数据。
 */
function fitResponseToBudget(response: DashboardResponse): DashboardResponse {
  const fits = (value: DashboardResponse): boolean => Buffer.byteLength(JSON.stringify(value), 'utf8') <= RESPONSE_BUDGET_BYTES
  let current = response
  if (fits(current)) return current

  // 阶段 1：半缩减明细列表。
  for (let round = 0; round < 24 && !fits(current); round += 1) {
    const dashboard = current.dashboard
    const detail = current.modelDetail ?? null
    const nextRequests = dashboard.requests.slice(0, Math.floor(dashboard.requests.length / 2))
    const nextDetail = detail ? { ...detail, requests: detail.requests.slice(0, Math.floor(detail.requests.length / 2)), requestsTruncated: true } : detail
    if (nextRequests.length === dashboard.requests.length && (!detail || nextDetail!.requests.length === detail.requests.length)) break
    current = {
      ...current,
      dashboard: { ...dashboard, requests: nextRequests, requestsTruncated: true },
      ...(detail ? { modelDetail: nextDetail } : {})
    }
  }
  if (fits(current)) return current

  // 阶段 2：聚合行确定性缩减。先丢弃次级分解（per-model daily / per-day models，面板趋势只用顶层 days），
  // 再每轮只半缩减字节占比最大的维度（projects/models/days 与 detail.projects），保留用量头部行；
  // 小维度（如仅 1 行的 models/days）不会被大维度连带清空。
  {
    const dashboard = current.dashboard
    const counts = responseRowCounts(dashboard)
    const strippedModels = dashboard.models.map((row) => (row.daily.length > 0 ? { ...row, daily: [] } : row))
    const strippedDays = dashboard.days.map((row) => (row.models.length > 0 ? { ...row, models: [] } : row))
    const stripped = strippedModels.some((row, i) => row !== dashboard.models[i]) || strippedDays.some((row, i) => row !== dashboard.days[i])
    if (stripped) {
      current = {
        ...current,
        dashboard: { ...dashboard, models: strippedModels, days: strippedDays, aggregatesTruncated: true, aggregateRowCounts: counts }
      }
    }
  }
  if (fits(current)) return current
  for (let round = 0; round < 64 && !fits(current); round += 1) {
    const dashboard = current.dashboard
    const detail = current.modelDetail ?? null
    const counts = responseRowCounts(dashboard)
    const shrinkable: Array<{ key: 'projects' | 'models' | 'days' | 'detailProjects'; bytes: number; length: number }> = [
      { key: 'projects', bytes: jsonBytes(dashboard.projects), length: dashboard.projects.length },
      { key: 'detailProjects', bytes: detail ? jsonBytes(detail.projects) : 0, length: detail ? detail.projects.length : 0 },
      { key: 'models', bytes: jsonBytes(dashboard.models), length: dashboard.models.length },
      { key: 'days', bytes: jsonBytes(dashboard.days), length: dashboard.days.length }
    ]
    const candidates = shrinkable.filter((candidate) => candidate.length > 0)
    if (candidates.length === 0) break
    let largest = candidates[0]
    for (const candidate of candidates) {
      if (candidate.bytes > largest.bytes) largest = candidate
    }
    if (largest.key === 'detailProjects' && detail) {
      const nextDetail: ModelDetail = {
        ...detail,
        projects: detail.projects.slice(0, Math.floor(detail.projects.length / 2)),
        aggregatesTruncated: true,
        projectsTotal: detail.projectsTotal ?? detail.projects.length
      }
      current = { ...current, modelDetail: nextDetail }
    } else if (largest.key === 'projects') {
      current = {
        ...current,
        dashboard: { ...dashboard, projects: dashboard.projects.slice(0, Math.floor(dashboard.projects.length / 2)), aggregatesTruncated: true, aggregateRowCounts: counts }
      }
    } else if (largest.key === 'models') {
      current = {
        ...current,
        dashboard: { ...dashboard, models: dashboard.models.slice(0, Math.floor(dashboard.models.length / 2)), aggregatesTruncated: true, aggregateRowCounts: counts }
      }
    } else {
      current = {
        ...current,
        dashboard: { ...dashboard, days: dashboard.days.slice(0, Math.floor(dashboard.days.length / 2)), aggregatesTruncated: true, aggregateRowCounts: counts }
      }
    }
  }
  if (fits(current)) return current

  // 阶段 3：极端兜底——清空全部列表（保留 summary/状态/截断元数据），再逐字段截断超长文本。
  const counts = responseRowCounts(current.dashboard)
  const detail = current.modelDetail ?? null
  current = {
    ...current,
    dashboard: {
      ...current.dashboard,
      models: [],
      projects: [],
      days: [],
      requests: [],
      requestsTruncated: current.dashboard.requestsTotal > 0,
      aggregatesTruncated: counts.models > 0 || counts.projects > 0 || counts.days > 0,
      aggregateRowCounts: counts
    },
    ...(detail ? { modelDetail: { ...detail, sources: detail.sources, projects: [], requests: [], requestsTruncated: detail.requestsTotal > 0, aggregatesTruncated: true, projectsTotal: detail.projectsTotal ?? detail.projects.length } } : {})
  }
  if (fits(current)) return current
  // summary/状态自身超预算（如超长 errorMessage/搜索词）：截断长文本字段后返回。
  const clip = (value: string | null, max: number): string | null => (value !== null && value.length > max ? `${value.slice(0, max)}…` : value)
  current = {
    ...current,
    refreshError: clip(current.refreshError, 200),
    dashboard: {
      ...current.dashboard,
      filter: { ...current.dashboard.filter, modelQuery: clip(current.dashboard.filter.modelQuery, 200) ?? '' },
      sourceStatuses: current.dashboard.sourceStatuses.map((status) => ({ ...status, errorMessage: clip(status.errorMessage, 200) }))
    }
  }
  return current
}

/** 来源状态用扫描真实值覆盖聚合层推导占位。 */
function mergeStatuses(scannedStatuses: SourceStatus[]): SourceStatus[] {
  const scanned = new Map(scannedStatuses.map((status) => [status.source, status]))
  return ALL_SOURCES.map((source) => scanned.get(source) ?? missingStatuses().find((status) => status.source === source)!)
}

/**
 * 创建 Worker 核心（不注册 Orca 请求/命令，便于测试注入 scanner 与假 Orca API）。
 * 状态机：refreshing 期间新请求等待当前扫描结果并置 pendingRefresh；扫描完成后若 pendingRefresh
 * 为真，短 debounce 后追加一次刷新（合并所有等待者，绝不逐请求重扫）。
 */
export function createDashboardWorker(orca: OrcaWorkerApi, deps: DashboardWorkerDeps = {}): DashboardWorkerCore {
  const scan = deps.scan ?? scanUsage
  let revision = ''
  let scanMs = 0
  const homeDir = deps.homeDir ?? os.homedir()
  const now = deps.now ?? Date.now
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const pendingDelayMs = deps.pendingRefreshDelayMs ?? DEFAULT_PENDING_REFRESH_DELAY_MS
  const fetchRelease = deps.fetchRelease ?? defaultReleaseFetcher
  const currentVersion = (deps.currentVersion ?? resolvePluginManifestVersion()).trim().replace(/^[vV]/, '')
  const updateCheckIntervalMs = deps.updateCheckIntervalMs ?? DEFAULT_UPDATE_CHECK_INTERVAL_MS
  const updateCheckTimeoutMs = deps.updateCheckTimeoutMs ?? DEFAULT_UPDATE_CHECK_TIMEOUT_MS
  const cliRunner = deps.cliRunner ?? defaultCliRunner
  const cliCandidates = deps.cliCandidates ?? null

  // 1. 内存权威态：lastState 只在成功替换后更新；restorePromise 保证存储恢复只执行一次且并发安全。
  //    liveEvents 非 null = 本进程已完成全量扫描；null = 恢复期，视图由有界快照合成（degraded）。
  let lastState: SnapshotState | null = null
  let refreshing = false
  let pendingRefresh = false
  let refreshError: string | null = null
  let restorePromise: Promise<void> | null = null
  let disposed = false
  // 刷新替换 liveEvents，不改写旧对象。最多保留四份已排序的引用数组，不持久化分页游标。
  const pages = new Map<string, { scope: string; events: UsageEvent[]; expires: number }>()
  let sourceSettings = ''
  let committedSources: Partial<Record<AgentSource, boolean>> = {}

  /** 在读取与轮询时淘汰闲置快照，避免面板关闭后长期引用历史扫描。 */
  function expirePages(time: number): void {
    for (const [id, entry] of pages) if (entry.expires <= time) pages.delete(id)
  }

  let inFlight: Promise<StoredSnapshot> | null = null
  let pendingTimer: ReturnType<typeof setTimeout> | null = null
  let pendingPromise: Promise<StoredSnapshot> | null = null
  let pendingReject: ((error: unknown) => void) | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let lastBarSignature: string | null = null
  let currentLanguage: UiLanguage = detectSystemLanguage()
  let cachedHostLocale: UiLanguage | null = null
  let checkUpdatesEnabled = false
  let updateAvailable: UpdateAvailability | null = null
  let lastUpdateCheckMs: number | null = null
  let updateCheckInFlight: Promise<UpdateAvailability | null> | null = null
  let updateRunInFlight: Promise<PluginUpdateResult> | null = null
  let activeUpdateAbort: AbortController | null = null
  let updatePollTimer: ReturnType<typeof setInterval> | null = null
  const workerListeners: Disposable[] = []
  /** 当前正式快照的事件块 generation 与块数；内联快照为 null/0。用于残留块清理与旧块回收。 */
  let chunkedGeneration: number | null = null
  let chunkedChunkCount = 0

  function resolveLanguageFromSetting(rawSetting: unknown): UiLanguage {
    return normalizeUiLanguage(rawSetting) ?? cachedHostLocale ?? detectSystemLanguage()
  }

  async function refreshHostLocale(): Promise<void> {
    try {
      const hostLocale = await orca.storage.get(HOST_LOCALE_KEY)
      cachedHostLocale = normalizeUiLanguage(hostLocale)
    } catch {
      // ignore storage read errors
    }
  }

  async function refreshLanguage(updateBar = false, reloadHostLocale = false): Promise<UiLanguage> {
    if (reloadHostLocale) await refreshHostLocale()
    let rawSetting: unknown
    try {
      const values = (await orca.settings.get()) as Record<string, unknown>
      rawSetting = values[LANGUAGE_SETTING_KEY]
    } catch {
      rawSetting = undefined
    }
    const resolved = resolveLanguageFromSetting(rawSetting)
    const changed = resolved !== currentLanguage
    currentLanguage = resolved
    if (updateBar && changed && !disposed && lastState) {
      updateStatusBar()
    }
    return resolved
  }

  function stopUpdatePolling(): void {
    if (updatePollTimer !== null) {
      clearInterval(updatePollTimer)
      updatePollTimer = null
    }
  }

  function abortActiveUpdateCheck(): void {
    if (activeUpdateAbort) {
      activeUpdateAbort.abort()
      activeUpdateAbort = null
    }
  }

  function ensureUpdatePolling(): void {
    if (disposed || !checkUpdatesEnabled || updateCheckIntervalMs <= 0 || updatePollTimer !== null) return
    updatePollTimer = setInterval(() => {
      if (disposed || !checkUpdatesEnabled) return
      void checkForUpdates(false)
    }, updateCheckIntervalMs)
  }

  /**
   * 可选 GitHub Latest Release 检查（默认关闭）：
   * 1. 仅在 checkUpdates=true 时发送匿名 GET，不携带任何本机路径/用量数据。
   * 2. 受 6 小时节流与并发去重保护，5 秒超时静默失败，绝不阻塞主扫描或状态栏。
   * 3. 发现更稳的新版或关闭开关后同步更新状态栏并通知已打开侧栏。
   */
  async function checkForUpdates(force = false): Promise<UpdateAvailability | null> {
    if (disposed || !checkUpdatesEnabled) return null
    if (updateCheckInFlight) return updateCheckInFlight
    const startedAt = now()
    if (!force && lastUpdateCheckMs !== null && updateCheckIntervalMs > 0 && startedAt - lastUpdateCheckMs < updateCheckIntervalMs) {
      return updateAvailable
    }
    const run = (async (): Promise<UpdateAvailability | null> => {
      const controller = new AbortController()
      activeUpdateAbort = controller
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null
      let onAbort: (() => void) | null = null
      try {
        const abortPromise = new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new Error('update check aborted'))
          controller.signal.addEventListener('abort', onAbort, { once: true })
        })
        abortPromise.catch(() => undefined)
        timeoutHandle = setTimeout(() => controller.abort(), updateCheckTimeoutMs)
        const response = await Promise.race([
          fetchRelease(GITHUB_LATEST_RELEASE_URL, {
            headers: {
              Accept: 'application/vnd.github+json',
              'User-Agent': `multi-model-usage/${currentVersion}`
            },
            signal: controller.signal
          }),
          abortPromise
        ])
        if (disposed || !checkUpdatesEnabled) return null
        lastUpdateCheckMs = now()
        if (!response || !response.ok) {
          orca.log(`update check skipped: HTTP ${response?.status ?? 'unknown'}`)
          return updateAvailable
        }
        const payload = (await Promise.race([response.json(), abortPromise])) as Record<string, unknown> | null
        if (disposed || !checkUpdatesEnabled) return null
        if (!payload || typeof payload !== 'object') return updateAvailable
        if (payload.draft === true || payload.prerelease === true) return updateAvailable
        const rawTag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : ''
        const parsedLatest = parseSemver(rawTag)
        if (!parsedLatest) return updateAvailable

        const next: UpdateAvailability | null = isNewerStableVersion(currentVersion, parsedLatest.normalized)
          ? {
              currentVersion,
              latestVersion: parsedLatest.normalized,
              releaseUrl: sanitizeReleaseUrl(payload.html_url, parsedLatest.normalized),
              updateCommand: `orca plugin update ${resolveOpenPluginKeys()[0]}`,
              publishedAt: typeof payload.published_at === 'string' && payload.published_at.trim() ? payload.published_at.trim() : null,
              checkedAtMs: now()
            }
          : null

        const changed =
          (updateAvailable?.latestVersion ?? null) !== (next?.latestVersion ?? null) ||
          (updateAvailable?.releaseUrl ?? null) !== (next?.releaseUrl ?? null)
        updateAvailable = next
        if (changed && !disposed && lastState) {
          notifyViews(lastState.snapshot)
        }
        return updateAvailable
      } catch (error) {
        if (!disposed) {
          lastUpdateCheckMs = now()
          orca.log(`update check failed silently: ${stableErrorMessage(error)}`)
        }
        return updateAvailable
      } finally {
        if (timeoutHandle !== null) clearTimeout(timeoutHandle)
        if (onAbort) controller.signal.removeEventListener('abort', onAbort)
        if (activeUpdateAbort === controller) activeUpdateAbort = null
      }
    })()
    updateCheckInFlight = run
    try {
      return await run
    } finally {
      if (updateCheckInFlight === run) updateCheckInFlight = null
    }
  }

  function applyCheckUpdatesSetting(enabled: boolean, triggerBackgroundCheck = true): void {
    const previousEnabled = checkUpdatesEnabled
    checkUpdatesEnabled = enabled
    if (!enabled) {
      stopUpdatePolling()
      abortActiveUpdateCheck()
      lastUpdateCheckMs = null
      if (updateAvailable !== null) {
        updateAvailable = null
        if (!disposed && lastState) {
          notifyViews(lastState.snapshot)
        }
      }
      return
    }
    ensureUpdatePolling()
    const dueForRecheck =
      lastUpdateCheckMs === null ||
      (updateCheckIntervalMs > 0 && now() - lastUpdateCheckMs >= updateCheckIntervalMs)
    if (triggerBackgroundCheck && (!previousEnabled || dueForRecheck)) {
      void checkForUpdates(false)
    }
  }

  async function syncCheckUpdatesSetting(triggerBackgroundCheck = true): Promise<boolean> {
    let enabled = false
    try {
      const values = (await orca.settings.get()) as Record<string, unknown>
      enabled = values[CHECK_UPDATES_SETTING_KEY] === true
    } catch {
      enabled = false
    }
    applyCheckUpdatesSetting(enabled, triggerBackgroundCheck)
    return enabled
  }

  async function readSettings(): Promise<Partial<Record<AgentSource, boolean>>> {
    let values: Record<string, unknown> = {}
    try {
      values = (await orca.settings.get()) as Record<string, unknown>
    } catch {
      values = {}
    }
    currentLanguage = resolveLanguageFromSetting(values[LANGUAGE_SETTING_KEY])
    applyCheckUpdatesSetting(values[CHECK_UPDATES_SETTING_KEY] === true, true)
    const enabled: Partial<Record<AgentSource, boolean>> = {}
    for (const source of ALL_SOURCES) {
      const value = values[`sources.${source}.enabled`]
      enabled[source] = typeof value === 'boolean' ? value : true
    }
    return enabled
  }

  /** 存储恢复只做一次：坏数据/空存储静默回退空快照，不抛出无意义异常；并发调用共享同一恢复 Promise。
   * 兼容 legacy 内联文档与 chunked manifest；恢复后尽力清理不属于当前快照的残留事件块。
   * 恢复门禁：解析出的 v3 文档（内联与分块共用）必须通过 boundedSnapshotConsistent 聚合恒等式核对
   * 才能进入 lastState；字段 schema 合法但聚合行与 summary 矛盾的损坏/篡改快照一律拒绝，
   * 并清理该损坏文档及其事件块，等待首次刷新重建，绝不展示互相矛盾的恢复态。 */
  function ensureRestored(): Promise<void> {
    if (!restorePromise) {
      restorePromise = (async () => {
        try {
          const rawDoc = await orca.storage.get(SNAPSHOT_KEY)
          const parsed = await readSnapshotDocument(orca.storage, rawDoc)
          const restored = parsed && boundedSnapshotConsistent(parsed) ? parsed : null
          if (parsed && !restored) {
            orca.log('restore rejected: stored snapshot aggregates disagree with summary; awaiting first refresh rebuild')
            await purgeStoredDocument(rawDoc)
          }
          lastState = restored ? { snapshot: restored, liveEvents: null } : null
          const doc = rawDoc && typeof rawDoc === 'object' ? (rawDoc as Record<string, unknown>) : null
          chunkedGeneration =
            restored && doc && doc.chunked === true && isFiniteNonNegative(doc.generation) ? (doc.generation as number) : null
          chunkedChunkCount = chunkedGeneration !== null && doc && Number.isInteger(doc.chunkCount) ? (doc.chunkCount as number) : 0
        } catch {
          lastState = null
          chunkedGeneration = null
          chunkedChunkCount = 0
        }
        await sweepOrphanChunks()
        await refreshLanguage(false, true)
        await syncCheckUpdatesSetting(true)
      })()
    }
    return restorePromise
  }

  /** 清理被拒绝的损坏正式文档：删除正式键与其 chunked generation 的事件块（尽力而为，失败留给残留清扫）。 */
  async function purgeStoredDocument(rawDoc: unknown): Promise<void> {
    await orca.storage.delete(SNAPSHOT_KEY).catch(() => undefined)
    const doc = rawDoc && typeof rawDoc === 'object' ? (rawDoc as Record<string, unknown>) : null
    if (doc && doc.chunked === true && isFiniteNonNegative(doc.generation) && Number.isInteger(doc.chunkCount)) {
      await deleteChunkRange(orca.storage, doc.generation as number, doc.chunkCount as number)
    }
  }

  /** 尽力清理不属于当前快照 generation 的残留事件块（崩溃/失败路径可能遗留）；失败只影响残留不影响正确性。 */
  async function sweepOrphanChunks(): Promise<void> {
    try {
      const currentGeneration = currentChunkGeneration()
      const keys = await orca.storage.keys()
      for (const key of keys) {
        if (!key.startsWith(SNAPSHOT_CHUNK_PREFIX)) continue
        const generation = Number(key.slice(SNAPSHOT_CHUNK_PREFIX.length).split('.')[0])
        if (currentGeneration !== null && generation === currentGeneration) continue
        await orca.storage.delete(key).catch(() => undefined)
      }
    } catch {
      // keys() 不可用或清理失败：保留残留，等待下次恢复再清。
    }
  }

  /** 当前快照的块 generation；内联快照无块，返回 null（此时所有块键都视为残留）。 */
  function currentChunkGeneration(): number | null {
    if (!lastState) return null
    return chunkedGeneration
  }

  function snapshotResponse(filter: UsageFilter, detailModel?: string, summaryOnly = false): DashboardResponse {
    const response = buildResponse(lastState, filter, detailModel, now(), { refreshing, refreshError }, summaryOnly)
    return updateAvailable ? { ...response, updateAvailable } : response
  }

  /** 无论是提交新批次还是本地日期切换，均使已打开的相对日期视图重新取数。 */
  function notifyViews(snapshot: StoredSnapshot): void {
    try {
      orca.panels.post('dashboard.updated', { generatedAt: snapshot.savedAtMs, totalTokens: snapshot.summary.totalTokens })
    } catch (error) {
      orca.log(`dashboard.updated post failed: ${stableErrorMessage(error)}`)
    }
    updateStatusBar()
  }

  /** 状态栏 best-effort：today 口径的 Token 总数；同步/异步失败都只记日志，绝不影响刷新结果。 */
  function updateStatusBar(): void {
    try {
      if (!orca.host.has('statusBar.update')) return
      const todayDashboard = buildResponse(lastState, { ...defaultFilter(), range: 'today' }, undefined, now(), { refreshing, refreshError }, true).dashboard
      const { text, tooltip } = formatStatusBarCopy(currentLanguage, todayDashboard.summary.totalTokens, updateAvailable)
      const signature = `${text}\0${tooltip}`
      if (signature === lastBarSignature) return
      lastBarSignature = signature
      void orca.host
        .call('statusBar.update', {
          id: STATUS_BAR_ITEM_ID,
          text,
          icon: 'bar-chart-3',
          tone: 'neutral',
          tooltip,
          visible: true
        })
        .catch((error: unknown) => {
          lastBarSignature = null
          orca.log(`status bar update failed: ${stableErrorMessage(error)}`)
        })
    } catch (error) {
      lastBarSignature = null
      orca.log(`status bar update failed: ${stableErrorMessage(error)}`)
    }
  }

  /**
   * 单次扫描流水线（串行化保证同一时刻只有一个实例）：
   * 扫描 -> 去重 -> 字段校验 -> 比对上次提交 -> 聚合变化数据 -> 写临时快照 -> 读回核对 -> 原子替换。
   * 正式键写入 promise resolve = 不可回滚提交点：内存更新 + refreshError 清理紧随其后同步完成；
   * 其后的清理/settings/post/状态栏都是 best-effort 副作用，失败只记日志，绝不把已提交的刷新报告为失败。
   * 提交前任何失败保留 lastSnapshot、记录 refreshError 并向调用方抛出。
   * dispose 门禁只在提交前生效：扫描完成后或临时校验后若已 disposed，禁止写正式键、更新内存、post 与状态栏，
   * 抛稳定错误；正式键写入 resolve 之后才发生的 dispose 不改变本次刷新的成功结果，临时键与旧块清理照常执行。
   */
  async function runScan(): Promise<StoredSnapshot> {
    const started = now()
    refreshing = true
    const writeTracker: ChunkWriteTracker = { generation: null, chunkCount: 0 }
    let savedAtMs = 0
    try {
      expirePages(now())
      const enabledSources = await readSettings()
      const scanned = await scan(homeDir, { enabledSources })
      if (disposed) throw new Error('worker disposed')
      // 共享扫描已在补齐模型和费用前去重，注入的原始适配器仍需保持原有保护。
      const rows = deps.scan ? dedupeUsageEvents(scanned.events).events : scanned.events
      savedAtMs = now()
      if (!rows.every(isUsageEvent) || !scanned.statuses.every(isSourceStatus)) {
        throw new Error('snapshot validation failed: invalid event or source status fields')
      }
      // 注入的扫描器可能原地复用结果。隔离旧批次，确保后续扫描失败时仍保留上次提交的值。
      const events = deps.scan ? rows.map(e => ({ ...e })) : rows
      const statuses = scanned.statuses.map(s => ({ ...s }))
      const settingsKey = JSON.stringify(enabledSources)
      const unchanged = sourceSettings === settingsKey && lastState?.liveEvents != null &&
        sameStatuses(lastState.snapshot.sourceStatuses, statuses) && sameEvents(lastState.liveEvents, events)
      // 有界快照里的近期明细仅用于重启恢复，运行期筛选始终使用全量事件。
      // 跨日要重新计算日期范围并通知两端，恢复期的残缺快照绝不能走复用分支。
      if (unchanged && lastState && toLocalDateKey(lastState.snapshot.savedAtMs) === toLocalDateKey(savedAtMs)) {
        const snapshot = { ...lastState.snapshot, savedAtMs, sourceStatuses: statuses }
        lastState = { snapshot, liveEvents: events }
        scanMs = Math.max(0, savedAtMs - started)
        refreshError = null
        return snapshot
      }
      const filter = { ...defaultFilter(), range: 'all' as const }
      const full = aggregateMatched(filterUniqueEvents(events, filter, savedAtMs), filter, savedAtMs, statuses, { requestsLimit: 0 })
      if (!validateSummary(full.summary)) throw new Error('snapshot summary validation failed')
      const candidate = buildBoundedSnapshot(events, statuses, savedAtMs, full)
      if (!boundedSnapshotConsistent(candidate)) {
        throw new Error('snapshot validation failed: aggregates disagree with summary')
      }
      if (unchanged) {
        lastState = { snapshot: candidate, liveEvents: events }
        scanMs = Math.max(0, savedAtMs - started)
        refreshError = null
        notifyViews(candidate)
        return candidate
      }
      // 先写临时文档（小快照内联；大快照 = 带 generation 的事件块 + manifest）再校验替换：
      // 正式键在临时写入与校验全部成功前保持旧值，旧快照的事件块不被新 generation 覆盖。
      // generation 严格递增：同一毫秒内的两次刷新也不会复用旧块键。
      const previousGeneration = chunkedGeneration
      const previousChunkCount = chunkedChunkCount
      const generation = Math.max(savedAtMs, (chunkedGeneration ?? 0) + 1)
      const nextRevision = randomUUID()
      const written = await writeSnapshotDocument(orca.storage, candidate, generation, writeTracker)
      await orca.storage.set(SNAPSHOT_TMP_KEY, written.manifest as unknown as JsonValue)
      const staged = await orca.storage.get(SNAPSHOT_TMP_KEY)
      if (!isDeepStrictEqual(staged, written.manifest)) throw new Error('temporary snapshot validation failed: document mismatch')
      const tmpParsed = await readSnapshotDocument(orca.storage, staged, written.chunks)
      if (!tmpParsed || !validateSummary(tmpParsed.summary)) {
        throw new Error('temporary snapshot validation failed')
      }
      // 读回文档做聚合行恒等式核对：summary 与模型行/日趋势总和、明细截断标记必须一致，
      // 数值合法但与聚合行不一致的读回文档同样拒绝。
      if (!boundedSnapshotConsistent(tmpParsed)) {
        throw new Error('temporary snapshot validation failed: summary disagrees with stored aggregates')
      }
      if (disposed) throw new Error('worker disposed')
      // 提交点：正式键写入 promise resolve 即视为不可回滚提交——立即完成内存提交与 refreshError 清理，
      // 绝不在其后因 disposed 把本次刷新报告为失败（宿主可能在写入完成与恢复执行之间触发 dispose）。
      // dispose 门禁只存在于提交之前（扫描后、临时校验后）；提交之后的清理/settings/post/状态栏
      // 是 best-effort 副作用，失败或 disposed 只影响副作用，不影响已提交状态。
      await orca.storage.set(SNAPSHOT_KEY, written.manifest as unknown as JsonValue)
      // 和 liveEvents 在同一个提交点切换。失败的刷新不淘汰旧分页，提交前打开的分页也不能漏清。
      if (sourceSettings !== settingsKey) pages.clear()
      sourceSettings = settingsKey
      committedSources = enabledSources
      lastState = { snapshot: tmpParsed, liveEvents: events }
      revision = nextRevision
      scanMs = Math.max(0, savedAtMs - started)
      chunkedGeneration = written.generation
      chunkedChunkCount = written.chunks.length
      refreshError = null
      // ---- 以下为提交成功后的 best-effort 副作用 ----
      // 临时键清理不依赖 disposed：提交后 dispose 恰好落在本窗口时也必须清掉临时键，避免残留。
      await orca.storage.delete(SNAPSHOT_TMP_KEY).catch(() => undefined)
      if (previousGeneration !== null && previousGeneration !== written.generation) {
        await deleteChunkRange(orca.storage, previousGeneration, previousChunkCount)
      }
      if (!disposed) {
        await orca.storage
          .set(SETTINGS_KEY, { enabledSources, pollIntervalMs } as unknown as JsonValue)
          .catch(() => undefined)
        notifyViews(tmpParsed)
      }
      return tmpParsed
    } catch (error) {
      refreshError = stableErrorMessage(error)
      orca.log(`refresh failed: ${refreshError}`)
      // 提交前失败时无论是否已 dispose 都清理临时键和本次新写入的块；已提交的块
      // （generation === chunkedGeneration）绝不触碰，避免 dispose 留下孤立存储。
      await orca.storage.delete(SNAPSHOT_TMP_KEY).catch(() => undefined)
      if (writeTracker.generation !== null && writeTracker.generation !== chunkedGeneration) {
        await deleteChunkRange(orca.storage, writeTracker.generation, writeTracker.chunkCount)
      }
      throw error
    } finally {
      refreshing = false
    }
  }

  /**
   * 安排至多一次 pending refresh。已安排但未触发的 timer 通过 pendingPromise 暴露为“待处理刷新”：
   * 期间到达的新请求直接加入该 Promise（复用 pending 扫描结果），绝不立即再扫，timer 也不会重复排队。
   */
  function schedulePendingRefresh(): void {
    if (pendingTimer !== null || disposed) return
    let resolvePending!: (snapshot: StoredSnapshot) => void
    let rejectPending!: (error: unknown) => void
    pendingPromise = new Promise<StoredSnapshot>((resolve, reject) => {
      resolvePending = resolve
      rejectPending = reject
    })
    // 哨兵消费者：dispose 拒绝时可能尚无请求加入，避免 unhandledRejection；真实等待者仍各自收到拒绝。
    pendingPromise.catch(() => undefined)
    pendingReject = rejectPending
    pendingTimer = setTimeout(() => {
      pendingTimer = null
      pendingPromise = null
      pendingReject = null
      if (disposed) {
        rejectPending(new Error('worker disposed'))
        return
      }
      serializedScan().then(resolvePending, rejectPending)
    }, pendingDelayMs)
  }

  /**
   * 刷新入口：进行中则复用当前扫描并最多安排一次 pending refresh；pending timer 已安排则加入该
   * pending 刷新；否则启动新扫描。失败向调用方抛出。
   */
  async function serializedScan(joinOnly = false): Promise<StoredSnapshot> {
    await ensureRestored()
    if (disposed) throw new Error('worker disposed')
    if (inFlight) {
      if (joinOnly) return inFlight
      pendingRefresh = true
      try {
        return await inFlight
      } finally {
        if (pendingRefresh && !disposed) {
          pendingRefresh = false
          schedulePendingRefresh()
        }
      }
    }
    if (pendingTimer !== null && pendingPromise) {
      return pendingPromise
    }
    const run = runScan()
    inFlight = run
    try {
      return await run
    } finally {
      inFlight = null
      if (pendingRefresh && !disposed) {
        pendingRefresh = false
        schedulePendingRefresh()
      }
    }
  }

  /** 首页固定当前筛选及本地时间窗口，翻页不重新扫描、不跨面板或筛选条件复用。 */
  async function getRequestPage(input: RequestPageInput, panelId = ''): Promise<RequestPage> {
    await ensureRestored()
    if (disposed) throw new Error('worker disposed')
    const time = now()
    expirePages(time)
    const page = input?.page ?? 1
    const filter = normalizeFilter(input?.filter)
    const model = normalizeDetailModel(input?.detailModel)
    const project = input?.detailProject
    const scene = normalizeScope(input?.filter?.scope)
    if (project !== undefined && (typeof project !== 'string' || !project.trim() || project.length > 400)) throw new Error('工作区无效')
    if (input?.detailModel !== undefined && !model) throw new Error('模型名无效')
    if (!Number.isSafeInteger(page) || page < 1 || (page !== 1 && !input?.snapshotId)) throw new Error('页码无效')
    const scope = JSON.stringify([panelId, filter, model, scene, project])
    const snapshotId = input?.snapshotId ?? randomUUID()
    let entry = pages.get(snapshotId)
    if (input?.snapshotId !== undefined) {
      if (!entry || entry.scope !== scope) throw new Error('明细已过期，请重新加载首页')
    } else {
      if (!lastState?.liveEvents && lastState?.snapshot.recentRequestsTruncated) throw new Error('正在重建完整明细，请稍后重试')
      const events = lastState?.liveEvents ?? lastState?.snapshot.recentRequests ?? []
      entry = { scope, events: orderedRequests(scopeEvents(events, scene, homeDir), filter, time, model, project), expires: 0 }
    }
    const total = entry.events.length
    const offset = (page - 1) * REQUEST_PAGE_SIZE
    if (offset >= Math.max(1, total)) throw new Error('页码超出范围')
    pages.delete(snapshotId)
    if (pages.size >= 4) pages.delete(pages.keys().next().value!)
    entry.expires = time + 300_000
    pages.set(snapshotId, entry)

    // 固定页长确保能直达末页。异常长的文本只在响应副本中缩短且明确标记，绝不跳行。
    const requests = entry.events.slice(offset, offset + REQUEST_PAGE_SIZE).map(e => ({ ...resolveEventCost(e) }))
    const result: RequestPage = { snapshotId, page, total, requests }
    if (Buffer.byteLength(JSON.stringify(result)) > RESPONSE_BUDGET_BYTES) {
      for (const row of requests) {
        if (Buffer.byteLength(JSON.stringify(row)) < (RESPONSE_BUDGET_BYTES - 1024) / REQUEST_PAGE_SIZE) continue
        for (const [key, value] of Object.entries(row)) {
          if (typeof value === 'string' && value.length > 200) Object.assign(row, { [key]: value.slice(0, 200) + '…' })
        }
      }
      result.textClipped = true
    }
    return result
  }

  async function readExternalDashboardUrl(): Promise<string | null> {
    try {
      const values = (await orca.settings.get()) as Record<string, unknown>
      const fromSetting = sanitizeExternalUrl(values.externalDashboardUrl)
      if (fromSetting) return fromSetting
    } catch {
      // ignore settings read errors and fall back to local config
    }
    return loadLocalConfig(homeDir).externalDashboardUrl
  }

  /** 冷启动必须等全量扫描，不能把恢复快照中的近期子集当作全量。读者只加入在途扫描，不排队补扫。 */
  async function insights(request: InsightsRequest, summaryOnly = false) {
    await ensureRestored()
    if (disposed) throw new Error('worker disposed')
    if (!lastState?.liveEvents || request.action === 'refresh') {
      try {
        await serializedScan(true)
      } catch {
        if (!lastState?.liveEvents) throw new Error('用量扫描失败，尚无可用数据')
      }
    }
    if (disposed || !lastState?.liveEvents) throw new Error('用量扫描暂不可用')
    const result = buildInsights({
      events: lastState.liveEvents, statuses: lastState.snapshot.sourceStatuses,
      revision, lastRefreshMs: lastState.snapshot.savedAtMs, scanMs
    }, request, homeDir, now(), refreshError ? '本次扫描失败' : null, summaryOnly)
    const externalDashboardUrl = await readExternalDashboardUrl()
    return { ...result, enabledSources: { ...committedSources }, externalDashboardUrl, updateAvailable }
  }

  async function getDashboard(filterPartial?: Partial<UsageFilter>, detailModel?: string, summaryOnly = false): Promise<DashboardResponse> {
    await ensureRestored()
    return snapshotResponse(normalizeFilter(filterPartial), normalizeDetailModel(detailModel), summaryOnly)
  }

  async function requestRefresh(filterPartial?: Partial<UsageFilter>, detailModel?: string): Promise<DashboardResponse> {
    const filter = normalizeFilter(filterPartial)
    await serializedScan()
    return snapshotResponse(filter, normalizeDetailModel(detailModel))
  }

  async function refreshResponse(filterPartial?: Partial<UsageFilter>, detailModel?: string, summaryOnly = false): Promise<DashboardResponse> {
    const filter = normalizeFilter(filterPartial)
    try {
      await serializedScan()
    } catch (error) {
      // 扫描失败时 runScan 已记录 refreshError；dispose 等入口级失败在此收敛为稳定错误描述。
      refreshError = stableErrorMessage(error)
    }
    return snapshotResponse(filter, normalizeDetailModel(detailModel), summaryOnly)
  }

  function getSnapshot(): UsageDashboard {
    return buildResponse(lastState, { ...defaultFilter(), range: 'all' }, undefined, now(), { refreshing, refreshError }).dashboard
  }

  /**
   * dispose 语义：清理轮询与 pending timer；拒绝仍在等待 pending 刷新的请求；
   * 已开始的扫描在提交前的门禁处终止（禁止写正式键、更新内存、post 与状态栏），请求得到稳定错误。
   * 正式键写入 resolve 之后才发生的 dispose 不影响该次刷新的成功结果与临时键/旧块清理。
   * getDashboard 仍可读旧结果。handler/command 注册项由 activate 层保存并释放。
   */
  function dispose(): void {
    disposed = true
    pages.clear()
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer)
      pendingTimer = null
    }
    if (pendingReject) {
      const reject = pendingReject
      pendingReject = null
      pendingPromise = null
      reject(new Error('worker disposed'))
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    stopUpdatePolling()
    abortActiveUpdateCheck()
    updateAvailable = null
    for (const listener of workerListeners.splice(0)) {
      try {
        listener.dispose()
      } catch {
        // ignore listener dispose errors
      }
    }
  }

  if (typeof orca.settings?.onDidChange === 'function') {
    workerListeners.push(
      orca.settings.onDidChange((change) => {
        if (!change || change.key === LANGUAGE_SETTING_KEY) {
          void refreshLanguage(true)
        }
        if (!change || change.key === CHECK_UPDATES_SETTING_KEY) {
          void syncCheckUpdatesSetting(true)
        }
      })
    )
  }
  if (typeof orca.storage?.onDidChange === 'function') {
    workerListeners.push(
      orca.storage.onDidChange((change) => {
        if (change?.key === HOST_LOCALE_KEY) {
          void refreshLanguage(true, true)
        }
      })
    )
  }

  // 默认每 30 秒扫描一次。在途扫描未结束时跳过这一轮，不累计待执行扫描。
  if (pollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      if (disposed || refreshing) return
      void serializedScan().catch(() => undefined)
    }, pollIntervalMs)
  }

  /**
   * 面板点击「立即更新」入口：仅响应用户显式点击，调用官方 `orca plugin update <key> --json`。
   * - 权限未扩张时直接升级生效并清空更新提示；
   * - dev load 本地模式直接提示在仓库拉取重载；
   * - 权限扩张（exit 3 / approval_required）时返回官方 `--approve` 命令供用户确认，绝不绕过审批门禁。
   */
  async function runPluginUpdate(): Promise<PluginUpdateResult> {
    if (updateRunInFlight) return updateRunInFlight
    const run = (async (): Promise<PluginUpdateResult> => {
      const fallbackKey = resolveOpenPluginKeys()[0]
      const fallbackCmd = `orca plugin update ${fallbackKey}`
      const bins = cliCandidates ?? orcaCliCandidates()
      let resolvedBin: string | null = null
      let matchedPlugin: { pluginKey?: string; isDev?: boolean; status?: string; panels?: Array<{ id?: string }> } | null = null

      // 1. 探测可用 Orca CLI 并通过 `plugin list --json` 识别当前实例是否为 dev load 及准确 pluginKey。
      for (const bin of bins) {
        const listRes = await cliRunner(bin, ['plugin', 'list', '--json'], OPEN_COMMAND_TIMEOUT_MS)
        if (listRes.notFound) continue
        resolvedBin = bin
        if (listRes.exitCode === 0) {
          const parsedList = tryParseJsonObject(listRes.stdout)
          const resultObj = parsedList?.result && typeof parsedList.result === 'object' ? (parsedList.result as Record<string, unknown>) : null
          const plugins = Array.isArray(resultObj?.plugins)
            ? (resultObj.plugins as Array<{ pluginKey?: string; isDev?: boolean; status?: string; panels?: Array<{ id?: string }> }>)
            : []
          matchedPlugin =
            plugins.find((p) => p?.status === 'running' && Array.isArray(p.panels) && p.panels.some((panel) => panel?.id === PANEL_ID)) ??
            plugins.find((p) => Array.isArray(p.panels) && p.panels.some((panel) => panel?.id === PANEL_ID)) ??
            null
        }
        break
      }

      if (!resolvedBin) {
        return {
          status: 'cli-not-found',
          command: fallbackCmd,
          message: 'Orca CLI not found on this machine.'
        }
      }

      const targetKey =
        typeof matchedPlugin?.pluginKey === 'string' && OPEN_PLUGIN_KEY_PATTERN.test(matchedPlugin.pluginKey.trim())
          ? matchedPlugin.pluginKey.trim()
          : fallbackKey

      if (matchedPlugin?.isDev === true || targetKey.startsWith('local.')) {
        return {
          status: 'dev-mode',
          command: 'git pull && orca plugin dev reload .',
          message: 'Loaded as a local development plugin; update via git pull and dev reload.'
        }
      }

      const targetCmd = `orca plugin update ${targetKey}`

      // 2. 调用官方 `orca plugin update <key> --json`；不拼 shell，严格遵循 Orca 审批边界。
      const updateRes = await cliRunner(resolvedBin, ['plugin', 'update', targetKey, '--json'], UPDATE_CLI_TIMEOUT_MS)
      const combinedText = `${updateRes.stdout}\n${updateRes.stderr}`
      const parsed = tryParseJsonObject(updateRes.stdout) ?? tryParseJsonObject(updateRes.stderr)
      const errObj = parsed?.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : null
      const errCode = typeof errObj?.code === 'string' ? errObj.code : ''

      if (updateRes.exitCode === 0 || parsed?.ok === true) {
        const resultObj = parsed?.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : null
        const pluginObj = resultObj?.plugin && typeof resultObj.plugin === 'object' ? (resultObj.plugin as Record<string, unknown>) : null
        const updatedVersion =
          (typeof resultObj?.version === 'string' && resultObj.version.trim()) ||
          (typeof pluginObj?.version === 'string' && pluginObj.version.trim()) ||
          updateAvailable?.latestVersion ||
          undefined
        updateAvailable = null
        if (!disposed && lastState) {
          notifyViews(lastState.snapshot)
        }
        return {
          status: 'updated',
          updatedVersion,
          message: updatedVersion ? `Updated to v${updatedVersion}.` : 'Plugin updated.'
        }
      }

      if (updateRes.exitCode === 3 || errCode === 'approval_required' || errCode === 'approval_stale') {
        const approveCmd = extractApproveCommand(targetKey, parsed, combinedText)
        return {
          status: 'approval-required',
          command: approveCmd,
          message: typeof errObj?.message === 'string' ? errObj.message.slice(0, 180) : 'Permission approval required.'
        }
      }

      const rawErr =
        (typeof errObj?.message === 'string' && errObj.message.trim()) ||
        (updateRes.timedOut ? 'Update timed out.' : updateRes.stderr.trim() || updateRes.stdout.trim() || 'Update failed.')
      orca.log(`plugin update failed (${targetKey}): ${rawErr.slice(0, 180)}`)
      return {
        status: 'failed',
        command: targetCmd,
        message: rawErr.slice(0, 180)
      }
    })()

    updateRunInFlight = run
    try {
      return await run
    } finally {
      if (updateRunInFlight === run) updateRunInFlight = null
    }
  }

  return {
    requestRefresh,
    refreshResponse,
    getDashboard,
    getRequestPage,
    getSnapshot,
    getLanguage: () => currentLanguage,
    getUpdateAvailable: () => updateAvailable,
    checkForUpdates,
    runPluginUpdate,
    insights,
    dispose
  }
}

const OPEN_PLUGIN_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*\.multi-model-usage$/i
const DEFAULT_OPEN_PLUGIN_KEYS = ['eleanore2018.multi-model-usage', 'local.multi-model-usage', 'multi-model-usage'] as const

/** 打开面板命令的 CLI 候选：优先沿用宿主注入的 ORCA_CLI_COMMAND，再按平台顺序探测本机 Orca 安装路径。 */
export function orcaCliCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath
): string[] {
  const out: string[] = []
  const envBin = typeof env.ORCA_CLI_COMMAND === 'string' ? env.ORCA_CLI_COMMAND.trim() : ''
  if (envBin) out.push(envBin)
  if (platform === 'win32') {
    out.push(path.join(path.dirname(execPath), 'resources', 'bin', 'orca.exe'), 'orca')
  } else if (platform === 'darwin') {
    out.push('/Applications/Orca.app/Contents/Resources/bin/orca', '/opt/homebrew/bin/orca', 'orca')
  } else {
    out.push('/usr/local/bin/orca', 'orca-ide', 'orca')
  }
  return [...new Set(out)]
}

/** 推导当前运行实例的插件 Key：优先从插件安装目录（如 .../plugins/<publisher>.multi-model-usage/src/worker.ts）提取，兼容正式安装、社区 Fork 与本地开发加载。 */
export function resolveOpenPluginKeys(moduleUrl: string = import.meta.url): string[] {
  const out: string[] = []
  try {
    const filePath = moduleUrl.startsWith('file:') ? fileURLToPath(moduleUrl) : moduleUrl
    const segments = path.dirname(filePath).split(/[\\/]+/).filter(Boolean)
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (OPEN_PLUGIN_KEY_PATTERN.test(segments[i])) {
        out.push(segments[i])
        break
      }
    }
  } catch {
    // 非法 URL 时静默退回静态候选列表
  }
  out.push(...DEFAULT_OPEN_PLUGIN_KEYS)
  return [...new Set(out)]
}

function runOrcaCli(bin: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: OPEN_COMMAND_TIMEOUT_MS }, (error) => resolve(!error))
  })
}

function discoverPanelPluginKey(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, ['plugin', 'list', '--json'], { timeout: OPEN_COMMAND_TIMEOUT_MS }, (error, stdout) => {
      if (error || !stdout) return resolve(null)
      try {
        const parsed = JSON.parse(stdout) as { result?: { plugins?: Array<{ pluginKey?: string; status?: string; panels?: Array<{ id?: string }> }> } }
        const plugins = parsed?.result?.plugins
        if (!Array.isArray(plugins)) return resolve(null)
        const match =
          plugins.find((p) => p?.status === 'running' && Array.isArray(p.panels) && p.panels.some((panel) => panel?.id === PANEL_ID)) ??
          plugins.find((p) => Array.isArray(p.panels) && p.panels.some((panel) => panel?.id === PANEL_ID))
        resolve(typeof match?.pluginKey === 'string' && match.pluginKey.trim() ? match.pluginKey.trim() : null)
      } catch {
        resolve(null)
      }
    })
  })
}

/** Orca 生命周期入口：注册 getDashboard/refresh 请求、open/refresh 命令。
 * 注册项 Disposable 全部保存；重复 activate 或 deactivate 时先释放旧注册项与旧 core，不留残留。 */
let activeCore: DashboardWorkerCore | null = null
let activeRegistrations: Disposable[] = []

function releaseActive(): void {
  for (const registration of activeRegistrations) {
    try {
      registration.dispose()
    } catch {
      // 宿主可能已自行解除注册；释放失败不阻断其余清理。
    }
  }
  activeRegistrations = []
  activeCore?.dispose()
  activeCore = null
}

export default function activate(orca: OrcaWorkerApi): void {
  registerDashboard(orca, os.homedir())
}

/** 仅生产激活注册本机通信。测试宿主不应占用真实用户的端点。 */
export function registerDashboard(orca: OrcaWorkerApi, linkHome?: string): void {
  releaseActive()
  const core = createDashboardWorker(orca)
  activeCore = core
  let cachedOpenTarget: { bin: string; key: string } | null = null

  activeRegistrations = [
    // 正式面板按需分页。保留预览期的请求名和旧调用的首批 50 条明细，兼容重载中的旧页面。
    orca.panels.handle('getInsightsPreview', async input => {
      const result = await core.insights({ ...input, requestsLimit: REQUEST_PAGE_SIZE }, input?.summaryOnly === true)
      if (Buffer.byteLength(JSON.stringify(result)) > RESPONSE_BUDGET_BYTES) {
        throw new Error('当前范围数据较多，请缩小时间或来源范围')
      }
      return result
    }),
    orca.panels.handle('getDashboard', async (input) => core.getDashboard(input?.filter, input?.detailModel, input?.summaryOnly === true)),
    orca.panels.handle('getRequestPage', (input, ctx) => core.getRequestPage(input, ctx.panel.id)),
    orca.panels.handle('refresh', async (input) => core.refreshResponse(input?.filter, input?.detailModel, input?.summaryOnly === true)),
    orca.panels.handle('runPluginUpdate', () => core.runPluginUpdate()),
    orca.commands.register('multi-model-usage.refresh', async () => {
      const answer = await core.refreshResponse(undefined, undefined, true)
      const lang = core.getLanguage()
      if (answer.refreshError) {
        return lang === 'zh-CN' ? `刷新失败：${answer.refreshError}` : `Refresh failed: ${answer.refreshError}`
      }
      return formatStatusBarCopy(lang, answer.dashboard.summary.totalTokens).text
    }),
    orca.commands.register('multi-model-usage.open', async () => {
      if (cachedOpenTarget && (await runOrcaCli(cachedOpenTarget.bin, ['plugin', 'open', cachedOpenTarget.key, '--panel', PANEL_ID]))) {
        return
      }
      cachedOpenTarget = null
      const bins = orcaCliCandidates()
      const keys = resolveOpenPluginKeys()
      for (const bin of bins) {
        for (const key of keys) {
          if (await runOrcaCli(bin, ['plugin', 'open', key, '--panel', PANEL_ID])) {
            cachedOpenTarget = { bin, key }
            return
          }
        }
        const discovered = await discoverPanelPluginKey(bin)
        if (discovered && !keys.includes(discovered) && (await runOrcaCli(bin, ['plugin', 'open', discovered, '--panel', PANEL_ID]))) {
          cachedOpenTarget = { bin, key: discovered }
          return
        }
      }
      orca.log('open command: no Orca CLI could show the panel')
    })
  ]
  if (linkHome && process.platform !== 'win32') {
    const offline = () => orca.log('本机用量共享不可用，插件仍可独立运行')
    try {
      const link = serveUsage(linkHome, core.insights)
      activeRegistrations.push(link)
      void link.ready.catch(offline)
    } catch {
      offline()
    }
  }
}

export function deactivate(): void {
  releaseActive()
}
