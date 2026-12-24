// 洞察视图从单个已提交批次计算，保留场景、工作区及跨日对比，不经过面板的传输裁剪。
import { aggregateMatched, buildRequirementReconciliation, buildSessionRows, dayRowsOf, dedupeUsageEvents, filterByRequirement, filterUniqueEvents, matchedModelDetail, matchedReqIdsOf, normalizeFilter, projectKeyOf, requirementLinkMap, SESSION_ROW_LIMIT } from './aggregate.ts'
import { SOURCE_CAPABILITIES, AGGREGATE_UNSUPPORTED, SOURCE_LABELS, eventTotalTokens, type DashboardDayRow, type DashboardProjectRow, type HeatmapCell, type HeatmapData, type HeatmapDailyHoursRow, type HeatmapDayCell, type RequirementLink, type UsageEvent, type UsageFilter, type UsageRange } from './protocol.ts'
import type { AllSourcesResult } from './sources/index.ts'
import { toLocalDateKey } from './date-range.ts'

// 共享 Worker 的后台扫描与独立网页的缓存期限使用同一默认值，手动刷新不受此限制。
export const USAGE_INTERVAL_MS = 30_000

/** 仅内部进程使用。请求不允许指定来源目录、扫描配置或可执行命令。 */
export interface InsightsRequest {
  action?: string
  filter?: Partial<UsageFilter> & { scope?: string }
  detailModel?: string | null
  detailProject?: string | null
  requestsLimit?: number
  /** 需求→(仓库路径,分支) 精确关联，由控制台侧从分支需求号与交接卡构建后传入；
   * 引擎只做只读匹配聚合，不自行发现仓库、不据相似性归因。 */
  requirementLinks?: unknown
}

/** 关联入参消毒：仅接受三字段非空字符串，长度与条数设上限，去重后交给纯聚合。非法条目丢弃不报错。 */
export function sanitizeRequirementLinks(raw: unknown): RequirementLink[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: RequirementLink[] = []
  for (const item of raw.slice(0, 4096)) {
    if (!item || typeof item !== 'object') continue
    const { reqId, projectPath, gitBranch } = item as Record<string, unknown>
    if (typeof reqId !== 'string' || typeof projectPath !== 'string' || typeof gitBranch !== 'string') continue
    if (!reqId || reqId.length > 32 || !projectPath || projectPath.length > 1024 || !gitBranch || gitBranch.length > 256) continue
    const key = reqId + '\u0000' + projectPath + '\u0000' + gitBranch
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ reqId, projectPath, gitBranch })
  }
  return out
}

export interface UsageBatch extends AllSourcesResult {
  revision: string
  lastRefreshMs: number
  scanMs: number
}

/** 按工作区路径语义分类：区分真实研发代码仓、后台自动化 Bot 与无项目上下文的通用会话。 */
function classifyWorkspace(projectPath: string | null, projectName: string | null, homeDir: string) {
  const normHome = String(homeDir || '').replace(/\\/g, '/').replace(/\/+$/, '')
  const normPath = String(projectPath || '').replace(/\\/g, '/').replace(/\/+$/, '')
  const name = String(projectName || '').trim()
  if (normPath.includes('/.orca/bots/') || /\/bots\/[^/]+$/.test(normPath)) {
    return 'bot'
  }
  if (
    !normPath ||
    name === '' ||
    name === 'unknown' ||
    (normHome && normPath === normHome) ||
    (normHome && normPath.startsWith(normHome + '/Documents/Codex')) ||
    normPath.startsWith('/tmp') ||
    normPath.startsWith('/private/tmp') ||
    normPath.startsWith('/var/folders')
  ) {
    return 'general'
  }
  return 'coding'
}


/** 同一筛选下，场景占比分母始终是所有工作区。 */
function computeScopeBreakdown(events: UsageEvent[], home: string) {
  const out = {
    all: { tokens: 0, requests: 0 },
    coding: { tokens: 0, requests: 0 },
    bot: { tokens: 0, requests: 0 },
    general: { tokens: 0, requests: 0 }
  }
  for (const ev of events) {
    const cat = classifyWorkspace(ev.projectPath, ev.projectName, home)
    const tok = eventTotalTokens(ev)
    out.all.tokens += tok
    out.all.requests += ev.requestCount
    out[cat].tokens += tok
    out[cat].requests += ev.requestCount
  }
  return out
}

/** 补充网页项目跳转所需的分类与稳定标识。 */
function annotateProjectCategories(projects: DashboardProjectRow[], home: string) {
  return (projects || []).map((p) => ({
    ...p,
    key: projectKeyOf(p),
    category: classifyWorkspace(p.projectPath, p.projectName, home)
  }))
}

/** 网页、侧栏和冻结分页共享工作场景口径。 */
export function normalizeScope(raw: unknown) {
  return raw === 'coding' || raw === 'bot' || raw === 'general' ? raw : 'all'
}

/** 仅在创建首页快照时过滤，后续翻页不再依赖变化中的来源数据。 */
export function scopeEvents(events: UsageEvent[], scope: ReturnType<typeof normalizeScope>, home: string) {
  return scope === 'all' ? events : events.filter(ev => classifyWorkspace(ev.projectPath, ev.projectName, home) === scope)
}

/**
 * 按本地 24 小时整点收口聚合分时分布（[HH:00, HH+1:00) 归口至右端点 HH+1 刻度，如 16:00–17:00 计入 17 点）。
 * 若 targetDate 为今天，额外标记当前进行中小时 isCurrent 与尚未到达的未来小时 isFuture，避免前端拖出假 0 曲线。
 */
function buildHourlyView(dayEvents: UsageEvent[], targetDate: string, rangeDays: DashboardDayRow[], isTodayOnly: boolean, nowMs: number) {
  const refNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const todayKey = toLocalDateKey(refNowMs)
  const isToday = targetDate === todayKey
  const currentHourIdx = isToday ? new Date(refNowMs).getHours() : -1

  const hours = Array.from({ length: 24 }, (_, hour) => {
    const startH = String(hour).padStart(2, '0') + ':00'
    const endHour = hour + 1
    const tickLabel = String(endHour).padStart(2, '0')
    const endH = tickLabel + ':00'
    return {
      hour,
      endHour,
      tickLabel,
      label: startH + '–' + endH,
      isCurrent: isToday && hour === currentHourIdx,
      isFuture: isToday && hour > currentHourIdx,
      totalTokens: 0,
      requestCount: 0,
      pricedCostUsd: 0,
      pricedEventCount: 0,
      unpricedEventCount: 0,
      byModel: new Map<string, number>()
    }
  })

  let totalTokens = 0
  let requestCount = 0
  let unassignedTokens = 0
  for (const ev of dayEvents) {
    // 汇总行时间是占位值，分时图只统计有实际发生时刻的明细。
    if (ev.dataKind !== 'detail') {
      unassignedTokens += eventTotalTokens(ev)
      continue
    }
    const h = new Date(ev.timestampMs).getHours()
    const slot = hours[h]
    if (!slot) continue
    const tok = eventTotalTokens(ev)
    const req = ev.requestCount
    slot.totalTokens += tok
    slot.requestCount += req
    if (ev.costUsd != null) {
      slot.pricedCostUsd += ev.costUsd
      slot.pricedEventCount += 1
    } else {
      slot.unpricedEventCount += 1
    }
    totalTokens += tok
    requestCount += req
    const m = ev.model || 'unknown'
    slot.byModel.set(m, (slot.byModel.get(m) || 0) + tok)
  }

  let peakHour: { hour: number; endHour: number; tickLabel: string; label: string; totalTokens: number; requestCount: number } | null = null
  const outHours = hours.map((slot) => {
    const models = [...slot.byModel]
      .map(([model, tok]) => ({ model, totalTokens: tok }))
      .sort((a, b) => b.totalTokens - a.totalTokens)
    const item = {
      hour: slot.hour,
      endHour: slot.endHour,
      tickLabel: slot.tickLabel,
      label: slot.label,
      isCurrent: slot.isCurrent,
      isFuture: slot.isFuture,
      totalTokens: slot.totalTokens,
      requestCount: slot.requestCount,
      costUsd: slot.pricedEventCount > 0 ? Math.round(slot.pricedCostUsd * 10000) / 10000 : null,
      unpricedEventCount: slot.unpricedEventCount,
      models
    }
    if (slot.totalTokens > 0 && (!peakHour || slot.totalTokens > peakHour.totalTokens)) {
      peakHour = {
        hour: slot.hour,
        endHour: slot.endHour,
        tickLabel: slot.tickLabel,
        label: slot.label,
        totalTokens: slot.totalTokens,
        requestCount: slot.requestCount
      }
    }
    return item
  })

  let shareOfRangePercent = null
  let vsDailyAvgPercent = null
  if (!isTodayOnly && Array.isArray(rangeDays) && rangeDays.length > 0) {
    // 周期和日均都包含仅有日汇总的用量。比较时还原日总量，分时曲线和峰值仍只取明细。
    const dayTotal = totalTokens + unassignedTokens
    const rangeTotal = rangeDays.reduce((sum, d) => sum + (d.totalTokens || 0), 0)
    const avgDaily = rangeTotal / rangeDays.length
    if (rangeTotal > 0) {
      shareOfRangePercent = Math.round((dayTotal / rangeTotal) * 1000) / 10
    }
    if (avgDaily > 0) {
      vsDailyAvgPercent = Math.round(((dayTotal - avgDaily) / avgDaily) * 1000) / 10
    }
  }

  return {
    date: targetDate,
    unassignedTokens,
    isToday,
    isTodayOnly,
    currentHour: isToday ? currentHourIdx : null,
    totalTokens,
    requestCount,
    shareOfRangePercent,
    vsDailyAvgPercent,
    peakHour,
    hours: outHours
  }
}

/** 工作区详情下钻：聚合指定工作区的模型构成、来源分布、Git 分支排行与逐笔请求。 */
function buildProjectDetail(filtered: UsageEvent[], filter: UsageFilter, projectKey: string, nowMs: number, requestsLimit: number, home: string) {
  const matched = filtered.filter(
    (ev) => projectKeyOf(ev) === projectKey
  )
  if (matched.length === 0) return null

  const dash = aggregateMatched(matched, filter, nowMs, [], { requestsLimit })
  const firstWithPath = matched.find((e) => e.projectPath)
  const firstWithName = matched.find((e) => e.projectName)
  const projectPath = firstWithPath ? firstWithPath.projectPath : null
  const fallbackName =
    projectKey === 'unknown'
      ? 'unknown'
      : projectKey.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'unknown'
  const projectName = firstWithName ? firstWithName.projectName : fallbackName

  const branchMap = new Map<string, { branch: string; totalTokens: number; requestCount: number; lastUsedAt: number }>()
  for (const ev of matched) {
    const br = ev.gitBranch || '（未记录分支）'
    const tok = eventTotalTokens(ev)
    const req = ev.requestCount
    const prev = branchMap.get(br)
    if (prev) {
      prev.totalTokens += tok
      prev.requestCount += req
      if (ev.timestampMs > prev.lastUsedAt) prev.lastUsedAt = ev.timestampMs
    } else {
      branchMap.set(br, { branch: br, totalTokens: tok, requestCount: req, lastUsedAt: ev.timestampMs })
    }
  }
  const grandTok = Math.max(1, dash.summary.totalTokens || 1)
  const branches = [...branchMap.values()]
    .map((b) => ({
      ...b,
      sharePercent: Math.round((b.totalTokens / grandTok) * 1000) / 10
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount)

  return {
    key: projectKey,
    projectName,
    projectPath,
    category: classifyWorkspace(projectPath, projectName, home),
    summary: dash.summary,
    models: dash.models,
    sources: dash.sources,
    branches,
    requests: dash.requests,
    requestsTotal: dash.requestsTotal,
    requestsTruncated: dash.requestsTruncated
  }
}

/** 汇总当前筛选范围的热力图数据（按日 + 短周期每日×24h + 7×24 星期作息矩阵）。
 * 小时矩阵严格只统计 detail 明细行，非明细汇总行计入 unassignedHourlyTokens，避免假时间戳扭曲作息分布。 */
function buildHeatmap(rangeEvents: UsageEvent[], rangeKind: UsageRange, nowMs: number): HeatmapData {
  const refNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const nowDate = new Date(refNowMs)
  const todayKey = toLocalDateKey(refNowMs)
  const currentHour = nowDate.getHours()

  type Bucket = { totalTokens: number; requestCount: number; pricedCostUsd: number; pricedEventCount: number; unpricedEventCount: number }
  const emptyBucket = (): Bucket => ({ totalTokens: 0, requestCount: 0, pricedCostUsd: 0, pricedEventCount: 0, unpricedEventCount: 0 })
  const addBucket = (b: Bucket, ev: UsageEvent, tok: number) => {
    b.totalTokens += tok
    b.requestCount += ev.requestCount
    if (ev.costUsd != null) {
      b.pricedCostUsd += ev.costUsd
      b.pricedEventCount += 1
    } else {
      b.unpricedEventCount += 1
    }
  }
  const toCell = (b: Bucket): HeatmapCell => ({
    totalTokens: b.totalTokens,
    requestCount: b.requestCount,
    costUsd: b.pricedEventCount > 0 ? Math.round(b.pricedCostUsd * 10000) / 10000 : null,
    unpricedEventCount: b.unpricedEventCount
  })

  // 1. 预置短周期每日×24h 骨架（today=1行, week=周一~周日 7行, 7d=近7天 7行），长周期为 null 节省传输体积
  const dailyHourMap = new Map<string, Bucket[]>()
  const dailyHourOrder: string[] = []
  if (rangeKind === 'today' || rangeKind === 'week' || rangeKind === '7d') {
    const startOffset = rangeKind === 'today' ? 0 : rangeKind === 'week' ? -((nowDate.getDay() + 6) % 7) : -6
    const rowCount = rangeKind === 'today' ? 1 : 7
    for (let i = 0; i < rowCount; i++) {
      const key = toLocalDateKey(new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + startOffset + i).getTime())
      dailyHourOrder.push(key)
      dailyHourMap.set(key, Array.from({ length: 24 }, emptyBucket))
    }
  }

  // 2. 单遍扫描事件填充按日、每日×24h 与 7×24 星期矩阵
  const daysMap = new Map<string, Bucket>()
  const weekdayBuckets: Bucket[][] = Array.from({ length: 7 }, () => Array.from({ length: 24 }, emptyBucket))
  let unassignedHourlyTokens = 0

  for (const ev of rangeEvents) {
    const tok = eventTotalTokens(ev)
    const d = new Date(ev.timestampMs)
    const dateKey = toLocalDateKey(ev.timestampMs)
    let dayBucket = daysMap.get(dateKey)
    if (!dayBucket) {
      dayBucket = emptyBucket()
      daysMap.set(dateKey, dayBucket)
    }
    addBucket(dayBucket, ev, tok)

    if (ev.dataKind !== 'detail') {
      unassignedHourlyTokens += tok
      continue
    }
    const hour = d.getHours()
    const dow = (d.getDay() + 6) % 7
    addBucket(weekdayBuckets[dow][hour], ev, tok)
    const row = dailyHourMap.get(dateKey)
    if (row) addBucket(row[hour], ev, tok)
  }

  const days: HeatmapDayCell[] = [...daysMap.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([date, b]) => ({ date, ...toCell(b) }))

  const dailyHours: HeatmapDailyHoursRow[] | null = dailyHourOrder.length
    ? dailyHourOrder.map((date) => ({ date, hours: dailyHourMap.get(date)!.map(toCell) }))
    : null

  return {
    todayKey,
    currentHour,
    days,
    dailyHours,
    weekdayHours: weekdayBuckets.map((row) => row.map(toCell)),
    unassignedHourlyTokens
  }
}

/** 网页请求上限与旧桥接一致。 */
function normalizeLimit(raw: unknown) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 300
  return Math.max(10, Math.min(1000, Math.floor(n)))
}


/** 在一次调用中固定事件、时间和版本。显示错误时仍保留上一批成功的完整数据。 */
export function buildInsights(batch: UsageBatch, req: InsightsRequest, home: string, nowMs: number, refreshError: string | null, summaryOnly = false) {
  const raw = req.filter
  const scope = normalizeScope(raw?.scope)
  const filter = normalizeFilter(raw)
  const links = sanitizeRequirementLinks(req.requirementLinks)
  const requestsLimit = summaryOnly ? 0 : normalizeLimit(req.requestsLimit)
  // 先在所有场景中裁定同一请求的胜出记录，日期条、分时、详情共用同一批事件。
  const unique = dedupeUsageEvents(batch.events).events
  const range = filterUniqueEvents(unique, filter.selectedDate ? { ...filter, selectedDate: null } : filter, nowMs)
  const all = filter.selectedDate ? range.filter(e => toLocalDateKey(e.timestampMs) === filter.selectedDate) : range
  const scoped = scopeEvents(all, scope, home)
  // 1. 需求对账基准 = 当前筛选（含会话筛选、不含需求筛选）+ 场景过滤后的全量事件；
  //    三桶恒为全量口径，绝不从有上限的明细页推算。需求筛选只缩小看板，不改对账基准。
  const requirements = buildRequirementReconciliation(scoped, links)
  const filtered = filterByRequirement(scoped, filter.requirementId, links)
  const dashboard = aggregateMatched(filtered, filter, nowMs, batch.statuses, { requestsLimit })
  dashboard.projects = annotateProjectCategories(dashboard.projects, home)
  // 2. 会话总量行基于筛选后全量事件；单次请求明细仍走 dashboard.requests 的显式截断口径。
  // 需求筛选下附带会话级独占/共享拆分与逐请求归属标注（仅展示层，写回浅拷贝，不参与聚合）。
  const reqMap = links.length ? requirementLinkMap(links) : null
  const sessions = buildSessionRows(filtered, dashboard.summary.totalTokens, SESSION_ROW_LIMIT,
    filter.requirementId && reqMap ? { requirementId: filter.requirementId, map: reqMap } : undefined)
  // 逐请求归属标注：请求明细子页与模型/工作区详情页同一口径（仅展示层，写回浅拷贝，不参与聚合）。
  const annotateAttribution = (requests: UsageEvent[]) => {
    if (!reqMap) return
    for (const ev of requests) {
      const rids = matchedReqIdsOf(ev, reqMap)
      ev.requirementAttribution = {
        reqIds: rids,
        kind: rids.length === 0 ? 'unattributed' : rids.length === 1 ? 'exclusive' : 'shared'
      }
    }
  }
  annotateAttribution(dashboard.requests)
  // 网页保留完整周期的日期条与热力图，单日指标与分时仅使用选中日。
  // 日期条、热力图与顶部场景 KPI 同受需求筛选约束：聚焦单日不得跳回全局未筛选总量（对账基准仍为筛选前全量）。
  const rangeFiltered = filter.selectedDate
    ? filterByRequirement(scopeEvents(range, scope, home), filter.requirementId, links)
    : filtered
  if (filter.selectedDate) {
    dashboard.days = dayRowsOf(rangeFiltered)
  }
  const heatmap = buildHeatmap(rangeFiltered, filter.range, nowMs)
  const hourlyView = filter.range === 'today' || filter.selectedDate
    ? buildHourlyView(filtered, filter.selectedDate || toLocalDateKey(nowMs), dashboard.days,
      filter.range === 'today' && !filter.selectedDate, nowMs)
    : null
  const model = typeof req.detailModel === 'string' ? req.detailModel.trim().slice(0, 200) : ''
  const project = typeof req.detailProject === 'string' ? req.detailProject.trim().slice(0, 400) : ''
  const modelDetail = model ? matchedModelDetail(filtered, model, requestsLimit) : null
  if (modelDetail) {
    modelDetail.projects = annotateProjectCategories(modelDetail.projects, home)
    annotateAttribution(modelDetail.requests)
  }
  const projectDetail = project ? buildProjectDetail(filtered, filter, project, nowMs, requestsLimit, home) : null
  if (projectDetail) annotateAttribution(projectDetail.requests)
  // 分页模式有意省略明细。只有请求了明细却未能全部返回时才报告截断。
  if (summaryOnly) {
    for (const view of [dashboard, modelDetail, projectDetail]) {
      if (view) view.requestsTruncated = false
    }
  }
  return {
    ok: true, revision: batch.revision, scope,
    scopeBreakdown: computeScopeBreakdown(filterByRequirement(all, filter.requirementId, links), home),
    hourlyView, heatmap, dashboard, modelDetail, projectDetail,
    sessions, requirements, sourceCapabilities: SOURCE_CAPABILITIES, aggregateUnsupported: AGGREGATE_UNSUPPORTED,
    lastSuccessfulRefreshMs: batch.lastRefreshMs, refreshError, scanMs: batch.scanMs,
    totalCachedEvents: batch.events.length, labels: { sources: SOURCE_LABELS }
  }
}
