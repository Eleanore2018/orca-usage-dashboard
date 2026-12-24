// 六类来源适配器共用的只读扫描工具：安全 stat、限额文件发现、有界 JSON/JSONL 读取、时间戳解析、
// 路径与模型名归一化（模型名委托 src/pricing.ts）、统一事件构建与不跨适配器边界抛错的失败封装。
// 约束：只使用只读 fs 调用；错误消息只含安全 basename 或稳定失败描述，绝不携带会话正文；
// Token 不变量与 Task 2 对齐 —— inputTokens 已含 cachedInputTokens（只计一次），cacheWriteTokens/reasoning 单列，
// 看板总量 = input + cacheWrite + output + reasoning（见 protocol.ts eventTotalTokens）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizeModelName } from '../pricing.ts'
import type { AgentSource, Confidence, DataKind, SourceState, SourceStatus, UsageEvent } from '../protocol.ts'

export interface ScanOptions {
  /** 账本提供的已提交版本与本轮待提交版本。普通只读扫描保持原行为。 */
  checkpoints?: Map<string, string>
  /** 账本收录的最早事件时间，与文件发现所留的时间余量分开。 */
  eventStartMs?: number
  /** 单来源最多读取的文件数（数据库计 1 个文件）。 */
  maxFilesPerSource?: number
  /** 只扫描 mtime 在该窗口内的文件；索引引用的文件不受此限。 */
  maxAgeMs?: number
  /** 显式单文件字节上限，超限按文件级失败处理。Codex JSONL 缺省按行限额，其余按文件限额。 */
  maxFileBytes?: number
  /** OpenCode 数据库路径覆盖。 */
  opencodeDbPath?: string
  /** 可选：OpenCode 路由覆盖日志路径（JSONL）。 */
  opencodeRoutingLogPath?: string
  /** 可选：OpenCode 外部 Bot 路由配置文件路径（JSON）。 */
  opencodeRoutingConfigPath?: string
  /** pi 会话根目录覆盖。 */
  piSessionsPath?: string
}

export interface SourceScanResult {
  source: AgentSource
  events: UsageEvent[]
  status: SourceStatus
  filesRead: number
  lastSuccessfulReadMs: number | null
  errorMessage: string | null
  /** 真实跨记录重复候选：同来源同 dedupeKey 的不同记录；只有它驱动 duplicate-detected。 */
  duplicateCandidateCount: number
  /** 记录内正常合并数（Claude 流式分片、Codex 同调用双记录），不计为重复。 */
  mergedRecordCount: number
  /** 同一会话的镜像副本丢弃数（~/.codex ↔ Orca 运行时目录），不计为重复。 */
  mirroredFileCount: number
}

export const DEFAULT_MAX_FILES = 200
export const DEFAULT_MAX_AGE_MS = 30 * 86_400_000
export const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024

export interface ResolvedScanOptions {
  maxFilesPerSource: number
  maxAgeMs: number
  maxFileBytes: number
  opencodeDbPath?: string
  opencodeRoutingLogPath?: string
  opencodeRoutingConfigPath?: string
  piSessionsPath?: string
}

export function resolveScanOptions(options: ScanOptions): ResolvedScanOptions {
  return {
    maxFilesPerSource: options.maxFilesPerSource ?? DEFAULT_MAX_FILES,
    maxAgeMs: options.maxAgeMs ?? DEFAULT_MAX_AGE_MS,
    maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    opencodeDbPath: options.opencodeDbPath,
    opencodeRoutingLogPath: options.opencodeRoutingLogPath,
    opencodeRoutingConfigPath: options.opencodeRoutingConfigPath,
    piSessionsPath: options.piSessionsPath
  }
}

/** Orca 应用数据根目录：按平台解析；仅在 homeDir 为当前用户真实主目录时尊重环境变量覆盖，保证测试隔离目录不越界。 */
export function orcaAppDataRoot(homeDir: string): string {
  const isRealHome = path.resolve(homeDir) === path.resolve(os.homedir())
  if (process.platform === 'win32') {
    const appData = (isRealHome ? (process.env.APPDATA ?? '').trim() : '') || path.join(homeDir, 'AppData', 'Roaming')
    return path.join(appData, 'orca')
  }
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'orca')
  }
  const configHome = (isRealHome ? (process.env.XDG_CONFIG_HOME ?? '').trim() : '') || path.join(homeDir, '.config')
  return path.join(configHome, 'orca')
}

export function statSafe(p: string): fs.Stats | null {
  try {
    return fs.statSync(p)
  } catch {
    return null
  }
}

export interface FileEntry {
  file: string
  mtimeMs: number
  size: number
}

/** 递归发现文件：不可读目录静默跳过；符号链接目录不跟随，避免环路与越界读取。 */
export function walkFiles(dir: string, pred: (fullPath: string) => boolean, out: string[] = []): string[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walkFiles(full, pred, out)
    else if (ent.isFile() && pred(full)) out.push(full)
  }
  return out
}

/** 按 mtime 新到旧排序，过滤空文件与超龄文件，截断到 maxFiles。 */
export function listRecentFiles(files: string[], maxFiles: number, maxAgeMs: number, nowMs = Date.now()): FileEntry[] {
  const cutoff = nowMs - maxAgeMs
  const items: FileEntry[] = []
  for (const file of files) {
    const st = statSafe(file)
    if (!st || !st.isFile() || st.size <= 0) continue
    if (st.mtimeMs < cutoff) continue
    items.push({ file, mtimeMs: st.mtimeMs, size: st.size })
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.file < b.file ? -1 : 1))
  return items.slice(0, maxFiles)
}

export interface BoundedText {
  text: string | null
  /** 读取失败或超限时的稳定失败原因（不含文件内容）。 */
  failure: 'unreadable' | 'too-large' | null
}

/** 有界文本读取：超过 maxBytes 视为文件级失败，防止异常大文件拖垮扫描。 */
export function readTextBounded(file: string, maxBytes: number): BoundedText {
  const st = statSafe(file)
  if (!st || !st.isFile()) return { text: null, failure: 'unreadable' }
  if (st.size > maxBytes) return { text: null, failure: 'too-large' }
  try {
    return { text: fs.readFileSync(file, 'utf8'), failure: null }
  } catch {
    return { text: null, failure: 'unreadable' }
  }
}

export interface JsonlParse<T> {
  rows: T[]
  malformedLines: number
}

/** 逐行解析 JSONL：坏行计数并跳过，好行照常返回；不做任何内容级日志。 */
export function parseJsonlRows(text: string): JsonlParse<Record<string, unknown>> {
  const rows: Record<string, unknown>[] = []
  let malformedLines = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const row = JSON.parse(trimmed) as unknown
      if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row as Record<string, unknown>)
      else malformedLines += 1
    } catch {
      malformedLines += 1
    }
  }
  return { rows, malformedLines }
}

/** ISO 字符串 / 秒或毫秒 epoch 统一转毫秒；无法解析返回 0，由调用方决定回退。 */
export function parseTimestampMs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return v > 1e12 ? Math.round(v) : Math.round(v * 1000)
  }
  if (typeof v === 'string' && v) {
    const numeric = Number(v)
    if (Number.isFinite(numeric) && numeric > 0 && /^\d+(\.\d+)?$/.test(v.trim())) {
      return numeric > 1e12 ? Math.round(numeric) : Math.round(numeric * 1000)
    }
    const t = Date.parse(v)
    if (Number.isFinite(t)) return t
  }
  return 0
}

/** 本地路径归一化：去 file:// 前缀、解 URI 编码、统一分隔符；保留大小写与真实路径语义。 */
export function normalizeLocalPath(p: string | null | undefined): string | null {
  let s = String(p ?? '').trim()
  if (!s) return null
  s = s.replace(/^file:\/\//i, '')
  try {
    if (/%[0-9a-f]{2}/i.test(s)) s = decodeURIComponent(s)
  } catch {
    /* 保留原样 */
  }
  s = s.replace(/^\/([A-Za-z]:\/)/, '$1').replace(/\\/g, '/').replace(/\/+$/, '')
  return s || null
}

export function projectNameOf(p: string | null | undefined): string | null {
  const normalized = normalizeLocalPath(p)
  if (!normalized) return null
  return normalized.split('/').filter(Boolean).pop() ?? null
}

/** 模型名规范化委托 pricing.ts；空名、占位名或内部枚举占位串返回 null，原始名由调用方保留在 rawModel。 */
export function normalizeModel(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim()
  if (!s || s === '<synthetic>' || s === 'unknown' || /^model_placeholder_[a-z0-9_]+$/i.test(s)) return null
  return normalizeModelName(s)
}

export function nonNegativeInt(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/** 会话标题清洗：压缩空白并截断，避免把长正文当标题存储或展示。 */
export function cleanTitle(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return null
  return s.length > 60 ? `${s.slice(0, 59)}…` : s
}

export interface EventDraft {
  id: string
  dedupeKey: string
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
  dataKind: DataKind
  confidence: Confidence
  costUsd?: number | null
  status?: UsageEvent['status']
}

/**
 * 构建统一事件：钳制非负整数并强制 cached <= input（缓存读取已含在输入内，绝不二次累加）；
 * 费用只在来源明确上报非负金额时标 reported，否则一律 null/unpriced 交由聚合层估算。
 */
export function buildUsageEvent(source: AgentSource, draft: EventDraft): UsageEvent {
  const inputTokens = nonNegativeInt(draft.inputTokens)
  const cachedInputTokens = Math.min(nonNegativeInt(draft.cachedInputTokens), inputTokens)
  const reported = draft.costUsd != null && Number.isFinite(draft.costUsd) && draft.costUsd > 0 ? draft.costUsd : null
  return {
    id: draft.id,
    source,
    model: draft.model,
    rawModel: draft.rawModel,
    timestampMs: draft.timestampMs,
    sessionId: draft.sessionId,
    sessionTitle: cleanTitle(draft.sessionTitle),
    projectPath: normalizeLocalPath(draft.projectPath),
    projectName: draft.projectName ?? projectNameOf(draft.projectPath),
    gitBranch: draft.gitBranch ?? null,
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens: nonNegativeInt(draft.cacheWriteTokens),
    outputTokens: nonNegativeInt(draft.outputTokens),
    reasoningTokens: nonNegativeInt(draft.reasoningTokens),
    requestCount: Math.max(1, nonNegativeInt(draft.requestCount)),
    status: draft.status ?? 'success',
    costUsd: reported,
    costKind: reported != null ? 'reported' : 'unpriced',
    dataKind: draft.dataKind,
    confidence: draft.confidence,
    dedupeKey: draft.dedupeKey
  }
}

/** 明细事件稳定指纹：来源 + 会话 + 记录标识 + Token 分类，重复扫描同一文件 ID 不变。 */
export function detailDedupeKey(source: AgentSource, sessionId: string | null, recordId: string, tokens: Pick<EventDraft, 'inputTokens' | 'cachedInputTokens' | 'cacheWriteTokens' | 'outputTokens' | 'reasoningTokens'>): string {
  return [source, sessionId ?? '-', recordId, tokens.inputTokens, tokens.cachedInputTokens, tokens.cacheWriteTokens, tokens.outputTokens, tokens.reasoningTokens].join(':')
}

/** 汇总事件低置信度指纹：来源 + 日期/会话 + 模型 + 项目 + Token 分类（无单次请求可定位标识）。
 * 项目维度必须入键：同日同模型的不同项目是不同用量，绝不允许互相覆盖。 */
export function aggregateDedupeKey(source: AgentSource, day: string, model: string | null, projectLabel: string | null, tokens: Pick<EventDraft, 'inputTokens' | 'cachedInputTokens' | 'cacheWriteTokens' | 'outputTokens' | 'reasoningTokens'>): string {
  return [source, 'agg', day, model ?? '-', projectLabel ?? '-', tokens.inputTokens, tokens.cachedInputTokens, tokens.cacheWriteTokens, tokens.outputTokens, tokens.reasoningTokens].join(':')
}

/** 统一的本地日期键规范化：快照 day 字符串与明细时间戳都经此函数归一后再比较，
 * 容忍非补零等格式差异；无法解析返回 null，由调用方决定跳过。 */
export function normalizeDayKey(day: unknown): string | null {
  if (typeof day !== 'string') return null
  const m = day.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const date = Number(m[3])
  const d = new Date(year, month - 1, date)
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== date) return null
  return `${m[1]}-${String(month).padStart(2, '0')}-${String(date).padStart(2, '0')}`
}

/** 明细事件覆盖键：本地日期 + 规范化模型；快照补充前用它判重，避免明细与快照双计。 */
export function dayModelKey(timestampMs: number, model: string | null): string {
  const d = new Date(timestampMs)
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return `${day}|${model ?? '-'}`
}

/** 适配器内部收集器：聚合事件、文件计数与文件级警告，最终统一推导来源状态。
 * 三类计数严格分离：duplicateCandidateCount 只统计真实跨记录重复（同 dedupeKey 的不同记录），
 * mergedRecordCount 统计记录内正常合并（流式分片/同调用双记录），mirroredFileCount 统计镜像副本丢弃。 */
export interface ScanAccumulator {
  checkpoints?: Map<string, string>
  events: UsageEvent[]
  filesRead: number
  warnings: string[]
  duplicateCandidateCount: number
  mergedRecordCount: number
  mirroredFileCount: number
  /** 文件级失败（读不动/超限/JSON 损坏），用于区分 missing 与 read-failed。 */
  fileFailures: number
}

export function newAccumulator(checkpoints?: Map<string, string>): ScanAccumulator {
  return { checkpoints, events: [], filesRead: 0, warnings: [], duplicateCandidateCount: 0, mergedRecordCount: 0, mirroredFileCount: 0, fileFailures: 0 }
}

/** 记录一条文件级警告：只携带 basename 与稳定原因，绝不携带原始内容。 */
export function warnFile(acc: ScanAccumulator, file: string, reason: string): void {
  acc.fileFailures += 1
  const message = `${path.basename(file)}: ${reason}`
  if (!acc.warnings.includes(message)) acc.warnings.push(message)
}

export function finalizeResult(source: AgentSource, acc: ScanAccumulator): SourceScanResult {
  // 真实跨记录重复：同 dedupeKey 出现在多条事件上（明细指纹含记录标识，正常流式合并不会产生）。
  const keyCounts = new Map<string, number>()
  for (const event of acc.events) {
    if (!event.dedupeKey) continue
    keyCounts.set(event.dedupeKey, (keyCounts.get(event.dedupeKey) ?? 0) + 1)
  }
  let crossRecordDuplicates = 0
  for (const count of keyCounts.values()) {
    if (count > 1) crossRecordDuplicates += count - 1
  }
  acc.duplicateCandidateCount += crossRecordDuplicates

  const hasEvents = acc.events.length > 0
  let state: SourceState
  if (hasEvents) {
    state = acc.duplicateCandidateCount > 0 ? 'duplicate-detected' : acc.events.every((e) => e.dataKind === 'aggregate') ? 'aggregate-only' : 'loaded'
  } else {
    state = acc.fileFailures > 0 ? 'read-failed' : 'missing'
  }
  const errorMessage = acc.warnings.length > 0 ? acc.warnings.slice(0, 5).join('; ') : null
  const lastSuccessfulReadMs = acc.filesRead > 0 ? Date.now() : null
  return {
    source,
    events: acc.events,
    status: {
      source,
      state,
      filesRead: acc.filesRead,
      eventCount: acc.events.length,
      duplicateCount: acc.duplicateCandidateCount,
      lastSuccessfulReadMs,
      errorMessage
    },
    filesRead: acc.filesRead,
    lastSuccessfulReadMs,
    errorMessage,
    duplicateCandidateCount: acc.duplicateCandidateCount,
    mergedRecordCount: acc.mergedRecordCount,
    mirroredFileCount: acc.mirroredFileCount
  }
}

/** 来源级失败结果：稳定描述 + 可选 basename，不向编排层抛出异常。 */
export function failedResult(source: AgentSource, description: string): SourceScanResult {
  const acc = newAccumulator()
  acc.fileFailures = 1
  acc.warnings.push(description)
  return finalizeResult(source, acc)
}

/**
 * 适配器边界封装：任何未预期异常都收敛为该来源的 read-failed 结果；
 * 错误消息只保留稳定描述与异常名，不透传可能含路径或正文的原始 message。
 */
export function guardScan(source: AgentSource, fn: () => SourceScanResult): SourceScanResult {
  try {
    return fn()
  } catch (err) {
    const name = err instanceof Error ? err.name : 'Error'
    return failedResult(source, `scan failed (${name})`)
  }
}
