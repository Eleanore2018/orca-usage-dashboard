// pi 只读适配器：解析 ~/.pi/agent/sessions/**/*.jsonl 的 assistant 消息 usage。
// 字段口径：usage.input 不含 cacheRead，统一口径把缓存读取并入 inputTokens 一次；
// usage.output 不含 reasoning，reasoning 单列；兼容 camelCase 与 snake_case 变体；
// 只有 total/totalTokens 可用时未知分类保持 0 并降低置信度。
import path from 'node:path'
import { cachedFileReader } from './session-cache.ts'
import type { UsageEvent } from '../protocol.ts'
import {
  buildUsageEvent,
  detailDedupeKey,
  finalizeResult,
  guardScan,
  listRecentFiles,
  newAccumulator,
  normalizeModel,
  nonNegativeInt,
  parseJsonlRows,
  parseTimestampMs,
  resolveScanOptions,
  walkFiles,
  type ScanOptions,
  type SourceScanResult
} from './common.ts'

const readFiles = cachedFileReader()
const SOURCE = 'pi' as const

export function scan(homeDir: string, options: ScanOptions): SourceScanResult {
  return guardScan(SOURCE, () => {
    const opts = resolveScanOptions(options)
    const acc = newAccumulator(options.checkpoints)
    const root = opts.piSessionsPath?.trim() || path.join(homeDir, '.pi', 'agent', 'sessions')
    const files = walkFiles(root, (p) => p.endsWith('.jsonl'))
    const recent = listRecentFiles(files, opts.maxFilesPerSource, opts.maxAgeMs)

    readFiles(recent, opts.maxFileBytes, acc, item => String(item.mtimeMs), (item, text) => {
      const events: UsageEvent[] = []
      const { rows, malformedLines } = parseJsonlRows(text)

      let sessionId = path.basename(item.file, '.jsonl')
      let cwd: string | null = null
      rows.forEach((entry, index) => {
        if (entry.type === 'session') {
          if (typeof entry.cwd === 'string' && entry.cwd) cwd = entry.cwd
          if (typeof entry.id === 'string' && entry.id) sessionId = entry.id
          return
        }
        if (entry.type !== 'message') return
        const msg = entry.message as Record<string, unknown> | undefined
        if (!msg || msg.role !== 'assistant') return
        const usage = msg.usage as Record<string, unknown> | undefined
        if (!usage) return
        const ts = parseTimestampMs(msg.timestamp) || parseTimestampMs(entry.timestamp) || Math.round(item.mtimeMs)
        if (!ts) return

        const input = nonNegativeInt(usage.input)
        const cached = nonNegativeInt(usage.cacheRead ?? usage.cache_read)
        const cacheWrite = nonNegativeInt(usage.cacheWrite ?? usage.cache_write)
        const output = nonNegativeInt(usage.output)
        const reasoning = nonNegativeInt(usage.reasoning)
        const total = nonNegativeInt(usage.total ?? usage.totalTokens)
        const hasBreakdown = input + output + reasoning > 0
        if (!hasBreakdown && total === 0) return
        const tokenFields = hasBreakdown
          ? { inputTokens: input + cached, cachedInputTokens: cached, cacheWriteTokens: cacheWrite, outputTokens: output, reasoningTokens: reasoning }
          : { inputTokens: total, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 }
        const rawModel = typeof msg.model === 'string' && msg.model ? msg.model : null
        const recordId = typeof msg.id === 'string' && msg.id ? msg.id : `idx-${index}`
        const cost = (usage.cost ?? {}) as Record<string, unknown>
        events.push(
          buildUsageEvent(SOURCE, {
            id: `${SOURCE}:${sessionId}:${recordId}`,
            dedupeKey: detailDedupeKey(SOURCE, sessionId, recordId, tokenFields),
            model: normalizeModel(rawModel),
            rawModel,
            timestampMs: ts,
            sessionId,
            sessionTitle: null,
            projectPath: cwd,
            projectName: null,
            gitBranch: null,
            ...tokenFields,
            requestCount: 1,
            dataKind: 'detail',
            confidence: hasBreakdown ? 'high' : 'low',
            costUsd: typeof cost.total === 'number' ? cost.total : null
          })
        )
      })
      return { events, malformedLines }
    })
    return finalizeResult(SOURCE, acc)
  })
}
