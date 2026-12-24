// OpenCode 只读适配器：读取配置路径或 ~/.local/share/opencode/opencode.db（XDG_DATA_HOME 优先），
// 以固定 SQL + 参数绑定查询会话与 assistant 消息用量；数据库缺失或扫描不到可用事件时退回 Orca OpenCode 用量快照。
// 约束：数据库只读打开并在 finally 关闭；SQL 全部为常量语句，表名只从白名单中选择，绝不拼接用户输入；
// 消息表按 session_message → message 优先级逐表尝试，首选表无事件时回退（真实库存在空的新 schema 表）；
// tokens.input 不含 cache.read（实测 total = input + read + write + output + reasoning），统一口径把缓存读取并入 inputTokens 一次；
// DB 明细 tokens.output 不含 reasoning；快照 output/reasoning 语义按行内 totalTokens 恒等式判定（含 cacheWrite，见 resolveSnapshotOutput）。
import fs from 'node:fs'
import os from 'node:os'
import { readUsageSnapshot } from './session-cache.ts'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { UsageEvent } from '../protocol.ts'
import { loadLocalConfig } from '../local-config.ts'
import { DatabaseSync } from 'node:sqlite'
import {
  buildUsageEvent,
  detailDedupeKey,
  finalizeResult,
  guardScan,
  newAccumulator,
  normalizeDayKey,
  normalizeLocalPath,
  normalizeModel,
  nonNegativeInt,
  orcaAppDataRoot,
  parseJsonlRows,
  parseTimestampMs,
  readTextBounded,
  resolveScanOptions,
  statSafe,
  warnFile,
  type ScanAccumulator,
  type ScanOptions,
  type SourceScanResult
} from './common.ts'

const SOURCE = 'opencode' as const

// 固定 SQL 白名单：表名来自 sqlite_master 探测结果，只能命中下列常量之一，值一律参数绑定。
const SESSION_SELECT: Record<string, string> = {
  session: 'SELECT id, directory, title, model, time_updated FROM session WHERE time_updated >= ? ORDER BY time_updated DESC LIMIT ?',
  session_v2: 'SELECT id, directory, title, model, time_updated FROM session_v2 WHERE time_updated >= ? ORDER BY time_updated DESC LIMIT ?'
}
const MESSAGE_SELECT: Record<string, string> = {
  message: 'SELECT id, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY time_created ASC',
  session_message: 'SELECT id, type, time_created, time_updated, data FROM session_message WHERE session_id = ? ORDER BY time_created ASC'
}

export function defaultDbPath(homeDir: string, override?: string): string {
  if (override && override.trim()) return override.trim()
  const isRealHome = path.resolve(homeDir) === path.resolve(os.homedir())
  const dataHome = isRealHome ? (process.env.XDG_DATA_HOME ?? '').trim() : ''
  return path.join(dataHome || path.join(homeDir, '.local', 'share'), 'opencode', 'opencode.db')
}

interface SessionRow {
  id: string
  directory: string | null
  title: string | null
  model: string | null
  time_updated: number
}

interface MessageRow {
  id: string
  type?: string | null
  time_created: number
  time_updated: number
  data: string
}

interface RoutingLogEntry {
  bot: string
  startedAtMs: number
  finishedAtMs: number
  requestedModel: string | null
  selectedModel: string
  promptTokens: number | null
  completionTokens: number | null
  cachedTokens: number | null
}

interface BotRoutingLog {
  version: string | null
  byBot: Map<string, RoutingLogEntry[]>
}

interface ExtraBotDatabase {
  botName: string
  dbPath: string
}

const MAX_ROUTING_LOG_BYTES = 16 * 1024 * 1024
const MAX_ROUTING_CONFIG_BYTES = 1024 * 1024
const EMPTY_ROUTING_LOG: BotRoutingLog = { version: null, byBot: new Map() }

const lastDatabases = new Map<string, { version: string; selection: string; events: UsageEvent[]; malformed: number }>()

/** 同一会话内的消息变更不一定更新会话时间。主库和日志须一同稳定，无法确认时禁用复用。 */
function databaseVersion(file: string): string | null {
  try {
    const versions = [file, file + '-wal', file + '-journal'].map(name => {
      const s = fs.statSync(name, { bigint: true, throwIfNoEntry: false })
      return s ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':') : null
    })
    return versions[0] && !versions[2] ? JSON.stringify([file, ...versions]) : null
  } catch {
    return null
  }
}

function fileVersion(file: string): string | null {
  try {
    const s = fs.statSync(file, { bigint: true, throwIfNoEntry: false })
    return s && s.isFile() ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':') : null
  } catch {
    return null
  }
}

function optionalNonNegInt(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.round(v)
  return null
}

/** 只读加载可选网关真实路由日志（由 ScanOptions 或本地 config.json 配置）：用于修正路由改写与故障替补期间的模型归属。 */
function loadBotRoutingLog(file: string | null): BotRoutingLog {
  if (!file) return EMPTY_ROUTING_LOG
  const version = fileVersion(file)
  if (!version) return EMPTY_ROUTING_LOG
  const { text } = readTextBounded(file, MAX_ROUTING_LOG_BYTES)
  if (!text) return EMPTY_ROUTING_LOG
  const { rows } = parseJsonlRows(text)
  const byBot = new Map<string, RoutingLogEntry[]>()
  for (const row of rows) {
    const bot = typeof row.bot === 'string' ? row.bot.trim() : ''
    const selectedRaw = typeof row.selected_model === 'string' ? row.selected_model.trim() : ''
    if (!bot || !selectedRaw) continue
    const tsMs = parseTimestampMs(row.ts_ms)
    const startedAtMs = parseTimestampMs(row.started_at_ms) || tsMs
    const finishedAtMs = parseTimestampMs(row.finished_at_ms) || tsMs || startedAtMs
    if (!startedAtMs) continue
    const reqRaw = typeof row.requested_model === 'string' && row.requested_model.trim() ? row.requested_model.trim() : null
    const entry: RoutingLogEntry = {
      bot,
      startedAtMs,
      finishedAtMs: Math.max(startedAtMs, finishedAtMs),
      requestedModel: reqRaw ? normalizeModel(reqRaw) : null,
      selectedModel: selectedRaw.startsWith('relay/') ? selectedRaw.slice(6) : selectedRaw,
      promptTokens: optionalNonNegInt(row.prompt_tokens),
      completionTokens: optionalNonNegInt(row.completion_tokens),
      cachedTokens: optionalNonNegInt(row.cached_tokens)
    }
    const list = byBot.get(bot)
    if (list) list.push(entry)
    else byBot.set(bot, [entry])
  }
  for (const list of byBot.values()) {
    list.sort((a, b) => a.startedAtMs - b.startedAtMs || a.finishedAtMs - b.finishedAtMs)
  }
  return { version, byBot }
}

/** 只读发现路由配置中登记了独立 opencode_config_path 的外部 Bot 数据库。 */
function discoverExtraBotDatabases(cfgPath: string | null, primaryDbPath: string): ExtraBotDatabase[] {
  if (!cfgPath) return []
  const { text } = readTextBounded(cfgPath, MAX_ROUTING_CONFIG_BYTES)
  if (!text) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const bots = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).bots : null
  if (!bots || typeof bots !== 'object' || Array.isArray(bots)) return []
  const seen = new Set<string>([path.resolve(primaryDbPath)])
  const extras: ExtraBotDatabase[] = []
  for (const [botName, rule] of Object.entries(bots as Record<string, unknown>)) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) continue
    const ocPath = (rule as Record<string, unknown>).opencode_config_path
    if (typeof ocPath !== 'string' || !ocPath.trim()) continue
    const extraDb = path.resolve(path.join(path.dirname(ocPath.trim()), '.local', 'share', 'opencode', 'opencode.db'))
    if (seen.has(extraDb)) continue
    if (!statSafe(extraDb)?.isFile()) continue
    seen.add(extraDb)
    extras.push({ botName, dbPath: extraDb })
  }
  return extras
}

/** 从会话目录识别所属 Orca Bot 名称；独立 Bot 数据库直接使用其强制绑定名。 */
function resolveSessionBotName(directory: string | null, homeDir: string, forcedBotName?: string): string | null {
  if (forcedBotName) return forcedBotName
  const normDir = normalizeLocalPath(directory)
  if (!normDir) return null
  const botsPrefix = normalizeLocalPath(path.join(homeDir, '.orca', 'bots'))
  if (botsPrefix && normDir.startsWith(botsPrefix + '/')) {
    const seg = normDir.slice(botsPrefix.length + 1).split('/')[0]
    if (seg) return seg
  }
  const m = normDir.match(/\/\.orca\/bots\/([^/]+)(?:\/|$)/)
  return m ? m[1] : null
}

/** 按 Bot 维度将 OpenCode assistant 消息匹配到网关真实路由记录（优先 Token 精确指纹，次选时间窗）。 */
function matchRoutedModel(
  entries: RoutingLogEntry[] | undefined,
  used: Set<number>,
  msgStartMs: number,
  msgEndMs: number,
  promptTokens: number,
  cacheWriteTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  requestedModel: string | null
): string | null {
  if (!entries || entries.length === 0) return null
  // 防止会话后续被压缩/更新拉长 r.time_updated 导致窗口无限扩张
  const clampedEndMs = Math.max(msgStartMs, Math.min(msgEndMs, msgStartMs + 180_000))
  let bestIdx = -1
  let bestTier = -1
  let bestDelta = Number.MAX_SAFE_INTEGER

  for (let i = 0; i < entries.length; i += 1) {
    if (used.has(i)) continue
    const e = entries[i]
    if (e.startedAtMs - 10_000 > clampedEndMs) break
    if (msgStartMs > e.finishedAtMs + 30_000) continue

    const promptExact = e.promptTokens != null && (e.promptTokens === promptTokens || (cacheWriteTokens > 0 && e.promptTokens === promptTokens + cacheWriteTokens))
    const completionExact =
      e.completionTokens != null && (e.completionTokens === outputTokens || e.completionTokens === outputTokens + reasoningTokens)

    let tier = -1
    if (promptExact && completionExact) {
      tier = 4
    } else if (promptExact) {
      tier = 3
    } else if (e.promptTokens == null) {
      tier = !e.requestedModel || !requestedModel || e.requestedModel === requestedModel ? 2 : 1
    } else if (
      Math.abs(e.startedAtMs - msgStartMs) <= 15_000 &&
      (!e.requestedModel || !requestedModel || e.requestedModel === requestedModel)
    ) {
      tier = 0
    }
    if (tier < 0) continue

    const delta = Math.abs(e.startedAtMs - msgStartMs)
    if (tier > bestTier || (tier === bestTier && delta < bestDelta)) {
      bestTier = tier
      bestDelta = delta
      bestIdx = i
    }
  }

  if (bestIdx < 0) return null
  used.add(bestIdx)
  return entries[bestIdx].selectedModel
}

interface ScanDatabaseParams {
  dbPath: string
  homeDir: string
  opts: { maxFilesPerSource: number; maxAgeMs: number }
  acc: ScanAccumulator
  eventStartMs: number
  routingLog: BotRoutingLog
  forcedBotName?: string
  checkpointPrefix?: string
}

function scanDatabase(params: ScanDatabaseParams): boolean | undefined {
  const { dbPath, homeDir, opts, acc, eventStartMs, routingLog, forcedBotName } = params
  const cpPrefix = params.checkpointPrefix ?? 'opencode'
  const dbCacheKey = `${cpPrefix}:${dbPath}`
  const previous = lastDatabases.get(dbCacheKey)
  lastDatabases.delete(dbCacheKey)
  // 打开前固定主库身份。路径在打开期间被新库替换时，不可将旧连接的事件标记为新库的结果。
  const before = statSafe(dbPath)
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    warnFile(acc, dbPath, 'database open failed')
    return
  }
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    const names = new Set(tables.map((t) => t.name))
    const sessionTable = names.has('session_v2') ? 'session_v2' : names.has('session') ? 'session' : ''
    // 真实库可能同时存在新旧两代表：session_message 已建表但为空（迁移期），数据仍在 message。
    // 按优先级逐表尝试，首选表扫不到任何事件时回退下一张，避免整源静默降级为仅汇总。
    const messageTables = ['session_message', 'message'].filter((t) => names.has(t))
    if (!sessionTable || messageTables.length === 0) return

    acc.filesRead += 1
    // 首次读取 WAL 模式的库可能出现空日志，以读完 schema 后、读取会话前的版本为准。
    const observed = databaseVersion(dbPath)
    const current = statSafe(dbPath)
    const version = before && current && before.dev === current.dev && before.ino === current.ino ? observed : null
    const cutoff = Date.now() - opts.maxAgeMs
    const sessions = db.prepare(SESSION_SELECT[sessionTable]).all(cutoff, opts.maxFilesPerSource) as unknown as SessionRow[]
    // 年龄窗口滚动、上限更改或路由日志更新会改变入选会话或模型归属，均须重新核对。
    const selection = JSON.stringify([sessionTable, messageTables, sessions.map(s => s.id), routingLog.version])
    const checkpoints = acc.checkpoints
    const databaseStamp = version && checkpoints && createHash('sha256').update(version).update(selection).digest('hex')
    const dbCheckpointKey = `${cpPrefix}:database`
    if (databaseStamp && checkpoints?.get(dbCheckpointKey) === databaseStamp && databaseVersion(dbPath) === version) {
      return true
    }
    if (!checkpoints && version && previous?.version === version && previous.selection === selection && databaseVersion(dbPath) === version) {
      for (const event of previous.events) acc.events.push({ ...event })
      if (previous.malformed) warnFile(acc, dbPath, `${previous.malformed} malformed message rows skipped`)
      lastDatabases.set(dbCacheKey, previous)
      return
    }
    let malformedRows = 0
    const emittedForCache: UsageEvent[] = []
    let reused = false
    for (const messageTable of messageTables) {
      const eventsBefore = acc.events.length
      const msgStmt = db.prepare(MESSAGE_SELECT[messageTable])
      const usedByBot = new Map<string, Set<number>>()
      for (const sess of sessions) {
        const botName = resolveSessionBotName(sess.directory, homeDir, forcedBotName)
        const botEntries = botName ? routingLog.byBot.get(botName) : undefined
        let botUsed = botName ? usedByBot.get(botName) : undefined
        if (botName && botEntries && !botUsed) {
          botUsed = new Set<number>()
          usedByBot.set(botName, botUsed)
        }
        const metadata = checkpoints && JSON.stringify([sess.directory, sess.title, sess.model])
        const rows = msgStmt.all(sess.id) as unknown as MessageRow[]
        for (const r of rows) {
          // 非 Bot 会话（或尚无路由日志的 Bot）直接按原快照哈希短路跳过；有路由日志的 Bot 需结合真实路由结果校验。
          const key = `${cpPrefix}:${messageTable}:${sess.id}:${r.id}`
          const baseStamp =
            metadata &&
            createHash('sha256').update(metadata).update(JSON.stringify([r.type, r.time_created])).update(r.data).digest('hex')
          if (!botEntries && baseStamp && checkpoints?.get(key) === baseStamp) {
            reused = true
            continue
          }
          let d: Record<string, unknown>
          try {
            d = JSON.parse(r.data) as Record<string, unknown>
          } catch {
            malformedRows += 1
            continue
          }
          // 角色以 JSON data.role 为准；仅当 JSON 缺少角色时才接受明确的 r.type === 'assistant'，
          // 避免 session_message.type 为非角色值（如 part/kind）时整表被静默跳过。
          const role = typeof d.role === 'string' && d.role ? d.role : r.type === 'assistant' ? 'assistant' : ''
          if (role !== 'assistant') continue
          const tokens = (d.tokens ?? {}) as Record<string, unknown>
          const cache = (tokens.cache ?? {}) as Record<string, unknown>
          const time = (d.time ?? {}) as Record<string, unknown>
          const input = nonNegativeInt(tokens.input)
          const cached = nonNegativeInt(cache.read)
          const cacheWrite = nonNegativeInt(cache.write)
          const output = nonNegativeInt(tokens.output)
          const reasoning = nonNegativeInt(tokens.reasoning)
          // 全零判断含 cacheWrite：仅缓存写入的消息也是真实用量（与快照零行判定同口径）。
          if (input + cached + cacheWrite + output + reasoning === 0) continue
          const ts = parseTimestampMs(time.created) || parseTimestampMs(r.time_created)
          // 旧会话的过期消息不推进账本进度，也不能阻止窗口内的快照补量。
          if (!ts || ts < eventStartMs) continue
          const completedTs = parseTimestampMs(time.completed) || parseTimestampMs(r.time_updated) || ts

          const modelID = typeof d.modelID === 'string' && d.modelID ? d.modelID : typeof sess.model === 'string' && sess.model ? sess.model : null
          const providerID = typeof d.providerID === 'string' && d.providerID ? d.providerID : null
          const origRawModel = modelID ? (providerID ? `${providerID}/${modelID}` : modelID) : null
          const origModel = normalizeModel(origRawModel)
          const routedModel =
            botEntries && botUsed
              ? matchRoutedModel(
                  botEntries,
                  botUsed,
                  ts,
                  completedTs,
                  input + cached,
                  cacheWrite,
                  output,
                  reasoning,
                  origModel
                )
              : null
          const normalizedRouted = routedModel ? normalizeModel(routedModel) : null
          const overrideModel = normalizedRouted && normalizedRouted !== origModel ? routedModel : null
          const effectiveStamp =
            baseStamp &&
            (overrideModel ? createHash('sha256').update(baseStamp).update(':route:').update(overrideModel).digest('hex') : baseStamp)
          if (effectiveStamp && checkpoints?.get(key) === effectiveStamp) {
            reused = true
            continue
          }

          const rawModel = overrideModel ? (providerID ? `${providerID}/${overrideModel}` : overrideModel) : origRawModel
          const tokenFields = {
            inputTokens: input + cached,
            cachedInputTokens: cached,
            cacheWriteTokens: cacheWrite,
            outputTokens: output,
            reasoningTokens: reasoning
          }
          const eventId = forcedBotName ? `${SOURCE}:${forcedBotName}:${sess.id}:${r.id}` : `${SOURCE}:${sess.id}:${r.id}`
          const event = buildUsageEvent(SOURCE, {
            id: eventId,
            dedupeKey: detailDedupeKey(SOURCE, forcedBotName ? `${forcedBotName}:${sess.id}` : sess.id, r.id, tokenFields),
            model: normalizeModel(rawModel),
            rawModel,
            timestampMs: ts,
            sessionId: forcedBotName ? `${forcedBotName}:${sess.id}` : sess.id,
            sessionTitle: sess.title,
            projectPath: sess.directory,
            projectName: forcedBotName ?? null,
            gitBranch: null,
            ...tokenFields,
            requestCount: 1,
            dataKind: 'detail',
            confidence: 'high',
            costUsd: typeof d.cost === 'number' ? d.cost : null
          })
          acc.events.push(event)
          emittedForCache.push({ ...event })
          if (effectiveStamp) checkpoints?.set(key, effectiveStamp)
        }
      }
      // 本表已产出事件即采用；为空才尝试下一张候选表（两表同有数据时不叠加，避免双计）。
      if (reused || acc.events.length > eventsBefore) break
    }
    if (malformedRows > 0) warnFile(acc, dbPath, `${malformedRows} malformed message rows skipped`)
    // 只缓存数据库明细。空库仍逐轮读外部汇总快照，失败或扫描中发生写入则放弃本次缓存。
    if (checkpoints) {
      if (databaseStamp && !malformedRows && (reused || acc.events.length) && databaseVersion(dbPath) === version) {
        checkpoints.set(dbCheckpointKey, databaseStamp)
      }
      return reused
    }
    if (version && emittedForCache.length > 0 && emittedForCache.length <= 100_000 && databaseVersion(dbPath) === version) {
      lastDatabases.set(dbCacheKey, { version, selection, events: emittedForCache, malformed: malformedRows })
    }
  } catch {
    warnFile(acc, dbPath, 'database query failed')
  } finally {
    try {
      db.close()
    } catch {
      /* 忽略关闭失败 */
    }
  }
}

/** 快照行 output/reasoning 语义判定（针对来源快照自身的 totalTokens，不是看板总量）：
 * 来源快照总量含 cacheWriteInputTokens，且 inputTokens 已含 cachedInputTokens（缓存读取不另计）。
 * 实测本机快照 totalTokens = input + cacheWrite + output + reasoning（output 不含 reasoning），保持原值；
 * 若 totalTokens = input + cacheWrite + output（output 已含 reasoning），拆出 reasoning 后再写入，
 * 保证统一事件各 Token 分类不重叠（看板总量另行计入 cacheWrite，见 protocol.ts eventTotalTokens）。
 * 判定公式遗漏 cacheWrite 会把「output 已含 reasoning 且有 cacheWrite」的行误判为不含，导致 reasoning 双计。 */
function resolveSnapshotOutput(row: Record<string, unknown>): { output: number; reasoning: number } {
  const outputRaw = nonNegativeInt(row.outputTokens)
  const reasoning = nonNegativeInt(row.reasoningOutputTokens)
  const input = nonNegativeInt(row.inputTokens)
  const cacheWrite = nonNegativeInt(row.cacheWriteInputTokens)
  const total = nonNegativeInt(row.totalTokens)
  if (reasoning > 0 && total > 0) {
    if (total === input + cacheWrite + outputRaw + reasoning) return { output: outputRaw, reasoning }
    if (total === input + cacheWrite + outputRaw) return { output: Math.max(0, outputRaw - reasoning), reasoning }
  }
  return { output: outputRaw, reasoning }
}

/** Orca OpenCode 快照兜底：inputTokens 已含 cachedInputTokens；output/reasoning 按 totalTokens 恒等式判定。 */
function scanSnapshot(homeDir: string, acc: ScanAccumulator): void {
  const file = path.join(orcaAppDataRoot(homeDir), 'orca-opencode-usage.json')
  const doc = readUsageSnapshot(file, acc)
  if (!doc) return
  const daily = Array.isArray(doc.dailyAggregates) ? (doc.dailyAggregates as Record<string, unknown>[]) : []
  const rows: Array<{ day: string | null; ts: number; sessionId: string | null; row: Record<string, unknown> }> = []
  if (daily.length > 0) {
    for (const row of daily) {
      // 统一本地日期规范化：容忍非补零格式，非法日期跳过。
      const day = normalizeDayKey(row.day)
      if (!day) continue
      const ts = new Date(`${day}T12:00:00`).getTime()
      if (Number.isFinite(ts)) rows.push({ day, ts, sessionId: null, row })
    }
  } else {
    for (const s of Array.isArray(doc.sessions) ? (doc.sessions as Record<string, unknown>[]) : []) {
      const ts = parseTimestampMs(s.lastTimestamp) || parseTimestampMs(s.firstTimestamp)
      if (!ts) continue
      const breakdown = Array.isArray(s.locationModelBreakdown)
        ? (s.locationModelBreakdown as Record<string, unknown>[])
        : Array.isArray(s.modelBreakdown)
          ? (s.modelBreakdown as Record<string, unknown>[])
          : []
      const sessionId = typeof s.sessionId === 'string' ? s.sessionId : null
      for (const row of breakdown) rows.push({ day: null, ts, sessionId, row })
    }
  }
  for (const { day, ts, sessionId, row } of rows) {
    const input = nonNegativeInt(row.inputTokens)
    const cached = nonNegativeInt(row.cachedInputTokens)
    const { output, reasoning } = resolveSnapshotOutput(row)
    const cacheWrite = nonNegativeInt(row.cacheWriteInputTokens)
    // 全零判断必须含 cacheWrite：cacheWrite-only 行是真实用量，不得被当作空行丢弃。
    if (input + cacheWrite + output + reasoning === 0) continue
    const rawModel = typeof row.modelLabel === 'string' && row.modelLabel ? row.modelLabel : typeof row.model === 'string' && row.model ? row.model : null
    const model = normalizeModel(rawModel)
    const projectLabel = typeof row.projectLabel === 'string' && row.projectLabel ? row.projectLabel : null
    const tokens = { inputTokens: input, cachedInputTokens: cached, cacheWriteTokens: cacheWrite, outputTokens: output, reasoningTokens: reasoning }
    const cost = typeof row.estimatedCostUsd === 'number' ? row.estimatedCostUsd : null
    // 项目维度必须入 id 与去重键：同日同模型的不同项目互不覆盖。
    const keyParts = [SOURCE, 'agg', day ?? sessionId ?? '-', model ?? '-', projectLabel ?? '-', tokens.inputTokens, tokens.cachedInputTokens, tokens.cacheWriteTokens, tokens.outputTokens, tokens.reasoningTokens]
    acc.events.push(
      buildUsageEvent(SOURCE, {
        id: `${SOURCE}:snapshot:${day ?? sessionId ?? 'unknown'}:${model ?? 'unknown'}:${projectLabel ?? '-'}`,
        dedupeKey: keyParts.join(':'),
        model,
        rawModel,
        timestampMs: ts,
        sessionId,
        sessionTitle: null,
        projectPath: null,
        projectName: projectLabel,
        gitBranch: null,
        ...tokens,
        requestCount: Math.max(1, nonNegativeInt(row.eventCount)),
        dataKind: 'aggregate',
        confidence: 'low',
        status: 'unknown',
        costUsd: cost
      })
    )
  }
}

export function scan(homeDir: string, options: ScanOptions): SourceScanResult {
  return guardScan(SOURCE, () => {
    const opts = resolveScanOptions(options)
    const acc = newAccumulator(options.checkpoints)
    const dbPath = defaultDbPath(homeDir, opts.opencodeDbPath)
    const localCfg = loadLocalConfig(homeDir)
    const routingLogPath = opts.opencodeRoutingLogPath ?? localCfg.opencodeRoutingLogPath
    const routingConfigPath = opts.opencodeRoutingConfigPath ?? localCfg.opencodeRoutingConfigPath
    const routingLog = loadBotRoutingLog(routingLogPath)
    const eventStartMs = options.eventStartMs ?? 0
    let anyReused = false
    if (statSafe(dbPath)?.isFile()) {
      const reused = scanDatabase({ dbPath, homeDir, opts, acc, eventStartMs, routingLog })
      if (reused) anyReused = true
    } else {
      lastDatabases.delete(`opencode:${dbPath}`)
    }
    // 未显式指定单一 opencodeDbPath 时，顺带扫描路由配置登记的独立 opencode-home 数据库
    if (!opts.opencodeDbPath) {
      for (const extra of discoverExtraBotDatabases(routingConfigPath, dbPath)) {
        const extraReused = scanDatabase({
          dbPath: extra.dbPath,
          homeDir,
          opts,
          acc,
          eventStartMs,
          routingLog,
          forcedBotName: extra.botName,
          checkpointPrefix: `opencode:extra:${extra.botName}`
        })
        if (extraReused) anyReused = true
      }
    }
    // 数据库缺失或扫描不到任何可用事件（新 schema/空库/仅用户消息）时回退 Orca 快照，避免整源丢失。
    if (!anyReused && acc.events.length === 0) scanSnapshot(homeDir, acc)
    return finalizeResult(SOURCE, acc)
  })
}
