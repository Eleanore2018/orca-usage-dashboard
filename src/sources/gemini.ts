// Gemini CLI 只读适配器：解析 ~/.gemini/tmp/*/chats/*.json 聊天记录中的消息级 tokens。
// 字段口径：tokens.input 已含 tokens.cached（不二次累加），
// tokens.thoughts 单列为 reasoning，不计入 output；只有 total 可用时未知分类保持 0 并降低置信度。
import fs from 'node:fs'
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
  parseTimestampMs,
  resolveScanOptions,
  walkFiles,
  type ScanOptions,
  type SourceScanResult
} from './common.ts'

const readFiles = cachedFileReader()
const SOURCE = 'gemini' as const

function projectRootOf(file: string): string | null {
  const rootFile = path.join(path.dirname(path.dirname(file)), '.project_root')
  try {
    const s = fs.readFileSync(rootFile, 'utf8').trim()
    return s || null
  } catch {
    return null
  }
}

export function scan(homeDir: string, options: ScanOptions): SourceScanResult {
  return guardScan(SOURCE, () => {
    const opts = resolveScanOptions(options)
    const acc = newAccumulator(options.checkpoints)
    const files = walkFiles(path.join(homeDir, '.gemini', 'tmp'), (p) => p.replace(/\\/g, '/').includes('/chats/') && p.endsWith('.json'))
    const recent = listRecentFiles(files, opts.maxFilesPerSource, opts.maxAgeMs)

    readFiles(recent, opts.maxFileBytes, acc, item => projectRootOf(item.file) ?? '', (item, text, root) => {
      const events: UsageEvent[] = []
      let doc: Record<string, unknown>
      try {
        doc = JSON.parse(text) as Record<string, unknown>
      } catch {
        return null
      }
      const messages = Array.isArray(doc.messages) ? (doc.messages as Record<string, unknown>[]) : []
      const sessionId = typeof doc.sessionId === 'string' && doc.sessionId ? doc.sessionId : path.basename(item.file, '.json')
      const projectPath = root || null
      let prevTs = parseTimestampMs(doc.startTime)

      messages.forEach((m, index) => {
        const ts = parseTimestampMs(m.timestamp) || prevTs
        const kind = typeof m.type === 'string' ? m.type : typeof m.role === 'string' ? m.role : ''
        if (kind === 'user') {
          if (ts) prevTs = ts
          return
        }
        const tokens = m.tokens as Record<string, unknown> | undefined
        if (!tokens || !ts) {
          if (ts) prevTs = ts
          return
        }
        const input = nonNegativeInt(tokens.input)
        const cached = nonNegativeInt(tokens.cached)
        const output = nonNegativeInt(tokens.output)
        const reasoning = nonNegativeInt(tokens.thoughts)
        const total = nonNegativeInt(tokens.total)
        const hasBreakdown = input + output + reasoning > 0
        if (!hasBreakdown && total === 0) {
          prevTs = ts
          return
        }
        // 只有 total 时把它全部归入 input 并标低置信度，未知分类保持 0，不虚构拆分。
        const tokenFields = hasBreakdown
          ? { inputTokens: input, cachedInputTokens: cached, cacheWriteTokens: 0, outputTokens: output, reasoningTokens: reasoning }
          : { inputTokens: total, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 }
        const rawModel = typeof m.model === 'string' && m.model ? m.model : null
        const recordId = typeof m.id === 'string' && m.id ? m.id : `idx-${index}`
        events.push(
          buildUsageEvent(SOURCE, {
            id: `${SOURCE}:${sessionId}:${recordId}`,
            dedupeKey: detailDedupeKey(SOURCE, sessionId, recordId, tokenFields),
            model: normalizeModel(rawModel),
            rawModel,
            timestampMs: ts,
            sessionId,
            sessionTitle: null,
            projectPath,
            projectName: null,
            gitBranch: null,
            ...tokenFields,
            requestCount: 1,
            dataKind: 'detail',
            confidence: hasBreakdown ? 'high' : 'low'
          })
        )
        prevTs = ts
      })
      return { events }
    })
    return finalizeResult(SOURCE, acc)
  })
}
