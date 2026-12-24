// 本地请求账本。来源只读，正式用量与采集进度同事务提交，价格变化不触发重扫。
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { getRangeBounds } from './date-range.ts'
import { isUsageEvent, type AgentSource, type UsageEvent } from './protocol.ts'
import { dayModelKey } from './sources/common.ts'
import { scanAllSources, type AllSourcesResult, type SourceScanConfig } from './sources/index.ts'

/** 仅在本人私有目录建库。拒绝链接或权限异常的既有库，不自动删除或覆盖用户文件。 */
function openLedger(home: string): DatabaseSync {
  const dir = path.join(home, '.local', 'share', 'orca-usage-ledger')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const parent = fs.lstatSync(dir)
  if (!parent.isDirectory() || (process.getuid && (parent.uid !== process.getuid() || (parent.mode & 0o077)))) {
    throw new Error('用量账本目录权限异常')
  }
  const file = path.join(dir, 'usage.sqlite')
  try {
    fs.closeSync(fs.openSync(file, 'wx', 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const info = fs.lstatSync(file)
  if (!info.isFile() || info.nlink !== 1 || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new Error('用量账本文件权限异常')
  }
  return new DatabaseSync(file)
}

/** 旧明细可能已移出来源目录。沿用各来源的会话或日模型覆盖规则，避免快照再次计入。 */
function visibleEvents(db: DatabaseSync, config: SourceScanConfig): UsageEvent[] {
  const details: UsageEvent[] = []
  const fallback: UsageEvent[] = []
  const sessions = new Set<string>()
  const days = new Set<string>()
  const dailySources = new Set<AgentSource>()
  for (const row of db.prepare('SELECT source, payload FROM usage_event').iterate()) {
    if (config.enabledSources?.[row.source as AgentSource] === false) continue
    const group: unknown = JSON.parse(String(row.payload))
    if (!Array.isArray(group)) throw new Error('用量账本记录格式异常')
    for (const event of group) {
      if (!isUsageEvent(event) || event.source !== row.source) throw new Error('用量账本事件校验失败')
      if (event.dataKind === 'aggregate') {
        fallback.push(event)
        if (!event.sessionId) dailySources.add(event.source)
        continue
      }
      details.push(event)
      if (event.sessionId) sessions.add(event.source + ':' + event.sessionId)
      days.add(event.source + ':' + dayModelKey(event.timestampMs, event.model))
    }
  }
  for (const event of fallback) {
    if (event.sessionId) {
      if (sessions.has(event.source + ':' + event.sessionId) || dailySources.has(event.source)) continue
    } else if (days.has(event.source + ':' + dayModelKey(event.timestampMs, event.model))) continue
    details.push(event)
  }
  return details.sort((a, b) => a.timestampMs - b.timestampMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** 读取版本和文件进度后在写事务外解析。其他进程先提交时，放弃旧批次，重新核对来源。 */
function collect(db: DatabaseSync, home: string, config: SourceScanConfig): AllSourcesResult | null {
  const revision = () => db.prepare('PRAGMA data_version').get()!.data_version
  const before = revision()
  const previous = new Map<string, string>()
  for (const row of db.prepare('SELECT key, version FROM checkpoint').iterate()) {
    previous.set(String(row.key), String(row.version))
  }
  const now = Date.now()
  const start = config.maxAgeMs == null ? getRangeBounds('30d', now).startMs : now - config.maxAgeMs
  // 文件版本只能证明上次窗口内的数据已完整读取。向前扩大范围时重建进度，历史用量保持不变。
  const rebuild = !previous.has('windowStart') || start < Number(previous.get('windowStart'))
  if (rebuild) previous.clear()
  const options = {
    ...config, checkpoints: new Map(previous), eventStartMs: start,
    maxFilesPerSource: config.maxFilesPerSource ?? Number.MAX_SAFE_INTEGER,
    // 发现阶段留一天余量，跨夏令时或扫描中跨零点时仍由事件时间决定是否纳入。
    maxAgeMs: config.maxAgeMs ?? now - start + 86_400_000
  }
  options.checkpoints.set('windowStart', String(start))
  const scanned = scanAllSources(home, options)
  db.exec('BEGIN IMMEDIATE')
  try {
    if (revision() !== before) {
      db.exec('ROLLBACK')
      return null
    }
    // id 已含来源、会话及请求标识。dedupeKey 含 Token 数，流式结算时会变，不能当作主键。
    const save = db.prepare(`
      INSERT INTO usage_event(source, id, payload) VALUES (?, ?, ?)
      ON CONFLICT(source, id) DO UPDATE SET payload = excluded.payload
      WHERE usage_event.payload <> excluded.payload`)
    // 快照可能把同一天、同模型和项目拆成多行。整组替换后交给现有指纹去重，避免互相覆盖。
    const summaries = new Map<string, UsageEvent[]>()
    for (const event of scanned.events) {
      if (event.timestampMs < start) continue
      if (!isUsageEvent(event)) throw new Error('用量记录校验失败')
      if (event.dataKind === 'detail') {
        save.run(event.source, event.id, JSON.stringify([event]))
      } else {
        const group = summaries.get(event.id)
        if (group) group.push(event)
        else summaries.set(event.id, [event])
      }
    }
    for (const [id, group] of summaries) {
      save.run(group[0].source, id, JSON.stringify(group))
    }
    if (rebuild) db.exec('DELETE FROM checkpoint')
    const mark = db.prepare(`
      INSERT INTO checkpoint(key, version) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET version = excluded.version`)
    for (const [key, version] of options.checkpoints) {
      if (previous.get(key) !== version) mark.run(key, version)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  const events = visibleEvents(db, config)
  const active = new Set(events.map(e => e.source))
  const detailed = new Set(events.filter(e => e.dataKind === 'detail').map(e => e.source))
  for (const status of scanned.statuses) {
    if (!active.has(status.source) || status.state === 'read-failed' || status.state === 'duplicate-detected') continue
    status.state = detailed.has(status.source) ? 'loaded' : 'aggregate-only'
  }
  return { events, statuses: scanned.statuses }
}

/** 网页独立扫描与插件共享账本。写入失败交由调用端保留上次成功视图，绝不静默清库。 */
export function scanLedger(home: string, config: SourceScanConfig): AllSourcesResult {
  const db = openLedger(home)
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA trusted_schema = OFF;
      CREATE TABLE IF NOT EXISTS usage_event (
        source TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (source, id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS checkpoint (key TEXT PRIMARY KEY, version TEXT NOT NULL) WITHOUT ROWID;
    `)
    const result = collect(db, home, config) ?? collect(db, home, config)
    if (!result) throw new Error('用量账本有其他进程持续提交，请重试')
    return result
  } finally {
    db.close()
  }
}
