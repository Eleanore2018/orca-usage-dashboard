// Antigravity 只读适配器：解析本地 CLI 与 Orca Agy 会话主目录下的 brain 转录 JSONL，
// 从含 usage 字段的模型行恢复明细事件；
// 仅当来源只暴露总量而无回合时间戳时降级为低置信度汇总事件。
// 约束：input_tokens 不含 cache_read_tokens（实测缓存主导轮 input 2997 < cached 21839），
// 统一口径需把缓存读取并入 inputTokens 一次；conversation_summaries.db 只读打开并在 finally 关闭，SQL 为固定语句。
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { cachedFileReader } from './session-cache.ts'
import type { UsageEvent } from '../protocol.ts'
import {
  aggregateDedupeKey,
  buildUsageEvent,
  detailDedupeKey,
  finalizeResult,
  guardScan,
  listRecentFiles,
  newAccumulator,
  normalizeLocalPath,
  normalizeModel,
  nonNegativeInt,
  orcaAppDataRoot,
  parseJsonlRows,
  parseTimestampMs,
  resolveScanOptions,
  statSafe,
  type ScanOptions,
  type SourceScanResult
} from './common.ts'
import { toLocalDateKey } from '../date-range.ts'

const readFiles = cachedFileReader()
const SOURCE = 'antigravity' as const

interface ConversationMeta {
  title: string | null
  workspace: string | null
}

/** 发现所有 Agy 会话主目录：原生 Antigravity 根 + 本地 CLI 根 + Orca agy-sessions 下每个 home 的 brain。 */
function discoverBrainDirs(homeDir: string): Array<{ brainDir: string; homeRoot: string }> {
  const roots: Array<{ brainDir: string; homeRoot: string }> = []
  for (const dirName of ['antigravity', 'antigravity-cli']) {
    const appRoot = path.join(homeDir, '.gemini', dirName)
    if (statSafe(path.join(appRoot, 'brain'))?.isDirectory()) {
      roots.push({ brainDir: path.join(appRoot, 'brain'), homeRoot: appRoot })
    }
  }
  const agySessions = path.join(orcaAppDataRoot(homeDir), 'agy-sessions')
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(agySessions, { withFileTypes: true })
  } catch {
    return roots
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const homeRoot = path.join(agySessions, ent.name)
    const brainDir = path.join(homeRoot, 'brain')
    if (statSafe(brainDir)?.isDirectory()) roots.push({ brainDir, homeRoot })
  }
  return roots
}

/** 会话索引：conversation_summaries.db 提供标题与工作区；只读打开、finally 关闭、固定 SQL。 */
function readConversationIndex(homeRoot: string): Map<string, ConversationMeta> {
  const index = new Map<string, ConversationMeta>()
  const dbPath = path.join(homeRoot, 'conversation_summaries.db')
  if (!statSafe(dbPath)?.isFile()) return index
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db.prepare('SELECT conversation_id, title, workspace_uris FROM conversation_summaries').all() as Array<{
      conversation_id: string
      title: string | null
      workspace_uris: string | null
    }>
    for (const row of rows) {
      let workspace: string | null = null
      try {
        const uris = JSON.parse(row.workspace_uris ?? '[]') as unknown
        if (Array.isArray(uris) && typeof uris[0] === 'string') workspace = normalizeLocalPath(uris[0])
      } catch {
        workspace = normalizeLocalPath(row.workspace_uris)
      }
      index.set(row.conversation_id, { title: row.title || null, workspace })
    }
  } catch {
    /* 索引不可读时退化为无标题/工作区，不影响明细解析 */
  } finally {
    try {
      db?.close()
    } catch {
      /* 忽略关闭失败 */
    }
  }
  return index
}

interface Candidate {
  file: string
  convId: string
  meta: ConversationMeta
}

/** 候选转录：优先 transcript_full.jsonl，缺失时退回 transcript.jsonl；跨目录同 convId 去重防虚假重复告警。 */
function discoverCandidates(homeDir: string): { candidates: Candidate[]; indexedIds: Set<string> } {
  const byConvId = new Map<string, { candidate: Candidate; hasIndex: boolean; isFull: boolean; size: number }>()
  for (const { brainDir, homeRoot } of discoverBrainDirs(homeDir)) {
    const index = readConversationIndex(homeRoot)
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue
      const convId = ent.name
      const logsDir = path.join(brainDir, convId, '.system_generated', 'logs')
      const full = path.join(logsDir, 'transcript_full.jsonl')
      const compact = path.join(logsDir, 'transcript.jsonl')
      const fullStat = statSafe(full)
      const compactStat = !fullStat?.isFile() ? statSafe(compact) : null
      const file = fullStat?.isFile() ? full : compactStat?.isFile() ? compact : null
      const size = fullStat?.isFile() ? fullStat.size : compactStat?.isFile() ? compactStat.size : 0
      if (!file) continue
      const meta = index.get(convId) ?? { title: null, workspace: null }
      const hasIndex = index.has(convId)
      const isFull = file === full
      const prev = byConvId.get(convId)
      if (
        !prev ||
        (isFull && !prev.isFull) ||
        (isFull === prev.isFull && hasIndex && !prev.hasIndex) ||
        (isFull === prev.isFull && hasIndex === prev.hasIndex && size > prev.size)
      ) {
        byConvId.set(convId, { candidate: { file, convId, meta }, hasIndex, isFull, size })
      }
    }
  }
  const candidates: Candidate[] = []
  const indexedIds = new Set<string>()
  for (const entry of byConvId.values()) {
    candidates.push(entry.candidate)
    if (entry.hasIndex) indexedIds.add(entry.candidate.file)
  }
  return { candidates, indexedIds }
}

function parseTranscript(candidate: Candidate, text: string): { events: UsageEvent[]; malformedLines: number } {
  const { rows, malformedLines } = parseJsonlRows(text)
  const events: UsageEvent[] = []
  const seenRecordIds = new Set<string>()
  let totalOnly: { input: number; cached: number; output: number } | null = null
  let prevTs = 0

  for (const row of rows) {
    const createdMs = parseTimestampMs(row.created_at)
    const input = nonNegativeInt(row.input_tokens)
    const cached = nonNegativeInt(row.cache_read_tokens)
    const output = nonNegativeInt(row.output_tokens)
    const rawModel = typeof row.model === 'string' && row.model ? row.model : null
    const stepIndex = Number.isFinite(Number(row.step_index)) ? Number(row.step_index) : -1

    if (rawModel && input + output > 0) {
      // 明细行：时间戳缺失时回退到上一行时间，仍不可得则跳过（不虚构时间）。
      const ts = createdMs || prevTs
      if (!ts) continue
      const recordId = stepIndex >= 0 ? `step-${stepIndex}` : `ts-${ts}`
      if (seenRecordIds.has(recordId)) continue
      seenRecordIds.add(recordId)
      const tokens = { inputTokens: input + cached, cachedInputTokens: cached, cacheWriteTokens: 0, outputTokens: output, reasoningTokens: 0 }
      const sessionId = candidate.convId
      events.push(
        buildUsageEvent(SOURCE, {
          id: `${SOURCE}:${sessionId}:${recordId}`,
          dedupeKey: detailDedupeKey(SOURCE, sessionId, recordId, tokens),
          model: normalizeModel(rawModel),
          rawModel,
          timestampMs: ts,
          sessionId,
          sessionTitle: candidate.meta.title,
          projectPath: candidate.meta.workspace,
          projectName: null,
          gitBranch: null,
          ...tokens,
          requestCount: 1,
          dataKind: 'detail',
          confidence: 'high'
        })
      )
      prevTs = ts
      continue
    }

    const totalInput = nonNegativeInt(row.total_input_tokens)
    const totalOutput = nonNegativeInt(row.total_output_tokens)
    if (totalInput + totalOutput > 0) {
      totalOnly = { input: totalInput, cached: nonNegativeInt(row.total_cache_read_tokens), output: totalOutput }
    }
    if (createdMs) prevTs = createdMs
  }

  if (events.length === 0 && totalOnly) {
    const st = statSafe(candidate.file)
    const ts = prevTs || Math.round(st?.mtimeMs ?? 0)
    if (ts > 0) {
      const tokens = {
        inputTokens: totalOnly.input + totalOnly.cached,
        cachedInputTokens: totalOnly.cached,
        cacheWriteTokens: 0,
        outputTokens: totalOnly.output,
        reasoningTokens: 0
      }
      events.push(
        buildUsageEvent(SOURCE, {
          id: `${SOURCE}:${candidate.convId}:totals`,
          dedupeKey: aggregateDedupeKey(SOURCE, toLocalDateKey(ts), null, candidate.meta.workspace, tokens),
          model: null,
          rawModel: null,
          timestampMs: ts,
          sessionId: candidate.convId,
          sessionTitle: candidate.meta.title,
          projectPath: candidate.meta.workspace,
          projectName: null,
          gitBranch: null,
          ...tokens,
          requestCount: 1,
          dataKind: 'aggregate',
          confidence: 'low',
          status: 'unknown'
        })
      )
    }
  }
  return { events, malformedLines }
}

export function scan(homeDir: string, options: ScanOptions): SourceScanResult {
  return guardScan(SOURCE, () => {
    const opts = resolveScanOptions(options)
    const acc = newAccumulator(options.checkpoints)
    const { candidates, indexedIds } = discoverCandidates(homeDir)

    // 近期文件 + 索引引用文件：索引内的会话即使超龄也保留，其余按 mtime 截断。
    const recent = listRecentFiles(candidates.map((c) => c.file), opts.maxFilesPerSource, opts.maxAgeMs)
    const selected = new Set(recent.map((r) => r.file))
    for (const file of indexedIds) selected.add(file)
    const byFile = new Map(candidates.map((c) => [c.file, c]))

    const items = [...selected].map(file => byFile.get(file)!)
    readFiles(items, opts.maxFileBytes, acc, item => JSON.stringify(item.meta), parseTranscript)
    return finalizeResult(SOURCE, acc)
  })
}
