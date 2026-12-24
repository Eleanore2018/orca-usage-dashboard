// 会话文件只读缓存。只缓存解析状态、用量和摘要，不保存原始行。
import { createHash, type Hash } from 'node:crypto'
import fs from 'node:fs'
import { DEFAULT_MAX_FILES, parseJsonlRows, readTextBounded, warnFile, type ScanAccumulator } from './common.ts'
import type { UsageEvent } from '../protocol.ts'

interface Parser<State> {
  initial(file: string): State
  fork(state: State): State
  accept(state: State, row: Record<string, unknown>): void
  finish(state: State): { events: UsageEvent[]; merged: number }
  records(state: State): number
  maxLineBytes: number
  tailGraceMs: number
}

interface Checkpoint<State> {
  state: State
  offset: number
  malformed: number
  oversized: number
}

interface Entry<State> {
  stat: fs.BigIntStats
  digest: string
  checkpoint: Checkpoint<State>
  result: { events: UsageEvent[]; merged: number }
  malformedTail: boolean
  oversizedTail: boolean
  records: number
}

function sameVersion(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

interface ParsedFile {
  events: UsageEvent[]
  malformedLines?: number
}

/** 只保存路径及外部元数据的摘要。版本变化时继续由原解析器核对前缀或重读。 */
function fileCheckpoint(file: string, stat: fs.BigIntStats, context: string) {
  const key = createHash('sha256').update(file).digest('hex')
  const version = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs,
    createHash('sha256').update(context).digest('hex')].join(':')
  return { key, version }
}

/** 汇总快照按文件版本整体更新。只有完整可解析的版本才能跳过下一轮读取。 */
export function readUsageSnapshot(file: string, acc: ScanAccumulator): Record<string, unknown> | null {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile()) return null
  const stamp = acc.checkpoints && fileCheckpoint(file, stat, 'snapshot')
  if (stamp && acc.checkpoints?.get(stamp.key) === stamp.version) {
    acc.filesRead++
    return null
  }
  const { text, failure } = readTextBounded(file, 64 * 1024 * 1024)
  if (text == null) {
    warnFile(acc, file, failure === 'too-large' ? 'file exceeds size limit' : 'snapshot unreadable')
    return null
  }
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    warnFile(acc, file, 'snapshot malformed JSON')
    return null
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    warnFile(acc, file, 'snapshot malformed JSON')
    return null
  }
  if (stamp && sameVersion(stat, fs.statSync(file, { bigint: true }))) {
    acc.checkpoints?.set(stamp.key, stamp.version)
  }
  acc.filesRead++
  return doc as Record<string, unknown>
}

/** 整文件适配器只复用未变文件。目录筛选和外部索引每轮重读，依赖的元数据变化也要重新解析。 */
export function cachedFileReader() {
  type Cached = { stat: fs.BigIntStats; context: string; result: ParsedFile }
  let previous = new Map<string, Cached>()
  return function readFiles<T extends { file: string }>(
    items: T[], maxBytes: number, acc: ScanAccumulator,
    contextOf: (item: T) => string,
    parse: (item: T, text: string, context: string) => ParsedFile | null
  ) {
    const next = new Map<string, Cached>()
    let count = 0
    for (const item of items) {
      const { file } = item
      let fd: number | undefined
      try {
        fd = fs.openSync(file, 'r')
        const stat = fs.fstatSync(fd, { bigint: true })
        if (!stat.isFile()) throw new Error('not a regular file')
        if (stat.size > maxBytes) {
          warnFile(acc, file, 'file exceeds size limit')
          continue
        }
        const context = contextOf(item)
        const old = previous.get(file)
        const stamp = acc.checkpoints && fileCheckpoint(file, stat, context)
        if (stamp && acc.checkpoints?.get(stamp.key) === stamp.version) {
          acc.filesRead++
          continue
        }
        const hit = old && sameVersion(old.stat, stat) && old.context === context
        let result: ParsedFile | null
        if (hit) result = old.result
        else {
          // 仅读取打开时的长度，扫描期间追加的内容留到下次处理。
          const data = Buffer.allocUnsafe(Number(stat.size))
          for (let pos = 0; pos < data.length;) {
            pos += readBlock(fd, data.subarray(pos), pos, data.length).length
          }
          result = parse(item, data.toString('utf8'), context)
        }
        if (!result) {
          warnFile(acc, file, 'malformed JSON')
          continue
        }
        const stable = hit || sameVersion(stat, fs.fstatSync(fd, { bigint: true }))
        if (stamp && stable && !result.malformedLines) acc.checkpoints?.set(stamp.key, stamp.version)
        if (stable &&
            result.events.length <= 20_000 && count + result.events.length <= 100_000 && next.size < DEFAULT_MAX_FILES) {
          next.set(file, { stat, context, result })
          count += result.events.length
        }
        acc.filesRead++
        if (result.malformedLines) warnFile(acc, file, `${result.malformedLines} malformed lines skipped`)
        for (const event of result.events) acc.events.push({ ...event })
      } catch {
        warnFile(acc, file, 'file unreadable')
      } finally {
        if (fd !== undefined) fs.closeSync(fd)
      }
    }
    previous = next
  }
}

/** 固定打开时的长度，短读继续，提前 EOF 则放弃本轮，避免混入不完整结果。 */
function readBlock(fd: number, block: Buffer, start: number, end: number): Buffer {
  const n = fs.readSync(fd, block, 0, Math.min(block.length, end - start), start)
  if (!n) throw new Error('session shortened during scan')
  return block.subarray(0, n)
}

/** 单凭文件变大无法排除原地重写。校验全部旧字节，只有匹配时才能沿用旧解析状态。 */
function verifyPrefix(fd: number, length: number, digest: string, block: Buffer): Hash | null {
  const hash = createHash('sha256')
  for (let pos = 0; pos < length;) {
    const bytes = readBlock(fd, block, pos, length)
    hash.update(bytes)
    pos += bytes.length
  }
  return hash.copy().digest('hex') === digest ? hash : null
}

/** 仅在换行处推进检查点。无换行的完整记录立即显示，追加时从该行开头重新解码。 */
function parseFile<S>(fd: number, file: string, stat: fs.BigIntStats, parser: Parser<S>, old?: Entry<S>): Entry<S> {
  const size = Number(stat.size)
  const block = Buffer.allocUnsafe(64 * 1024)
  const prefix = old && old.stat.dev === stat.dev && old.stat.ino === stat.ino && old.stat.size < stat.size
    ? verifyPrefix(fd, Number(old.stat.size), old.digest, block) : null
  const hash = prefix ?? createHash('sha256')
  const hashed = prefix && old ? Number(old.stat.size) : 0
  // 旧条目已从缓存移走，失败时丢弃整个状态。对外返回的事件都是副本。
  const cp = prefix && old ? old.checkpoint : { state: parser.initial(file), offset: 0, malformed: 0, oversized: 0 }
  let final = cp.state
  let malformedTail = false
  let oversizedTail = false
  let parts: Buffer[] = []
  let length = 0
  for (let pos = cp.offset; pos < size;) {
    const bytes = readBlock(fd, block, pos, size)
    if (pos + bytes.length > hashed) hash.update(bytes.subarray(Math.max(0, hashed - pos)))
    for (let start = 0; start < bytes.length;) {
      const lf = bytes.indexOf(10, start)
      const end = lf < 0 ? bytes.length : lf
      const piece = bytes.subarray(start, end)
      length += piece.length
      if (lf < 0 && pos + end < size) {
        if (length <= parser.maxLineBytes) parts.push(Buffer.from(piece))
        break
      }
      if (length > parser.maxLineBytes) {
        if (lf < 0) oversizedTail = true
        else cp.oversized++
      } else {
        const line = parts.length ? Buffer.concat([...parts, piece], length) : piece
        const parsed = parseJsonlRows(line.toString('utf8'))
        if (lf < 0) malformedTail = parsed.malformedLines > 0
        else cp.malformed += parsed.malformedLines
        if (parsed.rows.length) {
          if (lf < 0) final = parser.fork(cp.state)
          parser.accept(final, parsed.rows[0])
        }
      }
      if (lf >= 0) cp.offset = pos + lf + 1
      length = 0
      parts = []
      start = end + 1
    }
    pos += bytes.length
  }
  return {
    stat, digest: hash.digest('hex'), checkpoint: cp, result: parser.finish(final),
    malformedTail, oversizedTail, records: parser.records(final)
  }
}

/** 每来源独立缓存。同步扫描按打开的文件描述符校验，避免路径轮换、跨目录或限额变化复用旧内容。 */
export function sessionReader<S>(parser: Parser<S>) {
  const entries = new Map<string, Entry<S>>()
  let records = 0

  function remove(file: string) {
    const old = entries.get(file)
    if (old) records -= old.records
    entries.delete(file)
    return old
  }

  function read(file: string, maxBytes: number | undefined, acc: ScanAccumulator) {
    const old = remove(file)
    let fd: number | undefined
    try {
      fd = fs.openSync(file, 'r')
      const stat = fs.fstatSync(fd, { bigint: true })
      if (!stat.isFile()) throw new Error('not a regular file')
      if (maxBytes !== undefined && stat.size > maxBytes) {
        warnFile(acc, file, 'file exceeds size limit')
        return
      }
      const hit = old && sameVersion(old.stat, stat)
      const stamp = acc.checkpoints && fileCheckpoint(file, stat, '')
      if (stamp && acc.checkpoints?.get(stamp.key) === stamp.version) {
        if (hit) {
          entries.set(file, old)
          records += old.records
        }
        acc.filesRead++
        return
      }
      const entry = hit ? old : parseFile(fd, file, stat, parser, old)
      // 扫描中发生追加时，本轮只显示打开时的前缀，下一轮重新核对后再缓存。
      const stable = hit || sameVersion(stat, fs.fstatSync(fd, { bigint: true }))
      if (stable && entry.records <= 20_000 && entries.size < DEFAULT_MAX_FILES && records + entry.records <= 100_000) {
        entries.set(file, entry)
        records += entry.records
      }
      const age = Date.now() - Number(stat.mtimeMs)
      const reportTail = parser.tailGraceMs === 0 || age >= parser.tailGraceMs || age < -parser.tailGraceMs
      const malformed = entry.checkpoint.malformed + Number(entry.malformedTail && reportTail)
      const oversized = entry.checkpoint.oversized + Number(entry.oversizedTail)
      // 半行仍需在宽限期后重新检查，不能把损坏或未稳定的结果标为已完成。
      if (stamp && stable && !malformed && !oversized && !entry.malformedTail) {
        acc.checkpoints?.set(stamp.key, stamp.version)
      }
      if (malformed) warnFile(acc, file, `${malformed} malformed lines skipped`)
      if (oversized) warnFile(acc, file, `${oversized} oversized lines skipped`)
      acc.filesRead++
      acc.mergedRecordCount += entry.result.merged
      for (const event of entry.result.events) acc.events.push({ ...event })
    } catch {
      remove(file)
      warnFile(acc, file, 'file unreadable')
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
  }

  return (files: { file: string }[], maxBytes: number | undefined, acc: ScanAccumulator) => {
    const active = new Set(files.map(item => item.file))
    for (const file of entries.keys()) if (!active.has(file)) remove(file)
    for (const item of files) read(item.file, maxBytes, acc)
  }
}
