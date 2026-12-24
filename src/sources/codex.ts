// Codex 只读适配器：解析 ~/.codex/sessions 与 Orca codex-runtime-home 下的会话 JSONL，
// 并在明细缺失时用 Orca Codex 用量快照（orca-codex-usage.json）补充汇总。
// 约束：OpenAI 口径 input_tokens 已含 cached_input_tokens（不二次累加）；output_tokens 已含 reasoning_output_tokens，
// 统一事件需把 reasoning 从 output 中拆出单列，保证看板总量 = input + cacheWrite + output + reasoning 不重复；
// token_usage_record 与 event_msg:token_count 描述同一次调用时按累计 total_tokens 去重；
// 同一会话已有明细时不再输出该会话的快照汇总，日汇总只补充明细未覆盖的（日期+模型）。
import { readUsageSnapshot, sessionReader } from './session-cache.ts'
import path from 'node:path'
import {
  buildUsageEvent,
  dayModelKey,
  detailDedupeKey,
  finalizeResult,
  guardScan,
  listRecentFiles,
  newAccumulator,
  normalizeDayKey,
  normalizeModel,
  nonNegativeInt,
  orcaAppDataRoot,
  parseTimestampMs,
  resolveScanOptions,
  statSafe,
  walkFiles,
  type ScanAccumulator,
  type ScanOptions,
  type SourceScanResult
} from './common.ts'
import { eventTotalTokens, type UsageEvent } from '../protocol.ts'

const SOURCE = 'codex' as const
const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

function sessionRoots(homeDir: string): string[] {
  const appRoot = orcaAppDataRoot(homeDir)
  return [
    path.join(homeDir, '.codex', 'sessions'),
    path.join(appRoot, 'codex-runtime-home', 'home', 'sessions'),
    path.join(appRoot, 'codex-runtime-home', 'sessions')
  ]
}

/** 文件名、会话元数据和快照的 UUID 可能大小写不同。其他标识可能区分大小写。 */
function canonicalSessionId(id: string): string {
  return id.length === 36 && UUID_RE.test(id) ? id.toLowerCase() : id
}

/** 同一会话 UUID 出现在多个根目录时只保留最大/最新的一份；镜像副本是正常运行形态，单独计数不视为重复。 */
function dedupeFiles(files: string[], acc: ScanAccumulator): string[] {
  const best = new Map<string, { file: string; size: number; mtimeMs: number }>()
  const plain: string[] = []
  for (const file of files) {
    const st = statSafe(file)
    if (!st) continue
    const m = path.basename(file).match(UUID_RE)
    if (!m) {
      plain.push(file)
      continue
    }
    const key = m[1].toLowerCase()
    const prev = best.get(key)
    if (!prev) {
      best.set(key, { file, size: st.size, mtimeMs: st.mtimeMs })
      continue
    }
    acc.mirroredFileCount += 1
    if (st.size > prev.size || (st.size === prev.size && st.mtimeMs > prev.mtimeMs)) {
      best.set(key, { file, size: st.size, mtimeMs: st.mtimeMs })
    }
  }
  return [...plain, ...[...best.values()].map((x) => x.file)]
}

const MAX_LINE_BYTES = 8 * 1024 * 1024
const TAIL_GRACE_MS = 10_000

interface CodexState {
  sessionId: string
  cwd: string | null
  branch: string | null
  rawModel: string | null
  seenTotals: Set<number>
  events: UsageEvent[]
  merged: number
}

/** 追加记录可能只包含用量，因此同一会话要延续上下文和已采纳的累计计数。 */
function acceptCodex(state: CodexState, row: Record<string, unknown>): void {
  const payload = (row.payload ?? {}) as Record<string, unknown>
  if (row.type === 'session_meta') {
    const sid = typeof payload.session_id === 'string' ? payload.session_id : typeof payload.id === 'string' ? payload.id : ''
    if (sid) state.sessionId = canonicalSessionId(sid)
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd
    const git = payload.git as Record<string, unknown> | undefined
    if (typeof git?.branch === 'string' && git.branch) state.branch = git.branch
    return
  }
  if (row.type === 'turn_context') {
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd
    if (typeof payload.model === 'string' && payload.model) state.rawModel = payload.model
    return
  }

  let usage: Record<string, unknown> | undefined
  let cumTotal = 0
  if (row.type === 'token_usage_record') {
    usage = payload.usage as Record<string, unknown> | undefined
    const thread = payload.thread_token_usage as Record<string, unknown> | undefined
    cumTotal = nonNegativeInt(thread?.total_tokens)
  } else if (row.type === 'event_msg' && payload.type === 'token_count') {
    const info = payload.info as Record<string, unknown> | undefined
    usage = info?.last_token_usage as Record<string, unknown> | undefined
    const total = info?.total_token_usage as Record<string, unknown> | undefined
    cumTotal = nonNegativeInt(total?.total_tokens)
  }
  if (!usage) return

  const ts = parseTimestampMs(row.timestamp)
  if (!ts) return
  const input = nonNegativeInt(usage.input_tokens)
  const cached = nonNegativeInt(usage.cached_input_tokens)
  const cacheWrite = nonNegativeInt(usage.cache_write_input_tokens)
  const reasoning = nonNegativeInt(usage.reasoning_output_tokens)
  const output = Math.max(0, nonNegativeInt(usage.output_tokens) - reasoning)
  const tokens = { inputTokens: input, cachedInputTokens: cached, cacheWriteTokens: cacheWrite, outputTokens: output, reasoningTokens: reasoning }
  if (eventTotalTokens(tokens) === 0) return

  // 两类记录共享累计 total_tokens。只有可生成明细的记录才能占用去重键，避免坏记录吞掉有效副本。
  if (cumTotal > 0) {
    if (state.seenTotals.has(cumTotal)) {
      state.merged++
      return
    }
    state.seenTotals.add(cumTotal)
  }
  const { sessionId, cwd, branch, rawModel } = state
  const recordId = cumTotal > 0 ? `total-${cumTotal}` : `ts-${ts}`
  state.events.push(
    buildUsageEvent(SOURCE, {
      id: `${SOURCE}:${sessionId}:${recordId}`,
      dedupeKey: detailDedupeKey(SOURCE, sessionId, recordId, tokens),
      model: normalizeModel(rawModel),
      rawModel,
      timestampMs: ts,
      sessionId,
      sessionTitle: null,
      projectPath: cwd,
      projectName: null,
      gitBranch: branch,
      ...tokens,
      requestCount: 1,
      dataKind: 'detail',
      confidence: 'high'
    })
  )
}

const readSessions = sessionReader<CodexState>({
  initial(file) {
    const uuid = path.basename(file).match(UUID_RE)
    return {
      sessionId: uuid ? uuid[1].toLowerCase() : path.basename(file, '.jsonl'),
      cwd: null, branch: null, rawModel: null, seenTotals: new Set(), events: [], merged: 0
    }
  },
  fork: state => ({ ...state, events: state.events.slice(), seenTotals: new Set(state.seenTotals) }),
  accept: acceptCodex,
  finish: state => ({ events: state.events, merged: state.merged }),
  records: state => state.events.length,
  maxLineBytes: MAX_LINE_BYTES,
  tailGraceMs: TAIL_GRACE_MS
})

interface SnapshotModelRow {
  model: string | null
  eventCount: number
  input: number
  cached: number
  output: number
  reasoning: number
}

interface CodexSnapshot {
  sessions: Array<{ sessionId: string; lastTs: number; models: SnapshotModelRow[] }>
  daily: Array<{ day: string; projectLabel: string | null } & SnapshotModelRow>
}

function toModelRow(row: Record<string, unknown>): SnapshotModelRow {
  const reasoning = nonNegativeInt(row.reasoningOutputTokens)
  return {
    model: typeof row.modelLabel === 'string' && row.modelLabel ? row.modelLabel : typeof row.model === 'string' && row.model ? row.model : null,
    eventCount: nonNegativeInt(row.eventCount),
    input: nonNegativeInt(row.inputTokens),
    cached: nonNegativeInt(row.cachedInputTokens),
    output: Math.max(0, nonNegativeInt(row.outputTokens) - reasoning),
    reasoning
  }
}

function readSnapshot(homeDir: string, acc: ScanAccumulator): CodexSnapshot | null {
  const file = path.join(orcaAppDataRoot(homeDir), 'orca-codex-usage.json')
  const doc = readUsageSnapshot(file, acc)
  if (!doc) return null
  const sessions: CodexSnapshot['sessions'] = []
  for (const s of Array.isArray(doc.sessions) ? (doc.sessions as Record<string, unknown>[]) : []) {
    const sessionId = typeof s.sessionId === 'string' ? canonicalSessionId(s.sessionId) : ''
    if (!sessionId) continue
    const lastTs = parseTimestampMs(s.lastTimestamp) || parseTimestampMs(s.firstTimestamp)
    const breakdown = Array.isArray(s.locationModelBreakdown)
      ? (s.locationModelBreakdown as Record<string, unknown>[])
      : Array.isArray(s.modelBreakdown)
        ? (s.modelBreakdown as Record<string, unknown>[])
        : []
    sessions.push({ sessionId, lastTs, models: breakdown.map(toModelRow) })
  }
  const daily: CodexSnapshot['daily'] = []
  for (const row of Array.isArray(doc.dailyAggregates) ? (doc.dailyAggregates as Record<string, unknown>[]) : []) {
    // 统一本地日期规范化：与明细覆盖键使用同一日期解析，避免格式差异导致双计。
    const day = normalizeDayKey(row.day)
    if (!day) continue
    daily.push({
      day,
      projectLabel: typeof row.projectLabel === 'string' && row.projectLabel ? row.projectLabel : null,
      ...toModelRow(row)
    })
  }
  return { sessions, daily }
}

function snapshotTokens(row: SnapshotModelRow) {
  return {
    inputTokens: row.input,
    cachedInputTokens: row.cached,
    cacheWriteTokens: 0,
    outputTokens: row.output,
    reasoningTokens: row.reasoning
  }
}

export function scan(homeDir: string, options: ScanOptions): SourceScanResult {
  return guardScan(SOURCE, () => {
    const opts = resolveScanOptions(options)
    const acc = newAccumulator(options.checkpoints)
    const allFiles: string[] = []
    for (const root of sessionRoots(homeDir)) walkFiles(root, (p) => p.endsWith('.jsonl'), allFiles)
    const deduped = dedupeFiles(allFiles, acc)
    const recent = listRecentFiles(deduped, opts.maxFilesPerSource, opts.maxAgeMs)

    readSessions(recent, options.maxFileBytes, acc)

    const snapshot = readSnapshot(homeDir, acc)
    if (!snapshot) return finalizeResult(SOURCE, acc)

    const coveredSessions = new Set(acc.events.map((e) => e.sessionId).filter((s): s is string => Boolean(s)))
    const coveredDayModels = new Set(acc.events.map((e) => dayModelKey(e.timestampMs, e.model)))

    // 日汇总是更细的投影：存在日汇总时不再输出会话级汇总，避免同一用量被计两次。
    if (snapshot.daily.length > 0) {
      for (const row of snapshot.daily) {
        const model = normalizeModel(row.model)
        const ts = new Date(`${row.day}T12:00:00`).getTime()
        if (!Number.isFinite(ts)) continue
        if (coveredDayModels.has(dayModelKey(ts, model))) continue
        if (row.input + row.output + row.reasoning === 0) continue
        const tokens = snapshotTokens(row)
        acc.events.push(
          buildUsageEvent(SOURCE, {
            id: `${SOURCE}:daily:${row.day}:${model ?? 'unknown'}:${row.projectLabel ?? '-'}`,
            dedupeKey: [SOURCE, 'agg', row.day, model ?? '-', row.projectLabel ?? '-', tokens.inputTokens, tokens.cachedInputTokens, tokens.outputTokens, tokens.reasoningTokens].join(':'),
            model,
            rawModel: row.model,
            timestampMs: ts,
            sessionId: null,
            sessionTitle: null,
            projectPath: null,
            projectName: row.projectLabel,
            gitBranch: null,
            ...tokens,
            requestCount: Math.max(1, row.eventCount),
            dataKind: 'aggregate',
            confidence: 'low',
            status: 'unknown'
          })
        )
      }
      return finalizeResult(SOURCE, acc)
    }

    for (const session of snapshot.sessions) {
      if (coveredSessions.has(session.sessionId) || !session.lastTs) continue
      for (const row of session.models) {
        if (row.input + row.output + row.reasoning === 0) continue
        const model = normalizeModel(row.model)
        const tokens = snapshotTokens(row)
        acc.events.push(
          buildUsageEvent(SOURCE, {
            id: `${SOURCE}:${session.sessionId}:snapshot:${model ?? 'unknown'}`,
            dedupeKey: [SOURCE, 'agg-session', session.sessionId, model ?? '-', tokens.inputTokens, tokens.cachedInputTokens, tokens.outputTokens, tokens.reasoningTokens].join(':'),
            model,
            rawModel: row.model,
            timestampMs: session.lastTs,
            sessionId: session.sessionId,
            sessionTitle: null,
            projectPath: null,
            projectName: null,
            gitBranch: null,
            ...tokens,
            requestCount: Math.max(1, row.eventCount),
            dataKind: 'aggregate',
            confidence: 'low',
            status: 'unknown'
          })
        )
      }
    }
    return finalizeResult(SOURCE, acc)
  })
}
