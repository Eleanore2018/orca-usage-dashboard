// 面板 <-> Worker 公共协议：来源标签、统一用量事件与看板请求响应，声明一次，两侧共用。
export type AgentSource = 'antigravity' | 'claude' | 'codex' | 'opencode' | 'gemini' | 'pi'
export type UsageRange = 'today' | 'week' | '7d' | '30d' | 'all'
export type CostKind = 'reported' | 'estimated' | 'unpriced'
export type DataKind = 'detail' | 'aggregate'
export type Confidence = 'high' | 'medium' | 'low'
export type SourceState = 'loaded' | 'missing' | 'read-failed' | 'aggregate-only' | 'duplicate-detected'

/** 六类来源的展示名；键顺序即来源固定排序，适配器状态与面板筛选沿用它。 */
export const SOURCE_LABELS: Record<AgentSource, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  pi: 'pi'
}

export interface UsageEvent {
  id: string
  source: AgentSource
  model: string | null
  rawModel: string | null
  timestampMs: number
  sessionId: string | null
  sessionTitle: string | null
  projectPath: string | null
  projectName: string | null
  gitBranch: string | null
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  requestCount: number
  status: 'success' | 'error' | 'unknown'
  costUsd: number | null
  costKind: CostKind
  dataKind: DataKind
  confidence: Confidence
  dedupeKey: string
  /** 展示层归属标注（M2.4）：仅 insights 在提供需求关联时写回明细浅拷贝，不参与任何聚合计算。
   * kind: exclusive=仅命中一个需求；shared=命中多个（全局只计一次）；unattributed=无精确键命中。 */
  requirementAttribution?: { reqIds: string[]; kind: 'exclusive' | 'shared' | 'unattributed' }
}

const EVENT_STATUS_VALUES: readonly UsageEvent['status'][] = ['success', 'error', 'unknown']
const COST_KIND_VALUES: readonly CostKind[] = ['reported', 'estimated', 'unpriced']
const DATA_KIND_VALUES: readonly DataKind[] = ['detail', 'aggregate']
const CONFIDENCE_VALUES: readonly Confidence[] = ['high', 'medium', 'low']

export function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

/** UsageEvent 全字段 schema 校验：类型、枚举与 Token 不变量；坏事件绝不能进入正式快照。 */
export function isUsageEvent(value: unknown): value is UsageEvent {
  if (!value || typeof value !== 'object') return false
  const event = value as Record<string, unknown>
  return (
    typeof event.id === 'string' &&
    typeof event.source === 'string' && Object.hasOwn(SOURCE_LABELS, event.source) &&
    isStringOrNull(event.model) &&
    isStringOrNull(event.rawModel) &&
    isFiniteNonNegative(event.timestampMs) &&
    isStringOrNull(event.sessionId) &&
    isStringOrNull(event.sessionTitle) &&
    isStringOrNull(event.projectPath) &&
    isStringOrNull(event.projectName) &&
    isStringOrNull(event.gitBranch) &&
    isFiniteNonNegative(event.inputTokens) &&
    isFiniteNonNegative(event.cachedInputTokens) &&
    isFiniteNonNegative(event.cacheWriteTokens) &&
    isFiniteNonNegative(event.outputTokens) &&
    isFiniteNonNegative(event.reasoningTokens) &&
    (event.cachedInputTokens as number) <= (event.inputTokens as number) &&
    isFiniteNonNegative(event.requestCount) &&
    (event.requestCount as number) >= 1 &&
    EVENT_STATUS_VALUES.includes(event.status as UsageEvent['status']) &&
    (event.costUsd === null || isFiniteNonNegative(event.costUsd)) &&
    COST_KIND_VALUES.includes(event.costKind as CostKind) &&
    DATA_KIND_VALUES.includes(event.dataKind as DataKind) &&
    CONFIDENCE_VALUES.includes(event.confidence as Confidence) &&
    typeof event.dedupeKey === 'string'
  )
}

export interface SourceStatus {
  source: AgentSource
  state: SourceState
  filesRead: number
  eventCount: number
  duplicateCount: number
  lastSuccessfulReadMs: number | null
  errorMessage: string | null
}

/** 统一 Token 总量口径（面板与 Worker 共用，绝不在各视图另行发明公式）：
 * totalTokens = inputTokens + cacheWriteTokens + outputTokens + reasoningTokens。
 * inputTokens 已含 cachedInputTokens（cached <= input，只计一次，绝不二次累加）；
 * cacheWriteTokens 与 reasoningTokens 单列计入总量。 */
export function eventTotalTokens(
  event: Pick<UsageEvent, 'inputTokens' | 'cacheWriteTokens' | 'outputTokens' | 'reasoningTokens'>
): number {
  return event.inputTokens + event.cacheWriteTokens + event.outputTokens + event.reasoningTokens
}

export interface UsageFilter {
  range: UsageRange
  sources: AgentSource[]
  modelQuery: string
  selectedDate: string | null
  /** 会话筛选键 `source:sessionId`；null/缺省不过滤。无 sessionId 的事件（多数日汇总）永不匹配。
   * 可选字段保持旧 filter 字面量兼容（旧调用缺省即不过滤）。 */
  sessionKey?: string | null
  /** 需求筛选：仅保留命中 requirementLinks 中同 reqId 的事件；需调用方提供 links，否则命中为空。 */
  requirementId?: string | null
}

/** 需求→用量事件的精确关联键：仓库绝对路径 + 分支名（需求号由控制台侧从分支/交接卡标题提取）。
 * 只接受精确匹配，不据标题相似、时间接近或共用工作区归因。 */
export interface RequirementLink {
  reqId: string
  projectPath: string
  gitBranch: string
}

/** 来源结构性能力：false = 适配器硬编码 0 或从不产出，展示必须标「未知」而非 0。
 * 依据 sources/*.ts 适配器事实：antigravity cacheWrite/reasoning 恒 0（:173,:213-214）、
 * gemini cacheWrite 恒 0（:81-82）；sessionTitle 仅 antigravity/opencode 真实可得；
 * gitBranch 仅 claude/codex 可得；reportedCost 仅 opencode/pi 原生上报。 */
export interface SourceCapability {
  cacheRead: boolean
  cacheWrite: boolean
  reasoning: boolean
  sessionTitle: boolean
  gitBranch: boolean
  reportedCost: boolean
}

export const SOURCE_CAPABILITIES: Record<AgentSource, SourceCapability> = {
  antigravity: { cacheRead: true, cacheWrite: false, reasoning: false, sessionTitle: true, gitBranch: false, reportedCost: false },
  claude: { cacheRead: true, cacheWrite: true, reasoning: true, sessionTitle: false, gitBranch: true, reportedCost: false },
  codex: { cacheRead: true, cacheWrite: true, reasoning: true, sessionTitle: false, gitBranch: true, reportedCost: false },
  opencode: { cacheRead: true, cacheWrite: true, reasoning: true, sessionTitle: true, gitBranch: false, reportedCost: true },
  gemini: { cacheRead: true, cacheWrite: false, reasoning: true, sessionTitle: false, gitBranch: false, reportedCost: false },
  pi: { cacheRead: true, cacheWrite: true, reasoning: true, sessionTitle: false, gitBranch: false, reportedCost: true }
}

/** 汇总行（dataKind=aggregate）的结构性缺口：claude 日汇总 reasoning 恒 0（claude.ts:217）、
 * codex 快照 cacheWrite 恒 0（codex.ts:244）。明细行不受此表影响。 */
export const AGGREGATE_UNSUPPORTED: Partial<Record<AgentSource, readonly string[]>> = {
  claude: ['reasoning'],
  codex: ['cacheWrite']
}

/** 分组内出现任一不支持来源/汇总行时，对应拆分指标整组标未知（宁可未知，不以 0 冒充真实值）。
 * gemini/pi 的 total-only 回退（detail+low，全量归 input）拆分不可信，同样标未知。 */
export function unsupportedMetricsOf(events: ReadonlyArray<Pick<UsageEvent, 'source' | 'dataKind' | 'confidence'>>): string[] {
  const set = new Set<string>()
  for (const ev of events) {
    const cap = SOURCE_CAPABILITIES[ev.source]
    if (!cap) continue
    if (!cap.cacheWrite) set.add('cacheWrite')
    if (!cap.reasoning) set.add('reasoning')
    if (ev.dataKind === 'aggregate') {
      for (const m of AGGREGATE_UNSUPPORTED[ev.source] || []) set.add(m)
    } else if (ev.confidence === 'low' && (ev.source === 'gemini' || ev.source === 'pi')) {
      for (const m of ['cachedInput', 'cacheWrite', 'output', 'reasoning']) set.add(m)
    }
  }
  return [...set].sort()
}

export interface DashboardRequest {
  kind: 'getDashboard' | 'refresh'
  /** 面板仅请求汇总和分布，明细独立分页。未指定时兼容旧调用。 */
  summaryOnly?: boolean
  filter?: Partial<UsageFilter>
  force?: boolean
  /** 可选：详情下钻模型名。Worker 用全量事件计算该模型的来源/项目分布与请求明细，
   * 不受响应体 requests 截断影响；未携带时响应不含 modelDetail。 */
  detailModel?: string
}

/** 费用分列部分和：来源上报（reported，账单参考）与价格表折算（estimated，订阅等价参考）分开累计。
 * 仅累计对应 costKind 的事件，配 *EventCount 使用；含未计价事件时组总费用 costUsd 仍为 null（原护栏不变）。 */
export interface CostSplitFields {
  reportedCostUsd?: number | null
  estimatedCostUsd?: number | null
  reportedEventCount?: number
  estimatedEventCount?: number
}

export interface DashboardSummary extends CostSplitFields {
  /** 全量口径总量 = input + cacheWrite + output + reasoning（input 已含 cachedInput，只计一次）。 */
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  requestCount: number
  activeModelCount: number
  cacheHitPercent: number
  costUsd: number | null
  pricedEventCount: number
  unpricedEventCount: number
}

export interface DashboardModelRow extends CostSplitFields {
  model: string
  rawModels: string[]
  sources: AgentSource[]
  projectCount: number
  sessionCount: number
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  requestCount: number
  sharePercent: number
  cacheHitPercent: number
  costUsd: number | null
  pricedEventCount: number
  unpricedEventCount: number
  lastUsedAt: number | null
  daily: DashboardDayRow[]
}

export interface DashboardSourceRow extends CostSplitFields {
  source: AgentSource
  totalTokens: number
  requestCount: number
  costUsd: number | null
  sharePercent: number
  lastUsedAt: number | null
}

export interface DashboardProjectRow {
  projectName: string
  projectPath: string | null
  gitBranches: string[]
  sources: AgentSource[]
  totalTokens: number
  requestCount: number
  lastUsedAt: number | null
}

export interface DashboardDayRow {
  date: string
  totalTokens: number
  requestCount: number
  models: Array<{ model: string; totalTokens: number }>
}

/** 热力图单格聚合值：保留已计价金额与未计价事件数，前端据此透明提示部分计价，绝不伪造费用。 */
export interface HeatmapCell {
  totalTokens: number
  requestCount: number
  costUsd: number | null
  unpricedEventCount: number
}

export interface HeatmapDayCell extends HeatmapCell {
  date: string
}

export interface HeatmapDailyHoursRow {
  date: string
  hours: HeatmapCell[]
}

/** 范围级热力图聚合：由当前筛选范围事件生成，点击单日下钻时不清空。 */
export interface HeatmapData {
  todayKey: string
  currentHour: number
  days: HeatmapDayCell[]
  dailyHours: HeatmapDailyHoursRow[] | null
  weekdayHours: HeatmapCell[][]
  unassignedHourlyTokens: number
}

/** 会话行在当前需求筛选下的独占/共享拆分（M2.4 下钻）：部分和，两者相加 = 会话总量。 */
export interface SessionRequirementSplit {
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  requestCount: number
  eventCount: number
}

/** 会话聚合行：身份恒为 source+sessionId，绝不按可能重名的标题合并。
 * sessionId 缺失的事件（多数日汇总）归入 sessionKey='unassigned' 单列桶，不冒充任何会话。 */
export interface DashboardSessionRow extends CostSplitFields {
  sessionKey: string
  source: AgentSource | null
  sessionId: string | null
  sessionTitle: string | null
  projectKeys: string[]
  models: string[]
  gitBranches: string[]
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  requestCount: number
  sharePercent: number
  costUsd: number | null
  pricedEventCount: number
  unpricedEventCount: number
  firstUsedAt: number
  lastUsedAt: number
  eventCount: number
  /** 组内来源结构性不支持的拆分指标键（cacheWrite/reasoning/…），展示标未知而非 0。 */
  unsupportedMetrics: string[]
  /** 仅需求筛选且提供关联时出现：该会话事件按当前需求的独占/共享拆分。 */
  requirementSplit?: { exclusive: SessionRequirementSplit; shared: SessionRequirementSplit }
}

/** 需求归属合计：Token 全量拆分 + 费用分列 + 记录数/会话数。 */
export interface RequirementTotals extends CostSplitFields {
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  requestCount: number
  eventCount: number
  sessionCount: number
  costUsd: number | null
  pricedEventCount: number
  unpricedEventCount: number
}

/** 需求聚合行：独占 = 仅命中本需求的事件；共享重叠 = 同时命中其他需求的事件（全局只计一次，
 * 在多个需求行重复展示仅为重叠提示，各行独占+共享之和可以大于全局总量，对账以全局三桶为准）。 */
export interface DashboardRequirementRow {
  reqId: string
  exclusive: RequirementTotals
  sharedOverlap: RequirementTotals
  sources: AgentSource[]
  firstUsedAt: number | null
  lastUsedAt: number | null
  unsupportedMetrics: string[]
}

/** 需求对账三桶：独占合计 + 共享合计 + 未归属合计 == 当前筛选（需求筛选前）来源去重总量。
 * 缺失缓存字段的事件照常计入总量，拆分指标按 unsupportedMetrics 标未知，绝不按 0 处理。 */
export interface RequirementReconciliation {
  rows: DashboardRequirementRow[]
  rowsTotal: number
  rowsTruncated: boolean
  exclusive: RequirementTotals
  shared: RequirementTotals
  unattributed: RequirementTotals
  basisTotalTokens: number
  basisRequestCount: number
  invariantHolds: boolean
  linksProvided: boolean
}

export interface UsageDashboard {
  generatedAt: number
  filter: UsageFilter
  summary: DashboardSummary
  models: DashboardModelRow[]
  sources: DashboardSourceRow[]
  projects: DashboardProjectRow[]
  days: DashboardDayRow[]
  /** 单日筛选下的本地 0–23 时明细 Token，不包含无法确定请求时刻的汇总记录。 */
  hourlyTokens?: number[]
  requests: UsageEvent[]
  /** 请求明细是否被响应大小预算截断；true 时 requests 仅为最新一段，汇总/分组行仍是全量口径。 */
  requestsTruncated: boolean
  /** 当前筛选命中的请求明细总数（截断前）；与 requests.length 对比可知截断规模。 */
  requestsTotal: number
  /** 聚合行（models/projects/days）是否因快照或响应大小预算被截断/摘要化；
   * true 时各维度仅保留用量最高的前若干行，summary 仍是全量口径，截断前规模见 aggregateRowCounts。 */
  aggregatesTruncated?: boolean
  /** 截断前各维度的总行数（sources 恒 ≤6 不截断）；与当前行数组长度对比可知截断规模。 */
  aggregateRowCounts?: { models: number; sources: number; projects: number; days: number }
  sourceStatuses: SourceStatus[]
}

/** 详情下钻视图：Worker 用全量事件按当前 filter 计算选中模型的来源/项目分布与请求明细，
 * 不受响应体 requests 截断影响；明细超预算时同样显式截断并保留总数。 */
export interface ModelDetail {
  model: string
  sources: DashboardSourceRow[]
  projects: DashboardProjectRow[]
  requests: UsageEvent[]
  requestsTruncated: boolean
  requestsTotal: number
  /** 详情分布行（projects）是否因响应大小预算被截断；true 时仅保留用量最高的前若干行。 */
  aggregatesTruncated?: boolean
  /** 截断前详情项目分布总行数。 */
  projectsTotal?: number
}

export const REQUEST_PAGE_SIZE = 50

/** 首次只传筛选条件，后续翻页携带同一面板的快照标识。页码从 1 开始。 */
export interface RequestPageInput {
  filter?: Partial<UsageFilter> & { scope?: string }
  detailModel?: string
  /** 使用项目聚合键，不能按可能重名的显示名跨路径匹配。 */
  detailProject?: string
  snapshotId?: string
  page?: number
}

export interface RequestPage {
  snapshotId: string
  page: number
  total: number
  requests: UsageEvent[]
  /** 极长的文本字段可能被缩短，数值及行数不变。 */
  textClipped?: boolean
}

/** 可选版本更新信息：仅在用户显式开启 checkUpdates 且检测到更新的稳定 SemVer 版本时由 Worker 下发。 */
export interface UpdateAvailability {
  currentVersion: string
  latestVersion: string
  releaseUrl: string
  updateCommand: string
  publishedAt: string | null
  checkedAtMs: number
}

/** 面板点击「立即更新」后由 Worker 调用官方 `orca plugin update` 返回的结构化结果。 */
export interface PluginUpdateResult {
  status: 'updated' | 'approval-required' | 'dev-mode' | 'cli-not-found' | 'failed'
  message: string
  command?: string
  updatedVersion?: string
}

export interface DashboardResponse {
  summaryOnly?: boolean
  dashboard: UsageDashboard
  refreshing: boolean
  lastSuccessfulRefreshMs: number | null
  refreshError: string | null
  /** 请求携带 detailModel 时返回；模型在当前筛选下无事件时为 null。 */
  modelDetail?: ModelDetail | null
  /** true = Worker 重启后尚未完成首次全量刷新：视图由有界快照合成，明细仅覆盖近期事件，
   * 面板必须显式提示降级，不得伪装完整数据。 */
  degraded?: boolean
  /** 检测到更新的稳定版本且已开启 checkUpdates 时下发；否则为 null/省略。 */
  updateAvailable?: UpdateAvailability | null
}

/** Worker 成功替换快照后广播的轻量通知；面板收到后按自身 filter 重新 getDashboard。 */
export interface DashboardUpdatedPayload {
  generatedAt: number
  totalTokens: number
}

/** 网页和预览共用同一批次的用量与来源开关，避免查询时混入尚未提交的设置。 */
export type InsightsResponse = ReturnType<typeof import('./insights.ts').buildInsights> & {
  enabledSources: Partial<Record<AgentSource, boolean>>
  externalDashboardUrl?: string | null
  updateAvailable?: UpdateAvailability | null
}

// Orca 面板 <-> Worker 请求/事件契约：declaration merge 进 'orca' 模块，
// 使 plugin.request / orca.panels.handle / orca.panels.post 两侧端到端类型化。
// 纯类型声明，Node 直接加载本文件时会被类型剥离，不影响运行时。
declare module 'orca' {
  interface PluginRequests {
    getInsightsPreview: {
      input: Omit<import('./insights.ts').InsightsRequest, 'requestsLimit'> & { summaryOnly?: boolean }
      output: InsightsResponse
    }
    getRequestPage: { input: RequestPageInput; output: RequestPage }
    getDashboard: { input: DashboardRequest | undefined; output: DashboardResponse }
    refresh: { input: DashboardRequest | undefined; output: DashboardResponse }
    runPluginUpdate: { input: undefined; output: PluginUpdateResult }
  }
  interface PluginPanelEvents {
    'dashboard.updated': DashboardUpdatedPayload
  }
}
