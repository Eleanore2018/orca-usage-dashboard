// 纯函数看板聚合：去重 -> 范围/来源/模型/日期筛选 -> 模型、来源、项目、按天分组。
// 约束：不读取任何外部状态；totalTokens = input + cacheWrite + output + reasoning
// （缓存读取已含在 input 内只计一次，缓存写入单列计入总量，绝不双计缓存读取）；
// 含未计价事件的分组费用为 null，已计价/未计价事件数单独保留，供面板区分展示。
import {
  SOURCE_LABELS,
  eventTotalTokens,
  unsupportedMetricsOf,
  type AgentSource,
  type Confidence,
  type CostKind,
  type DashboardDayRow,
  type DashboardModelRow,
  type DashboardProjectRow,
  type DashboardRequirementRow,
  type DashboardSessionRow,
  type DashboardSourceRow,
  type ModelDetail,
  type RequirementLink,
  type RequirementReconciliation,
  type RequirementTotals,
  type SourceStatus,
  type UsageDashboard,
  type UsageEvent,
  type UsageRange,
  type UsageFilter
} from './protocol.ts'
import { getRangeBounds, toLocalDateKey } from './date-range.ts'
import { estimateCostUsd } from './pricing.ts'

const ALL_SOURCES = Object.keys(SOURCE_LABELS) as AgentSource[]
const UNKNOWN_MODEL = 'unknown'
const UNKNOWN_PROJECT = 'unknown'

export interface DedupeResult {
  events: UsageEvent[]
  duplicateCount: number
  duplicatesBySource: Partial<Record<AgentSource, number>>
}

const CONFIDENCE_RANK: Record<Confidence, number> = { high: 3, medium: 2, low: 1 }

function preferEvent(a: UsageEvent, b: UsageEvent): UsageEvent {
  if (a.dataKind !== b.dataKind) return a.dataKind === 'detail' ? a : b
  const rankA = CONFIDENCE_RANK[a.confidence]
  const rankB = CONFIDENCE_RANK[b.confidence]
  if (rankA !== rankB) return rankA > rankB ? a : b
  if (a.timestampMs !== b.timestampMs) return a.timestampMs > b.timestampMs ? a : b
  return a
}

/**
 * 按「来源 + dedupeKey」去重：不同来源即使指纹相同也互不删除（指纹由来源侧生成，跨来源不保证唯一）。
 * 组内优先 detail，其次高 confidence，再次最新时间戳；完全并列保留先出现者。
 * 只保留优先级最高的一条，绝不把重叠记录相加；无 dedupeKey 的事件视为不可判重，全部保留。
 */
export function dedupeUsageEvents(events: UsageEvent[]): DedupeResult {
  // 分来源保存胜出下标，避免两轮拼接长键。按下标淘汰，重复引用同一对象也只能保留一条。
  const bySource = new Map<AgentSource, Map<string, number>>()
  const dropped = new Uint8Array(events.length)
  let duplicateCount = 0
  const duplicatesBySource: Partial<Record<AgentSource, number>> = {}
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (!event.dedupeKey) continue
    let best = bySource.get(event.source)
    if (!best) bySource.set(event.source, best = new Map())
    const prev = best.get(event.dedupeKey)
    if (prev === undefined) {
      best.set(event.dedupeKey, i)
      continue
    }
    duplicateCount++
    duplicatesBySource[event.source] = (duplicatesBySource[event.source] ?? 0) + 1
    if (preferEvent(events[prev], event) === events[prev]) dropped[i] = 1
    else {
      dropped[prev] = 1
      best.set(event.dedupeKey, i)
    }
  }
  const kept = duplicateCount ? events.filter((_, i) => !dropped[i]) : events.slice()
  return { events: kept, duplicateCount, duplicatesBySource }
}

interface TokenTotals {
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  requestCount: number
}

interface CostTally {
  pricedSumUsd: number
  pricedEventCount: number
  unpricedEventCount: number
  /** 分列部分和：reported（来源上报，账单参考）与 estimated（价格表折算，订阅等价参考）互不混计。 */
  reportedSumUsd: number
  reportedEventCount: number
  estimatedSumUsd: number
  estimatedEventCount: number
}

function emptyTotals(): TokenTotals {
  return { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, requestCount: 0 }
}

function emptyCost(): CostTally {
  return { pricedSumUsd: 0, pricedEventCount: 0, unpricedEventCount: 0, reportedSumUsd: 0, reportedEventCount: 0, estimatedSumUsd: 0, estimatedEventCount: 0 }
}

function addEvent(totals: TokenTotals, event: UsageEvent): void {
  totals.inputTokens += event.inputTokens
  totals.cachedInputTokens += event.cachedInputTokens
  totals.cacheWriteTokens += event.cacheWriteTokens
  totals.outputTokens += event.outputTokens
  totals.reasoningTokens += event.reasoningTokens
  totals.totalTokens += eventTotalTokens(event)
  totals.requestCount += event.requestCount
}

/** 费用与生效口径一起解析：显式上报保留原 costKind；未上报但命中价格表补估算并标 estimated；
 * 无规则保持 null/unpriced。与 resolveEventCost 同一判定，供分列累计使用。 */
function eventCostWithKind(event: UsageEvent): { cost: number | null; kind: CostKind } {
  if (event.costUsd != null) return { cost: event.costUsd, kind: event.costKind }
  const estimated = estimateCostUsd(event.model, event)
  return estimated == null ? { cost: null, kind: 'unpriced' } : { cost: estimated, kind: 'estimated' }
}

/**
 * 请求明细的费用解析，与汇总口径一致：显式 reported 费用原样保留；命中价格表补估算金额并标 estimated；
 * 无规则保持 null/unpriced。不改写输入事件对象，需要补字段时返回浅拷贝。
 */
export function resolveEventCost(event: UsageEvent): UsageEvent {
  if (event.costUsd != null) return event
  const estimated = estimateCostUsd(event.model, event)
  if (estimated == null) {
    return event.costKind === 'unpriced' ? event : { ...event, costUsd: null, costKind: 'unpriced' }
  }
  const costKind: CostKind = 'estimated'
  return { ...event, costUsd: estimated, costKind }
}

function addCost(tally: CostTally, cost: number | null, kind: CostKind): void {
  if (cost == null) {
    tally.unpricedEventCount += 1
    return
  }
  tally.pricedSumUsd += cost
  tally.pricedEventCount += 1
  if (kind === 'reported') {
    tally.reportedSumUsd += cost
    tally.reportedEventCount += 1
  } else if (kind === 'estimated') {
    tally.estimatedSumUsd += cost
    tally.estimatedEventCount += 1
  }
}

/** 分列部分和输出：无对应事件时为 null（与「金额为 0」区分），计数一并透出供展示注明口径。 */
function costSplitOf(tally: CostTally) {
  return {
    reportedCostUsd: tally.reportedEventCount > 0 ? tally.reportedSumUsd : null,
    estimatedCostUsd: tally.estimatedEventCount > 0 ? tally.estimatedSumUsd : null,
    reportedEventCount: tally.reportedEventCount,
    estimatedEventCount: tally.estimatedEventCount
  }
}

/** 分组费用：存在未计价事件时返回 null，避免把部分金额误读为该组总费用。 */
function groupCostUsd(tally: CostTally): number | null {
  if (tally.pricedEventCount === 0 || tally.unpricedEventCount > 0) return null
  return tally.pricedSumUsd
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function percent(part: number, whole: number): number {
  return whole > 0 ? round2((part / whole) * 100) : 0
}

function compareByUsage(a: Pick<TokenTotals, 'totalTokens' | 'requestCount'>, b: Pick<TokenTotals, 'totalTokens' | 'requestCount'>): number {
  if (a.totalTokens !== b.totalTokens) return b.totalTokens - a.totalTokens
  return b.requestCount - a.requestCount
}

function compareByName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function groupBy(list: UsageEvent[], keyOf: (event: UsageEvent) => string): Map<string, UsageEvent[]> {
  const groups = new Map<string, UsageEvent[]>()
  for (const event of list) {
    const key = keyOf(event)
    const group = groups.get(key)
    if (group) group.push(event)
    else groups.set(key, [event])
  }
  return groups
}

/** 项目聚合、工作区下钻与分页统一使用路径优先的标识。 */
export function projectKeyOf(event: Pick<UsageEvent, 'projectPath' | 'projectName'>): string {
  return event.projectPath ?? event.projectName ?? UNKNOWN_PROJECT
}

function lastUsedOf(group: UsageEvent[]): number {
  return group.reduce((max, event) => Math.max(max, event.timestampMs), group[0].timestampMs)
}

/** 选定单日后只需重算日期条，不必重新构造整个看板。 */
export function dayRowsOf(group: UsageEvent[]): DashboardDayRow[] {
  return [...groupBy(group, (event) => toLocalDateKey(event.timestampMs))]
    .map(([date, dayGroup]) => {
      const totals = emptyTotals()
      const byModel = new Map<string, number>()
      for (const event of dayGroup) {
        addEvent(totals, event)
        const model = event.model ?? UNKNOWN_MODEL
        byModel.set(model, (byModel.get(model) ?? 0) + eventTotalTokens(event))
      }
      const models = [...byModel]
        .map(([model, totalTokens]) => ({ model, totalTokens }))
        .sort((a, b) => b.totalTokens - a.totalTokens || compareByName(a.model, b.model))
      return { date, totalTokens: totals.totalTokens, requestCount: totals.requestCount, models }
    })
    .sort((a, b) => compareByName(a.date, b.date))
}

function buildModelRow(model: string, group: UsageEvent[], grandTotalTokens: number, cost: CostTally): DashboardModelRow {
  const totals = emptyTotals()
  const rawModels = new Set<string>()
  const sources = new Set<AgentSource>()
  const projects = new Set<string>()
  const sessions = new Set<string>()
  for (const event of group) {
    addEvent(totals, event)
    if (event.rawModel) rawModels.add(event.rawModel)
    sources.add(event.source)
    projects.add(projectKeyOf(event))
    if (event.sessionId) sessions.add(event.sessionId)
  }
  return {
    model,
    rawModels: [...rawModels].sort(),
    sources: ALL_SOURCES.filter((source) => sources.has(source)),
    projectCount: projects.size,
    sessionCount: sessions.size,
    ...totals,
    sharePercent: percent(totals.totalTokens, grandTotalTokens),
    cacheHitPercent: percent(totals.cachedInputTokens, totals.inputTokens),
    costUsd: groupCostUsd(cost),
    pricedEventCount: cost.pricedEventCount,
    unpricedEventCount: cost.unpricedEventCount,
    ...costSplitOf(cost),
    lastUsedAt: lastUsedOf(group),
    daily: dayRowsOf(group)
  }
}

function buildSourceRow(source: AgentSource, group: UsageEvent[], grandTotalTokens: number, cost?: CostTally): DashboardSourceRow {
  const totals = emptyTotals()
  const tally = cost ?? emptyCost()
  for (const event of group) {
    addEvent(totals, event)
    if (!cost) {
      const { cost: c, kind } = eventCostWithKind(event)
      addCost(tally, c, kind)
    }
  }
  return {
    source,
    totalTokens: totals.totalTokens,
    requestCount: totals.requestCount,
    costUsd: groupCostUsd(tally),
    sharePercent: percent(totals.totalTokens, grandTotalTokens),
    ...costSplitOf(tally),
    lastUsedAt: lastUsedOf(group)
  }
}

function buildProjectRow(key: string, group: UsageEvent[]): DashboardProjectRow {
  const totals = emptyTotals()
  const branches = new Set<string>()
  const sources = new Set<AgentSource>()
  let projectName: string | null = null
  let projectPath: string | null = null
  for (const event of group) {
    addEvent(totals, event)
    if (event.gitBranch) branches.add(event.gitBranch)
    sources.add(event.source)
    projectName ??= event.projectName
    projectPath ??= event.projectPath
  }
  const fallbackName = key === UNKNOWN_PROJECT ? UNKNOWN_PROJECT : key.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? UNKNOWN_PROJECT
  return {
    projectName: projectName ?? fallbackName,
    projectPath,
    gitBranches: [...branches].sort(),
    sources: ALL_SOURCES.filter((source) => sources.has(source)),
    totalTokens: totals.totalTokens,
    requestCount: totals.requestCount,
    lastUsedAt: lastUsedOf(group)
  }
}

/** 与 buildDashboard 相同的筛选口径（去重 -> 范围/来源/日期/关键词），供详情下钻复用。 */
export function filterEvents(events: UsageEvent[], filter: UsageFilter, nowMs: number): UsageEvent[] {
  return filterUniqueEvents(dedupeUsageEvents(events).events, filter, nowMs)
}

/** 仅接受已按来源去重的批次。场景筛选和日期分解复用此结果，不改变输入顺序。
 * 会话筛选按 source+sessionId 精确匹配；无 sessionId 的事件（多数日汇总）永不匹配任何会话。 */
export function filterUniqueEvents(events: UsageEvent[], filter: UsageFilter, nowMs: number): UsageEvent[] {
  const sources = filter.sources.length > 0 ? filter.sources : ALL_SOURCES
  const sourceSet = new Set(sources)
  const bounds = getRangeBounds(filter.range, nowMs)
  const query = filter.modelQuery.trim().toLowerCase()
  const sessionKey = filter.sessionKey ?? null
  return events.filter(
    (event) =>
      event.timestampMs >= bounds.startMs &&
      event.timestampMs < bounds.endMs &&
      sourceSet.has(event.source) &&
      (filter.selectedDate === null || toLocalDateKey(event.timestampMs) === filter.selectedDate) &&
      (sessionKey === null || (event.sessionId !== null && event.source + ':' + event.sessionId === sessionKey)) &&
      (query === '' ||
        (event.model ?? UNKNOWN_MODEL).toLowerCase().includes(query) ||
        (event.rawModel ?? '').toLowerCase().includes(query))
  )
}

/** 时间相同时仍保证跨来源的稳定顺序。 */
function compareRequests(a: UsageEvent, b: UsageEvent): number {
  return b.timestampMs - a.timestampMs || compareByName(a.id, b.id) ||
    compareByName(a.source, b.source) || compareByName(a.dedupeKey, b.dedupeKey)
}

/** 分页固定筛选后的事件引用，逐页取出时才计价。 */
export function orderedRequests(events: UsageEvent[], filter: UsageFilter, nowMs: number, model?: string, project?: string): UsageEvent[] {
  const matches = filterEvents(events, filter, nowMs)
  return matches.filter(e => (model === undefined || (e.model ?? UNKNOWN_MODEL) === model) &&
    (project === undefined || projectKeyOf(e) === project)).sort(compareRequests)
}

/** 汇总模式不排序明细。旧调用仍按原限制返回最近记录。 */
function recentRequests(events: UsageEvent[], limit?: number): UsageEvent[] {
  if (limit === 0) return []
  const sorted = events.slice().sort(compareRequests)
  // 读取者可自由修改响应，不能借已定价记录的引用改变 Worker 下轮比对使用的批次。
  return (limit !== undefined && limit >= 0 ? sorted.slice(0, limit) : sorted).map(event => ({ ...resolveEventCost(event) }))
}

/**
 * 详情下钻：用全量事件按当前 filter 计算选中模型的来源/项目分布与请求明细。
 * 分布行基于该模型全部命中事件（不受明细截断影响）；明细按时间倒序，超 requestsLimit 显式截断。
 * 模型无命中事件时返回 null。
 */
export function buildModelDetail(
  events: UsageEvent[],
  filter: UsageFilter,
  model: string,
  nowMs: number,
  options: { requestsLimit?: number } = {}
): ModelDetail | null {
  return matchedModelDetail(filterEvents(events, filter, nowMs), model, options.requestsLimit)
}

/** 对看板已筛选的记录下钻，保持与汇总相同的筛选范围。 */
export function matchedModelDetail(events: UsageEvent[], model: string, requestsLimit?: number): ModelDetail | null {
  const retained = events.filter((event) => (event.model ?? UNKNOWN_MODEL) === model)
  if (retained.length === 0) return null
  const totalTokens = retained.reduce((sum, event) => sum + eventTotalTokens(event), 0)
  const sourceGroups = groupBy(retained, (event) => event.source)
  const sources = [...sourceGroups]
    .map(([source, group]) => buildSourceRow(source as AgentSource, group, totalTokens))
    .sort((a, b) => compareByUsage(a, b) || ALL_SOURCES.indexOf(a.source) - ALL_SOURCES.indexOf(b.source))
  const projectGroups = groupBy(retained, projectKeyOf)
  const projects = [...projectGroups]
    .map(([key, group]) => buildProjectRow(key, group))
    .sort((a, b) => compareByUsage(a, b) || compareByName(a.projectName, b.projectName))
  const requests = recentRequests(retained, requestsLimit)
  return { model, sources, projects, requests, requestsTruncated: requests.length < retained.length, requestsTotal: retained.length }
}

/** 会话/需求聚合行预算：只截断展示行，三桶与汇总恒为全量口径；未归属会话桶恒保留不被挤出。 */
export const SESSION_ROW_LIMIT = 200
export const REQUIREMENT_ROW_LIMIT = 200

/** 会话身份恒为 source+sessionId；sessionId 缺失归入 unassigned 单列桶，绝不按标题合并同名会话。 */
export function sessionKeyOf(event: Pick<UsageEvent, 'source' | 'sessionId'>): string {
  return event.sessionId ? event.source + ':' + event.sessionId : 'unassigned'
}

/** 会话聚合：全量事件按会话身份分组，总量/费用分列/未知标记均基于组内全部事件，不受明细截断影响。
 * requirementContext 仅在需求筛选且提供关联时传入：组内事件按当前需求拆独占/共享（部分和，相加=会话总量）。 */
export function buildSessionRows(
  events: UsageEvent[], grandTotalTokens: number, limit = SESSION_ROW_LIMIT,
  requirementContext?: { requirementId: string; map: Map<string, Set<string>> }
): { rows: DashboardSessionRow[]; total: number; truncated: boolean } {
  const groups = groupBy(events, sessionKeyOf)
  const rows: DashboardSessionRow[] = [...groups].map(([key, group]) => {
    const totals = emptyTotals()
    const cost = emptyCost()
    const projectKeys = new Set<string>()
    const models = new Set<string>()
    const branches = new Set<string>()
    let title: string | null = null
    let titleTs = -Infinity
    let first = Infinity
    let last = -Infinity
    const splitExcl = emptyTotals()
    const splitShared = emptyTotals()
    let splitExclCount = 0
    let splitSharedCount = 0
    for (const ev of group) {
      addEvent(totals, ev)
      const { cost: c, kind } = eventCostWithKind(ev)
      addCost(cost, c, kind)
      projectKeys.add(projectKeyOf(ev))
      models.add(ev.model ?? UNKNOWN_MODEL)
      if (ev.gitBranch) branches.add(ev.gitBranch)
      // 标题取最新一条非空值；同名会话仍按身份分行，标题仅作展示。
      if (ev.sessionTitle && ev.timestampMs >= titleTs) {
        title = ev.sessionTitle
        titleTs = ev.timestampMs
      }
      if (ev.timestampMs < first) first = ev.timestampMs
      if (ev.timestampMs > last) last = ev.timestampMs
      if (requirementContext) {
        const rids = matchedReqIdsOf(ev, requirementContext.map)
        if (rids.length === 1 && rids[0] === requirementContext.requirementId) {
          addEvent(splitExcl, ev)
          splitExclCount += 1
        } else if (rids.length > 1 && rids.includes(requirementContext.requirementId)) {
          addEvent(splitShared, ev)
          splitSharedCount += 1
        }
      }
    }
    const unassigned = key === 'unassigned'
    const row: DashboardSessionRow = {
      sessionKey: key,
      source: unassigned ? null : group[0].source,
      sessionId: unassigned ? null : group[0].sessionId,
      sessionTitle: title,
      projectKeys: [...projectKeys].sort(),
      models: [...models].sort(),
      gitBranches: [...branches].sort(),
      ...totals,
      sharePercent: percent(totals.totalTokens, grandTotalTokens),
      costUsd: groupCostUsd(cost),
      pricedEventCount: cost.pricedEventCount,
      unpricedEventCount: cost.unpricedEventCount,
      ...costSplitOf(cost),
      firstUsedAt: first,
      lastUsedAt: last,
      eventCount: group.length,
      unsupportedMetrics: unsupportedMetricsOf(group)
    }
    if (requirementContext) {
      row.requirementSplit = {
        exclusive: { ...splitExcl, eventCount: splitExclCount },
        shared: { ...splitShared, eventCount: splitSharedCount }
      }
    }
    return row
  })
  const assigned = rows.filter(r => r.sessionKey !== 'unassigned').sort((a, b) => compareByUsage(a, b) || compareByName(a.sessionKey, b.sessionKey))
  const unassignedRow = rows.find(r => r.sessionKey === 'unassigned') || null
  const ordered = unassignedRow ? [...assigned, unassignedRow] : assigned
  const truncated = ordered.length > limit
  const kept = truncated
    ? [...ordered.slice(0, limit - (unassignedRow ? 1 : 0)), ...(unassignedRow ? [unassignedRow] : [])]
    : ordered
  return { rows: kept, total: ordered.length, truncated }
}

/** 需求关联索引：路径+分支精确键 → 需求号集合。一键多需求即跨需求共享，绝不拆分事件金额。 */
export function requirementLinkMap(links: RequirementLink[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const link of links) {
    if (!link.reqId || !link.projectPath || !link.gitBranch) continue
    const key = link.projectPath + '\u0000' + link.gitBranch
    let set = map.get(key)
    if (!set) map.set(key, set = new Set())
    set.add(link.reqId)
  }
  return map
}

/** 事件命中的需求号（升序去重）。无路径或无分支的事件永不命中——汇总行与无分支来源诚实归入未归属。 */
export function matchedReqIdsOf(event: UsageEvent, map: Map<string, Set<string>>): string[] {
  if (!event.projectPath || !event.gitBranch) return []
  const set = map.get(event.projectPath + '\u0000' + event.gitBranch)
  return set ? [...set].sort() : []
}

/** 需求筛选：保留命中该需求的事件（含与其他需求共享的事件，共享部分在行内单列标记）。 */
export function filterByRequirement(events: UsageEvent[], requirementId: string | null | undefined, links: RequirementLink[]): UsageEvent[] {
  if (!requirementId) return events
  const map = requirementLinkMap(links)
  return events.filter(ev => matchedReqIdsOf(ev, map).includes(requirementId))
}

interface ReqBucket {
  totals: TokenTotals
  cost: CostTally
  eventCount: number
  sessions: Set<string>
  sources: Set<AgentSource>
  events: UsageEvent[]
  firstUsedAt: number | null
  lastUsedAt: number | null
}

function newReqBucket(): ReqBucket {
  return { totals: emptyTotals(), cost: emptyCost(), eventCount: 0, sessions: new Set(), sources: new Set(), events: [], firstUsedAt: null, lastUsedAt: null }
}

function addToReqBucket(bucket: ReqBucket, ev: UsageEvent): void {
  addEvent(bucket.totals, ev)
  const { cost, kind } = eventCostWithKind(ev)
  addCost(bucket.cost, cost, kind)
  bucket.eventCount += 1
  // 未归属会话（sessionId 缺失）不计入会话数，避免把汇总桶冒充一个会话。
  if (ev.sessionId) bucket.sessions.add(sessionKeyOf(ev))
  bucket.sources.add(ev.source)
  bucket.events.push(ev)
  bucket.firstUsedAt = bucket.firstUsedAt === null ? ev.timestampMs : Math.min(bucket.firstUsedAt, ev.timestampMs)
  bucket.lastUsedAt = bucket.lastUsedAt === null ? ev.timestampMs : Math.max(bucket.lastUsedAt, ev.timestampMs)
}

function finalizeReqBucket(bucket: ReqBucket): RequirementTotals {
  return {
    ...bucket.totals,
    eventCount: bucket.eventCount,
    sessionCount: bucket.sessions.size,
    costUsd: groupCostUsd(bucket.cost),
    pricedEventCount: bucket.cost.pricedEventCount,
    unpricedEventCount: bucket.cost.unpricedEventCount,
    ...costSplitOf(bucket.cost)
  }
}

/**
 * 需求对账三桶：每条事件按命中需求数恰好落入一桶——0 个→未归属，1 个→该需求独占，≥2 个→共享（全局只计一次）。
 * 不变量：独占合计 + 共享合计 + 未归属合计 == 传入事件（当前筛选、需求筛选前）的来源去重总量。
 * 需求行的共享重叠在多个需求行重复展示仅为提示，全局对账以三桶为准，绝不把共享重复计入总量。
 */
export function buildRequirementReconciliation(
  events: UsageEvent[], links: RequirementLink[], limit = REQUIREMENT_ROW_LIMIT
): RequirementReconciliation {
  const map = requirementLinkMap(links)
  const globalExclusive = newReqBucket()
  const globalShared = newReqBucket()
  const globalUnattributed = newReqBucket()
  const rowAll = new Map<string, ReqBucket>()
  const rowExclusive = new Map<string, ReqBucket>()
  const rowShared = new Map<string, ReqBucket>()
  const bucketOf = (m: Map<string, ReqBucket>, rid: string) => {
    let b = m.get(rid)
    if (!b) m.set(rid, b = newReqBucket())
    return b
  }
  let basisTotalTokens = 0
  let basisRequestCount = 0
  for (const ev of events) {
    basisTotalTokens += eventTotalTokens(ev)
    basisRequestCount += ev.requestCount
    const rids = matchedReqIdsOf(ev, map)
    if (rids.length === 0) {
      addToReqBucket(globalUnattributed, ev)
      continue
    }
    if (rids.length === 1) {
      addToReqBucket(globalExclusive, ev)
      addToReqBucket(bucketOf(rowAll, rids[0]), ev)
      addToReqBucket(bucketOf(rowExclusive, rids[0]), ev)
    } else {
      addToReqBucket(globalShared, ev)
      for (const rid of rids) {
        addToReqBucket(bucketOf(rowAll, rid), ev)
        addToReqBucket(bucketOf(rowShared, rid), ev)
      }
    }
  }
  const rows: DashboardRequirementRow[] = [...rowAll].map(([rid, all]) => ({
    reqId: rid,
    exclusive: finalizeReqBucket(rowExclusive.get(rid) ?? newReqBucket()),
    sharedOverlap: finalizeReqBucket(rowShared.get(rid) ?? newReqBucket()),
    sources: ALL_SOURCES.filter(s => all.sources.has(s)),
    firstUsedAt: all.firstUsedAt,
    lastUsedAt: all.lastUsedAt,
    unsupportedMetrics: unsupportedMetricsOf(all.events)
  })).sort((a, b) => {
    const wa = a.exclusive.totalTokens + a.sharedOverlap.totalTokens
    const wb = b.exclusive.totalTokens + b.sharedOverlap.totalTokens
    return wb - wa || compareByName(a.reqId, b.reqId)
  })
  const exclusive = finalizeReqBucket(globalExclusive)
  const shared = finalizeReqBucket(globalShared)
  const unattributed = finalizeReqBucket(globalUnattributed)
  const invariantHolds =
    exclusive.totalTokens + shared.totalTokens + unattributed.totalTokens === basisTotalTokens &&
    exclusive.requestCount + shared.requestCount + unattributed.requestCount === basisRequestCount
  return {
    rows: rows.slice(0, limit),
    rowsTotal: rows.length,
    rowsTruncated: rows.length > limit,
    exclusive,
    shared,
    unattributed,
    basisTotalTokens,
    basisRequestCount,
    invariantHolds,
    linksProvided: links.length > 0
  }
}

/**
 * 构建看板：先全量去重，再按范围（本地半开区间）、来源（空列表=全部六类）、模型关键词
 * （规范化名或原始变体，大小写不敏感）与选定日期筛选；汇总总量恒等于保留模型行之和。
 * 汇总费用只累计已计价事件并单列未计价数；来源状态由事件推导，文件读取细节由 Worker 补充。
 * options.requestsLimit 限制请求明细条数（按时间倒序保留最新），截断时保留匹配总数供面板明示；
 * 汇总与分组行始终基于全部命中事件，绝不受明细截断影响。
 */
export function buildDashboard(
  events: UsageEvent[],
  filter: UsageFilter,
  nowMs: number,
  options: { requestsLimit?: number; hourly?: boolean } = {}
): UsageDashboard {
  // 1. 去重必须先于筛选与求和，重叠记录不进入任何总量；筛选口径与详情下钻共用 filterEvents。
  const deduped = dedupeUsageEvents(events)
  const counts = new Map<AgentSource, number>()
  for (const event of deduped.events) counts.set(event.source, (counts.get(event.source) ?? 0) + 1)
  const statuses: SourceStatus[] = ALL_SOURCES.map(source => {
    const eventCount = counts.get(source) ?? 0
    const duplicateCount = deduped.duplicatesBySource[source] ?? 0
    const state = eventCount === 0 ? 'missing' : duplicateCount > 0 ? 'duplicate-detected' : 'loaded'
    return { source, state, filesRead: 0, eventCount, duplicateCount, lastSuccessfulReadMs: null, errorMessage: null }
  })
  return aggregateMatched(filterUniqueEvents(deduped.events, filter, nowMs), filter, nowMs, statuses, options)
}

/** 汇总已去重并筛选的事件。Worker 和网页从同一份结果计算日期、详情与分布。 */
export function aggregateMatched(
  retained: UsageEvent[], filter: UsageFilter, nowMs: number, sourceStatuses: SourceStatus[],
  options: { requestsLimit?: number; hourly?: boolean } = {}
): UsageDashboard {
  // 1. 每条事件只估价一次，按原始顺序同步累计全局、模型和来源费用。
  const summaryTotals = emptyTotals()
  const summaryCost = emptyCost()
  const modelCosts = new Map<string, CostTally>()
  const sourceCosts = new Map<string, CostTally>()
  const addGroupCost = (map: Map<string, CostTally>, key: string, cost: number | null, kind: CostKind) => {
    let tally = map.get(key)
    if (!tally) map.set(key, tally = emptyCost())
    addCost(tally, cost, kind)
  }
  const hourlyTokens = options.hourly && (filter.range === 'today' || filter.selectedDate !== null)
    ? Array<number>(24).fill(0) : undefined
  for (const event of retained) {
    addEvent(summaryTotals, event)
    const { cost, kind } = eventCostWithKind(event)
    addCost(summaryCost, cost, kind)
    addGroupCost(modelCosts, event.model ?? UNKNOWN_MODEL, cost, kind)
    addGroupCost(sourceCosts, event.source, cost, kind)
    // 来源的日汇总可能用中午或会话结束时间占位，不能用它推断小时峰值。
    if (hourlyTokens && event.dataKind === 'detail') {
      hourlyTokens[new Date(event.timestampMs).getHours()] += eventTotalTokens(event)
    }
  }
  const modelGroups = groupBy(retained, (event) => event.model ?? UNKNOWN_MODEL)
  const sourceGroups = groupBy(retained, (event) => event.source)
  const projectGroups = groupBy(retained, projectKeyOf)

  // 2. 模型行按 totalTokens、requestCount、名称排序；其余维度按用量排序。
  const models = [...modelGroups]
    .map(([model, group]) => buildModelRow(model, group, summaryTotals.totalTokens, modelCosts.get(model)!))
    .sort((a, b) => compareByUsage(a, b) || compareByName(a.model, b.model))
  const sourceRows = [...sourceGroups]
    .map(([source, group]) => buildSourceRow(source as AgentSource, group, summaryTotals.totalTokens, sourceCosts.get(source)))
    .sort((a, b) => compareByUsage(a, b) || ALL_SOURCES.indexOf(a.source) - ALL_SOURCES.indexOf(b.source))
  const projects = [...projectGroups]
    .map(([key, group]) => buildProjectRow(key, group))
    .sort((a, b) => compareByUsage(a, b) || compareByName(a.projectName, b.projectName))
  const days = dayRowsOf(retained)

  // 3. 请求明细按时间倒序，原样保留 rawModel 与 model（含 null）；费用字段按汇总口径解析（reported 保留、估算补齐、未计价为 null）。
  // requestsLimit 只截断明细列表（宿主响应大小预算），汇总与分组行不受影响；截断状态显式返回，绝不静默丢失。
  const requests = recentRequests(retained, options.requestsLimit)
  const requestsTruncated = requests.length < retained.length

  return {
    generatedAt: nowMs,
    filter: { range: filter.range, sources: filter.sources.length > 0 ? [...filter.sources] : [...ALL_SOURCES], modelQuery: filter.modelQuery, selectedDate: filter.selectedDate, sessionKey: filter.sessionKey ?? null, requirementId: filter.requirementId ?? null },
    summary: {
      ...summaryTotals,
      activeModelCount: models.length,
      cacheHitPercent: percent(summaryTotals.cachedInputTokens, summaryTotals.inputTokens),
      costUsd: summaryCost.pricedEventCount > 0 ? summaryCost.pricedSumUsd : null,
      pricedEventCount: summaryCost.pricedEventCount,
      unpricedEventCount: summaryCost.unpricedEventCount,
      ...costSplitOf(summaryCost)
    },
    models,
    sources: sourceRows,
    projects,
    days,
    ...(hourlyTokens ? { hourlyTokens } : {}),
    requests,
    requestsTruncated,
    requestsTotal: retained.length,
    sourceStatuses: sourceStatuses.map(status => ({ ...status }))
  }
}

const RANGE_VALUES: readonly UsageRange[] = ['today', 'week', '7d', '30d', 'all']
/** 两端缺省范围为本地今天。 */
export function defaultFilter(): UsageFilter {
  return { range: 'today', sources: [], modelQuery: '', selectedDate: null, sessionKey: null, requirementId: null }
}

/** 会话筛选键归一化：来源必须已知、sessionId 非空且 ≤256；非法回退 null（不过滤），绝不静默匹配错误会话。 */
function normalizeSessionKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const idx = raw.indexOf(':')
  if (idx <= 0) return null
  const source = raw.slice(0, idx)
  const sessionId = raw.slice(idx + 1)
  if (!ALL_SOURCES.includes(source as AgentSource) || !sessionId || sessionId.length > 256) return null
  return source + ':' + sessionId
}

/** 请求 filter 归一化：非法枚举回退默认值；未知来源剔除；selectedDate 仅接受本地日期键。 */
export function normalizeFilter(partial?: Partial<UsageFilter> | null): UsageFilter {
  const base = defaultFilter()
  if (!partial || typeof partial !== 'object') return base
  const range = RANGE_VALUES.includes(partial.range as UsageRange) ? (partial.range as UsageRange) : base.range
  const sources = Array.isArray(partial.sources)
    ? ALL_SOURCES.filter((source) => (partial.sources as unknown[]).includes(source))
    : base.sources
  const modelQuery = typeof partial.modelQuery === 'string' ? partial.modelQuery : base.modelQuery
  const selectedDate =
    typeof partial.selectedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(partial.selectedDate)
      ? partial.selectedDate
      : null
  const sessionKey = normalizeSessionKey(partial.sessionKey)
  const requirementId =
    typeof partial.requirementId === 'string' && partial.requirementId.trim().length > 0 && partial.requirementId.trim().length <= 32
      ? partial.requirementId.trim()
      : null
  return { range, sources, modelQuery, selectedDate, sessionKey, requirementId }
}

