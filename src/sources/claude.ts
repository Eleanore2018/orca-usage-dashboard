// Claude Code 只读适配器：解析 ~/.claude/projects/**/*.jsonl 的 assistant usage 块，
// 并在明细缺失日期时用 Orca Claude 用量快照（orca-claude-usage.json）的日汇总补充。
// 约束：统一事件 inputTokens 含缓存读取且只计一次；兼容中转已并入缓存的输入口径，
// cache_creation 单列 cacheWriteTokens（含 1h 部分）；同 message.id 的正式用量按字段取最大值，绝不累加；
// 快照日汇总只补充明细未覆盖的（日期+模型），避免与明细重复计量。
import { readUsageSnapshot, sessionReader } from './session-cache.ts'
import path from 'node:path'
import type { UsageEvent } from '../protocol.ts'
import {
  aggregateDedupeKey,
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
  walkFiles,
  type ScanAccumulator,
  type ScanOptions,
  type SourceScanResult
} from './common.ts'

const SOURCE = 'claude' as const

interface ChunkGroup {
  /** Qwen 中转的首片可能只有暂估输入，结算后应被真实输入替换。 */
  provisional: boolean
  recordId: string
  ts: number
  rawModel: string | null
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  chunkCount: number
}

interface ClaudeState {
  sessionId: string
  cwd: string | null
  branch: string | null
  groups: Map<string, ChunkGroup>
}

/** 允许追加分片继续修正前面出现的消息，不能把每次追加当成单独的请求。 */
function acceptClaude(state: ClaudeState, row: Record<string, unknown>): void {
  if (typeof row.sessionId === 'string' && row.sessionId) state.sessionId = row.sessionId
  else if (typeof row.session_id === 'string' && row.session_id) state.sessionId = row.session_id
  if (typeof row.cwd === 'string' && row.cwd) state.cwd = row.cwd
  if (typeof row.gitBranch === 'string' && row.gitBranch) state.branch = row.gitBranch
  if (row.type !== 'assistant') return

  const msg = (row.message ?? {}) as Record<string, unknown>
  const usage = msg.usage as Record<string, unknown> | undefined
  if (!usage || typeof usage !== 'object') return
  const ts = parseTimestampMs(row.timestamp)
  if (!ts) return

  const msgId = typeof msg.id === 'string' && msg.id ? msg.id : typeof row.uuid === 'string' ? row.uuid : `ts-${ts}`
  const requestId = typeof row.requestId === 'string' ? row.requestId : ''
  const recordId = requestId ? `${msgId}:${requestId}` : msgId
  const rawModel =
    typeof msg.model === 'string' && msg.model && msg.model !== '<synthetic>'
      ? msg.model
      : typeof row.requestedModel === 'string' && row.requestedModel && row.requestedModel !== '<synthetic>'
        ? row.requestedModel
        : null

  const input = nonNegativeInt(usage.input_tokens)
  const cached = nonNegativeInt(usage.cache_read_input_tokens)
  const cacheWrite = nonNegativeInt(usage.cache_creation_input_tokens)
  const output = nonNegativeInt(usage.output_tokens)
  const details = usage.output_tokens_details as Record<string, unknown> | undefined
  const reasoning = nonNegativeInt(details?.thinking_tokens)
  const provisional = rawModel === 'qwen4-max' && msgId.startsWith('chatcmpl-') &&
    'claude_cache_creation_5_m_tokens' in usage && cached === 0 && cacheWrite === 0 && output === 0

  const prev = state.groups.get(recordId)
  if (!prev) {
    state.groups.set(recordId, { recordId, ts, rawModel, input, cached, cacheWrite, output, reasoning, chunkCount: 1, provisional })
  } else {
    // 临时输入可比实际结算量大，不能和正式分片混取最大值。乱序补到的临时分片也不覆盖结算。
    prev.chunkCount += 1
    if (provisional && !prev.provisional) return
    prev.ts = Math.max(prev.ts, ts)
    prev.input = prev.provisional && !provisional ? input : Math.max(prev.input, input)
    prev.provisional = provisional
    prev.cached = Math.max(prev.cached, cached)
    prev.cacheWrite = Math.max(prev.cacheWrite, cacheWrite)
    prev.output = Math.max(prev.output, output)
    prev.reasoning = Math.max(prev.reasoning, reasoning)
    prev.rawModel = prev.rawModel ?? rawModel
  }
}

/** 会话最后一次提供的工作区和分支适用于整个文件，变动时同步重建历史事件。 */
function finishClaude({ sessionId, cwd, branch, groups }: ClaudeState) {
  let merged = 0
  const events: UsageEvent[] = []
  for (const g of groups.values()) {
    if (g.input + g.output === 0) continue
    // 流式分片合并是记录内正常行为，单独计数，不驱动 duplicate-detected。
    merged += g.chunkCount - 1
    // 与通道卡片一致，仅 Qwen 的 chatcmpl 无写入格式已包含缓存读。先合并分片，
    // 避免首片尚未报告缓存或后续分片出现缓存写入时误判。
    const includesCache = g.rawModel === 'qwen4-max' && g.recordId.startsWith('chatcmpl-') &&
      g.cacheWrite === 0 && g.input >= g.cached
    const tokens = {
      inputTokens: includesCache ? g.input : g.input + g.cached,
      cachedInputTokens: g.cached,
      cacheWriteTokens: g.cacheWrite,
      outputTokens: g.output,
      reasoningTokens: g.reasoning
    }
    events.push(
      buildUsageEvent(SOURCE, {
        id: `${SOURCE}:${sessionId}:${g.recordId}`,
        dedupeKey: detailDedupeKey(SOURCE, sessionId, g.recordId, tokens),
        model: normalizeModel(g.rawModel),
        rawModel: g.rawModel,
        timestampMs: g.ts,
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
  return { events, merged }
}

const readSessions = sessionReader<ClaudeState>({
  initial: file => ({ sessionId: path.basename(file, '.jsonl'), cwd: null, branch: null, groups: new Map() }),
  fork: state => ({ ...state, groups: new Map([...state.groups].map(([id, group]) => [id, { ...group }])) }),
  accept: acceptClaude,
  finish: finishClaude,
  records: state => state.groups.size,
  maxLineBytes: Infinity, // Claude 沿用整文件限额，不引入 Codex 专属的行限制。
  tailGraceMs: 0
})

interface ClaudeDailyRow {
  day: string
  model: string | null
  projectLabel: string | null
  turnCount: number
  input: number
  cached: number
  cacheWrite: number
  output: number
}

/** Orca Claude 快照日汇总：schemaVersion 7 的 dailyAggregates，inputTokens 不含缓存读取。 */
function readSnapshotDaily(homeDir: string, acc: ScanAccumulator): ClaudeDailyRow[] {
  const file = path.join(orcaAppDataRoot(homeDir), 'orca-claude-usage.json')
  const doc = readUsageSnapshot(file, acc)
  if (!doc) return []
  const daily = Array.isArray(doc.dailyAggregates) ? (doc.dailyAggregates as Record<string, unknown>[]) : []
  const rows: ClaudeDailyRow[] = []
  for (const row of daily) {
    // 统一本地日期规范化：容忍非补零格式，非法日期跳过，保证与明细覆盖键可比。
    const day = normalizeDayKey(row.day)
    if (!day) continue
    rows.push({
      day,
      model: typeof row.model === 'string' && row.model ? row.model : null,
      projectLabel: typeof row.projectLabel === 'string' && row.projectLabel ? row.projectLabel : null,
      turnCount: nonNegativeInt(row.turnCount),
      input: nonNegativeInt(row.inputTokens),
      cached: nonNegativeInt(row.cacheReadTokens),
      cacheWrite: nonNegativeInt(row.cacheWriteTokens) + nonNegativeInt(row.cacheWrite1hTokens),
      output: nonNegativeInt(row.outputTokens)
    })
  }
  return rows
}

export function scan(homeDir: string, options: ScanOptions): SourceScanResult {
  return guardScan(SOURCE, () => {
    const opts = resolveScanOptions(options)
    const acc = newAccumulator(options.checkpoints)
    const files = walkFiles(path.join(homeDir, '.claude', 'projects'), (p) => p.endsWith('.jsonl'))
    const recent = listRecentFiles(files, opts.maxFilesPerSource, opts.maxAgeMs)

    readSessions(recent, opts.maxFileBytes, acc)

    // 明细已覆盖的（统一本地日期 + 规范化模型）不再用快照日汇总补充，避免重复计量。
    const covered = new Set(acc.events.map((e) => dayModelKey(e.timestampMs, e.model)))
    for (const row of readSnapshotDaily(homeDir, acc)) {
      const model = normalizeModel(row.model)
      const ts = new Date(`${row.day}T12:00:00`).getTime()
      if (!Number.isFinite(ts)) continue
      if (covered.has(dayModelKey(ts, model))) continue
      if (row.input + row.output === 0) continue
      const tokens = {
        inputTokens: row.input + row.cached,
        cachedInputTokens: row.cached,
        cacheWriteTokens: row.cacheWrite,
        outputTokens: row.output,
        reasoningTokens: 0
      }
      acc.events.push(
        buildUsageEvent(SOURCE, {
          id: `${SOURCE}:daily:${row.day}:${model ?? 'unknown'}:${row.projectLabel ?? '-'}`,
          dedupeKey: aggregateDedupeKey(SOURCE, row.day, model, row.projectLabel, tokens),
          model,
          rawModel: row.model,
          timestampMs: ts,
          sessionId: null,
          sessionTitle: null,
          projectPath: null,
          projectName: row.projectLabel,
          gitBranch: null,
          ...tokens,
          requestCount: Math.max(1, row.turnCount),
          dataKind: 'aggregate',
          confidence: 'low',
          status: 'unknown'
        })
      )
    }
    return finalizeResult(SOURCE, acc)
  })
}
