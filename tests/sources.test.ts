// 六类来源适配器与编排的合成夹具测试：只使用临时目录里的合成记录，绝不读取用户真实私有会话文件。
// 约束：inputTokens 已含 cachedInputTokens，缓存写入与推理单列，合计遵循 eventTotalTokens。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { execFile, spawnSync } from 'node:child_process'
import { scanUsage } from '../src/usage-scan.ts'
import { getRangeBounds } from '../src/date-range.ts'
import type { AgentSource, UsageEvent } from '../src/protocol.ts'
import { eventTotalTokens, SOURCE_LABELS } from '../src/protocol.ts'
import { scanAllSources, type ScanOptions, type SourceScanConfig } from '../src/sources/index.ts'
import { orcaAppDataRoot } from '../src/sources/common.ts'
import { scan as scanAntigravity } from '../src/sources/antigravity.ts'
import { scan as scanClaude } from '../src/sources/claude.ts'
import { scan as scanCodex } from '../src/sources/codex.ts'
import { scan as scanOpencode } from '../src/sources/opencode.ts'
import { scan as scanGemini } from '../src/sources/gemini.ts'
import { scan as scanPi } from '../src/sources/pi.ts'

const DAY = 86_400_000
// 夹具基准时间固定，避免断言与写入之间 Date.now() 漂移导致毫秒级抖动。
const BASE_MS = Date.now() - DAY

function freshHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-sources-test-'))
  test.after(() => fs.rmSync(home, { recursive: true, force: true }))
  return home
}

function writeJsonl(file: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n')
}

function writeJson(file: string, doc: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc))
}

function orcaRoot(home: string): string {
  return orcaAppDataRoot(home)
}

function recentIso(offsetMs = 0): string {
  return new Date(BASE_MS + offsetMs).toISOString()
}

function recentMs(offsetMs = 0): number {
  return BASE_MS + offsetMs
}

function localDayKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function assertValidEvent(event: UsageEvent, source: AgentSource): void {
  assert.equal(event.source, source)
  assert.ok(Number.isFinite(event.timestampMs) && event.timestampMs > 0, 'timestampMs must be positive')
  for (const field of ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens'] as const) {
    assert.ok(Number.isFinite(event[field]) && event[field] >= 0, `${field} must be non-negative`)
  }
  assert.ok(event.cachedInputTokens <= event.inputTokens, 'cachedInputTokens must be included in inputTokens')
  assert.ok(event.requestCount >= 1)
  assert.ok(event.id.length > 0)
  assert.ok(event.dedupeKey.length > 0)
  assert.ok(event.costUsd === null || Number.isFinite(event.costUsd))
}

// ---------- Antigravity ----------

function agyBrainDir(home: string): string {
  return path.join(home, '.gemini', 'antigravity-cli', 'brain')
}

function seedAntigravity(home: string, convId: string, rows: unknown[]): string {
  const file = path.join(agyBrainDir(home), convId, '.system_generated', 'logs', 'transcript_full.jsonl')
  writeJsonl(file, rows)
  return file
}

function agyUsageRow(step: number, model: string, input: number, cached: number, output: number): Record<string, unknown> {
  // 源口径：input_tokens 不含 cache_read_tokens，统一事件需并入一次。
  return {
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: recentIso(step * 1000),
    model,
    input_tokens: input,
    cache_read_tokens: cached,
    output_tokens: output
  }
}

test('unchanged transcripts and chats reuse parsed events but follow index, project and file changes', t => {
  const home = freshHome()
  const agy = seedAntigravity(home, 'conv-cache', [agyUsageRow(1, 'm', 11, 0, 1)])
  const chat = seedGemini(home, 'demo.json', { startTime: recentIso(), messages: [{ tokens: { input: 12 } }] })
  const piRow = { type: 'message', timestamp: recentIso(), message: { role: 'assistant', usage: { input: 13 } } }
  const pi = seedPi(home, 'demo.jsonl', [piRow])
  const scans = [scanAntigravity, scanGemini, scanPi]
  for (const scan of scans) scan(home, {}).events[0].inputTokens = 99
  const parse = t.mock.method(JSON, 'parse')
  assert.deepEqual(scans.map(scan => scan(home, {}).events[0].inputTokens), [11, 12, 13])
  assert.equal(parse.mock.callCount(), 0)
  parse.mock.restore()

  const db = new DatabaseSync(path.join(agyBrainDir(home), '..', 'conversation_summaries.db'))
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT)')
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run('conv-cache', 'new title', '["file:///repo"]')
  } finally { db.close() }
  assert.equal(scanAntigravity(home, {}).events[0].sessionTitle, 'new title')
  fs.writeFileSync(path.join(path.dirname(chat), '..', '.project_root'), '/changed')
  assert.equal(scanGemini(home, {}).events[0].projectPath, '/changed')
  writeAppend(agy, [agyUsageRow(2, 'm', 22, 0, 1)])
  writeAppend(pi, [piRow])
  writeJson(chat, '{broken')
  assert.equal(scanAntigravity(home, {}).events.length, 2)
  assert.equal(scanPi(home, {}).events.length, 2)
  assert.equal(scanGemini(home, {}).status.state, 'read-failed')
  for (const scan of scans) assert.equal(scan(home, { maxFileBytes: 1 }).status.state, 'read-failed')
})

test('antigravity parses transcript turns with cache read included in input', () => {
  const home = freshHome()
  seedAntigravity(home, 'conv-a', [
    { step_index: 0, type: 'USER_INPUT', created_at: recentIso(), text: 'synthetic request' },
    agyUsageRow(1, 'antigravity/gemini-4-pro', 100, 40, 30)
  ])
  const result = scanAntigravity(home, {})
  assert.equal(result.source, 'antigravity')
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'antigravity')
  assert.equal(e.dataKind, 'detail')
  assert.equal(e.sessionId, 'conv-a')
  assert.equal(e.model, 'gemini-4-pro')
  assert.equal(e.rawModel, 'antigravity/gemini-4-pro')
  assert.equal(e.inputTokens, 140)
  assert.equal(e.cachedInputTokens, 40)
  assert.equal(e.outputTokens, 30)
  assert.equal(e.timestampMs, Date.parse(recentIso(1000)))
  assert.equal(result.filesRead, 1)
})

test('antigravity reads Orca agy-sessions homes alongside the local CLI home', () => {
  const home = freshHome()
  const convId = 'conv-orca'
  const file = path.join(orcaRoot(home), 'agy-sessions', 'home-1', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
  writeJsonl(file, [agyUsageRow(1, 'gemini-4-pro', 50, 10, 5)])
  const result = scanAntigravity(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].sessionId, convId)
})

test('antigravity reads standalone ~/.gemini/antigravity/brain and strips ccs-* route prefixes', () => {
  const home = freshHome()
  const standaloneFile = path.join(home, '.gemini', 'antigravity', 'brain', 'conv-ide', '.system_generated', 'logs', 'transcript.jsonl')
  const mirroredCliFile = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-ide', '.system_generated', 'logs', 'transcript.jsonl')
  writeJsonl(standaloneFile, [
    agyUsageRow(1, 'ccs-p9e7646/gpt-5', 120, 30, 40),
    agyUsageRow(2, 'MODEL_PLACEHOLDER_M532', 50, 0, 10)
  ])
  writeJsonl(mirroredCliFile, [agyUsageRow(1, 'ccs-p9e7646/gpt-5', 120, 30, 40)])
  const result = scanAntigravity(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 2)
  assert.equal(result.events[0].sessionId, 'conv-ide')
  assert.equal(result.events[0].model, 'gpt-5')
  assert.equal(result.events[0].rawModel, 'ccs-p9e7646/gpt-5')
  assert.equal(result.events[1].model, null)
  assert.equal(result.events[1].rawModel, 'MODEL_PLACEHOLDER_M532')
})

test('antigravity skips malformed lines and counts a file-level parse warning', () => {
  const home = freshHome()
  seedAntigravity(home, 'conv-b', ['{broken json', agyUsageRow(1, 'gemini-4-pro', 20, 0, 5)])
  const result = scanAntigravity(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  assert.ok(result.errorMessage && result.errorMessage.includes('transcript_full.jsonl'))
})

test('antigravity emits a low-confidence aggregate when only totals are exposed', () => {
  const home = freshHome()
  seedAntigravity(home, 'conv-c', [
    { step_index: 0, type: 'USAGE_TOTALS', total_input_tokens: 200, total_cache_read_tokens: 50, total_output_tokens: 60 }
  ])
  const result = scanAntigravity(home, {})
  assert.equal(result.status.state, 'aggregate-only')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'antigravity')
  assert.equal(e.dataKind, 'aggregate')
  assert.equal(e.confidence, 'low')
  assert.equal(e.inputTokens, 250)
  assert.equal(e.cachedInputTokens, 50)
  assert.equal(e.outputTokens, 60)
})

// ---------- Claude Code ----------

function claudeFile(home: string, project: string, sessionId: string, rows: unknown[]): string {
  const file = path.join(home, '.claude', 'projects', project, `${sessionId}.jsonl`)
  writeJsonl(file, rows)
  return file
}

function claudeAssistantRow(msgId: string, model: string, input: number, cacheRead: number, cacheWrite: number, output: number): Record<string, unknown> {
  return {
    type: 'assistant',
    uuid: `uuid-${msgId}`,
    timestamp: recentIso(2000),
    sessionId: 'claude-session-1',
    cwd: '/tmp/demo',
    gitBranch: 'main',
    message: {
      id: msgId,
      role: 'assistant',
      model,
      usage: {
        input_tokens: input,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheWrite,
        output_tokens: output
      }
    }
  }
}

test('claude uses settled Qwen input over provisional usage in either order and keeps unfinished input', () => {
  const home = freshHome()
  const provisional = (id: string) => {
    const row = claudeAssistantRow(id, 'qwen4-max', 144038, 0, 0, 0)
    const message = row.message as { usage: Record<string, unknown> }
    message.usage.claude_cache_creation_5_m_tokens = 0
    return row
  }
  claudeFile(home, 'demo', 'qwen', [
    { ...provisional('chatcmpl-bad'), message: { id: 'chatcmpl-bad', model: 'qwen4-max', usage: 'invalid' } },
    provisional('chatcmpl-a'),
    claudeAssistantRow('chatcmpl-a', 'qwen4-max', 6, 0, 265240, 504),
    claudeAssistantRow('chatcmpl-b', 'qwen4-max', 100000, 90000, 0, 504),
    provisional('chatcmpl-b'),
    provisional('chatcmpl-c')
  ])
  const { events } = scanClaude(home, {})
  assert.deepEqual(events.map(e => e.inputTokens).sort((a, b) => a - b), [6, 100000, 144038])
  assert.equal(events.find(e => e.id.endsWith('chatcmpl-a'))?.cacheWriteTokens, 265240)
})

test('claude counts cached Qwen chat input once after merging chunks and preserves split usage', () => {
  const home = freshHome()
  claudeFile(home, 'demo', 'qwen', [
    claudeAssistantRow('chatcmpl-a', 'qwen4-max', 978638, 0, 0, 0),
    claudeAssistantRow('chatcmpl-a', 'qwen4-max', 978638, 978176, 0, 156),
    claudeAssistantRow('msg_b', 'qwen4-max', 1000, 800, 0, 1),
    claudeAssistantRow('chatcmpl-c', 'qwen4-max', 1000, 800, 100, 1),
    claudeAssistantRow('chatcmpl-d', 'qwen4-max', 6, 800, 0, 1),
    claudeAssistantRow('chatcmpl-e', 'claude-sonnet-4-5', 1000, 800, 0, 1)
  ])
  const { events } = scanClaude(home, {})
  assert.equal(events.length, 5)
  const qwen = events.find(e => e.id.endsWith('chatcmpl-a'))!
  assert.equal(qwen.inputTokens, 978638)
  assert.equal(qwen.cachedInputTokens, 978176)
  assert.deepEqual(events.map(e => e.inputTokens).sort((a, b) => a - b), [806, 1800, 1800, 1800, 978638])
})

test('claude parses assistant usage with cache read folded into input and cache write separate', () => {
  const home = freshHome()
  claudeFile(home, '-tmp-demo', 'claude-session-1', [
    { type: 'user', timestamp: recentIso(), sessionId: 'claude-session-1', message: { role: 'user', content: 'synthetic question' } },
    claudeAssistantRow('msg_1', 'anthropic/claude-sonnet-4-5-20250929', 100, 40, 20, 30)
  ])
  const result = scanClaude(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'claude')
  assert.equal(e.dataKind, 'detail')
  assert.equal(e.sessionId, 'claude-session-1')
  assert.equal(e.model, 'claude-sonnet-4-5')
  assert.equal(e.rawModel, 'anthropic/claude-sonnet-4-5-20250929')
  assert.equal(e.inputTokens, 140)
  assert.equal(e.cachedInputTokens, 40)
  assert.equal(e.cacheWriteTokens, 20)
  assert.equal(e.outputTokens, 30)
  assert.equal(e.projectPath, '/tmp/demo')
  assert.equal(e.projectName, 'demo')
  assert.equal(e.gitBranch, 'main')
})

test('claude skips parsing unchanged history and merges appended chunks using final session metadata', t => {
  const home = freshHome()
  const first = claudeAssistantRow('msg-1', 'claude-sonnet-4-5', 12, 4, 3, 2)
  const file = claudeFile(home, 'demo', 'one', [first])
  const cold = scanClaude(home, {})
  cold.events[0].inputTokens = 999
  const parser = t.mock.method(JSON, 'parse')
  const warm = scanClaude(home, {})
  assert.equal(warm.events[0].inputTokens, 16)
  assert.equal(parser.mock.callCount(), 0)
  writeAppend(file, [claudeAssistantRow('msg-1', 'claude-sonnet-4-5', 11, 1, 2, 9),
    { sessionId: 'updated', cwd: '/repo/new', gitBranch: 'feature' }])
  const next = scanClaude(home, {})
  assert.equal(parser.mock.callCount(), 2)
  assert.equal(next.mergedRecordCount, 1)
  assert.deepEqual(next.events.map(e => [e.sessionId, e.projectPath, e.gitBranch, e.inputTokens, e.outputTokens]),
    [['updated', '/repo/new', 'feature', 16, 9]])
  assert.equal(warm.events[0].outputTokens, 2)
})

/** 只追加合成数据，不改写夹具的已有字节。 */
function writeAppend(file: string, rows: unknown[]) {
  fs.appendFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
}

test('claude merges streaming chunks of the same message id without double counting', () => {
  const home = freshHome()
  claudeFile(home, '-tmp-demo', 'claude-session-1', [
    claudeAssistantRow('msg_1', 'claude-sonnet-4-5', 100, 40, 20, 10),
    claudeAssistantRow('msg_1', 'claude-sonnet-4-5', 100, 40, 20, 30)
  ])
  const result = scanClaude(home, {})
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].outputTokens, 30)
  // 修复轮1-Important5：正常流式分片合并是记录内合并，不得误报跨记录重复。
  assert.equal(result.duplicateCandidateCount, 0)
  assert.equal(result.mergedRecordCount, 1)
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.status.duplicateCount, 0)
})

test('claude ignores malformed lines with a file warning and keeps other files readable', () => {
  const home = freshHome()
  claudeFile(home, '-tmp-demo', 'claude-session-1', ['not json at all', claudeAssistantRow('msg_1', 'claude-sonnet-4-5', 10, 0, 0, 5)])
  claudeFile(home, '-tmp-other', 'claude-session-2', [claudeAssistantRow('msg_2', 'claude-sonnet-4-5', 20, 0, 0, 6)])
  const result = scanClaude(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 2)
  assert.equal(result.filesRead, 2)
  assert.ok(result.errorMessage && result.errorMessage.includes('claude-session-1.jsonl'))
})

test('claude falls back to the Orca usage snapshot aggregate when detail files are absent', () => {
  const home = freshHome()
  const day = localDayKey(recentMs())
  writeJson(path.join(orcaRoot(home), 'orca-claude-usage.json'), {
    schemaVersion: 7,
    sessions: [],
    dailyAggregates: [
      {
        day,
        model: 'claude-sonnet-4-5',
        projectLabel: 'demo',
        turnCount: 3,
        inputTokens: 100,
        cacheReadTokens: 40,
        cacheWriteTokens: 20,
        cacheWrite1hTokens: 5,
        outputTokens: 30
      }
    ]
  })
  const result = scanClaude(home, {})
  assert.equal(result.status.state, 'aggregate-only')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'claude')
  assert.equal(e.dataKind, 'aggregate')
  assert.equal(e.confidence, 'low')
  assert.equal(e.inputTokens, 140)
  assert.equal(e.cachedInputTokens, 40)
  assert.equal(e.cacheWriteTokens, 25)
  assert.equal(e.outputTokens, 30)
  assert.equal(e.requestCount, 3)
  assert.equal(e.projectName, 'demo')
})

test('claude snapshot days already covered by detail files are not re-added', () => {
  const home = freshHome()
  const day = localDayKey(recentMs(2000))
  claudeFile(home, '-tmp-demo', 'claude-session-1', [claudeAssistantRow('msg_1', 'claude-sonnet-4-5', 100, 40, 20, 30)])
  writeJson(path.join(orcaRoot(home), 'orca-claude-usage.json'), {
    schemaVersion: 7,
    sessions: [],
    dailyAggregates: [
      { day, model: 'claude-sonnet-4-5', turnCount: 3, inputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 20, outputTokens: 30 }
    ]
  })
  const result = scanClaude(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].dataKind, 'detail')
})

// ---------- Codex ----------

function codexFile(home: string, name: string, rows: unknown[]): string {
  const file = path.join(home, '.codex', 'sessions', '2026', '12', '11', name)
  writeJsonl(file, rows)
  return file
}

function codexUsageRow(total: number, input: number, cached: number, output: number, reasoning: number): Record<string, unknown> {
  // 源口径：input_tokens 已含 cached；output_tokens 已含 reasoning，统一事件需拆出单列。
  return {
    type: 'token_usage_record',
    timestamp: recentIso(3000),
    payload: {
      usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        cache_write_input_tokens: 0,
        output_tokens: output + reasoning,
        reasoning_output_tokens: reasoning,
        total_tokens: input + output + reasoning
      },
      thread_token_usage: { total_tokens: total }
    }
  }
}

test('codex parses only appended rows and keeps cumulative dedupe and turn context', t => {
  const home = freshHome()
  const first = codexUsageRow(100, 90, 5, 10, 0)
  const file = codexFile(home, 'ongoing.jsonl', [
    { type: 'session_meta', payload: { id: 'session', git: { branch: 'main' } } },
    { type: 'turn_context', payload: { model: 'first', cwd: '/repo' } }, first
  ])
  const cold = scanCodex(home, {})
  cold.events[0].inputTokens = 0
  const parser = t.mock.method(JSON, 'parse')
  assert.equal(scanCodex(home, {}).events[0].inputTokens, 90)
  assert.equal(parser.mock.callCount(), 0)
  writeAppend(file, [first, codexUsageRow(110, 10, 1, 0, 0),
    { type: 'turn_context', payload: { model: 'second' } }, codexUsageRow(120, 9, 1, 1, 0)])
  const next = scanCodex(home, {})
  assert.equal(parser.mock.callCount(), 4)
  assert.equal(next.mergedRecordCount, 1)
  assert.deepEqual(next.events.map(e => e.model), ['first', 'first', 'second'])
  assert.ok(next.events.every(e => e.sessionId === 'session' && e.projectPath === '/repo' && e.gitBranch === 'main'))
  assert.equal(cold.events.length, 1)
})

for (const source of ['claude', 'codex'] as const) {
  const scan = source === 'claude' ? scanClaude : scanCodex
  const row = (n: number) => source === 'claude'
    ? claudeAssistantRow('msg-' + n, '模型', n, 0, 0, 1)
    : codexUsageRow(n, n, 0, 0, 0)
  const create = (home: string) => source === 'claude'
    ? claudeFile(home, 'demo', 'one', [row(1)]) : codexFile(home, 'one.jsonl', [row(1)])

  test(source + ' invalidates changed history, truncation, replacement, limits and deletion', () => {
    const home = freshHome()
    const file = create(home)
    const counts = () => scan(home, {}).events.map(e => e.inputTokens)
    assert.deepEqual(counts(), [1])
    assert.match(scan(home, { maxFileBytes: 1 }).errorMessage ?? '', /size limit/)
    assert.deepEqual(counts(), [1])
    // 同 inode 且变长，第一行被覆盖，后缀与旧内容相同时也不得当作追加。
    const padding = { ignored: 'x'.repeat(150000) }
    writeAppend(file, [padding])
    assert.deepEqual(counts(), [1])
    writeJsonl(file, [row(2), padding, row(3)])
    assert.deepEqual(counts(), [2, 3])
    writeJsonl(file, [row(4)])
    assert.deepEqual(counts(), [4])
    writeJsonl(file + '.new', [row(5)])
    fs.renameSync(file + '.new', file)
    assert.deepEqual(counts(), [5])
    fs.unlinkSync(file)
    assert.deepEqual(counts(), [])
    writeJsonl(file, [row(6)])
    assert.deepEqual(counts(), [6])
  })

  test(source + ' replays only the uncommitted tail, including split UTF-8 and a formerly valid last line', () => {
    const home = freshHome()
    const file = create(home)
    const bytes = Buffer.from(JSON.stringify({ ...row(2), extra: '测试' }))
    const split = bytes.indexOf('测') + 1
    fs.appendFileSync(file, bytes.subarray(0, split))
    assert.equal(scan(home, {}).events.length, 1)
    fs.appendFileSync(file, bytes.subarray(split))
    assert.deepEqual(scan(home, {}).events.map(e => e.inputTokens), [1, 2])
    fs.appendFileSync(file, 'bad\r\n')
    writeAppend(file, [row(3)])
    const result = scan(home, {})
    assert.deepEqual(result.events.map(e => e.inputTokens), [1, 3])
    assert.match(result.errorMessage ?? '', /1 malformed/)
    assert.equal(scan(home, {}).mergedRecordCount, 0)
  })
}

test('codex streams files over 64 MiB, preserves split UTF-8, merges calls and invalidates cached data', (t) => {
  const home = freshHome()
  const file = codexFile(home, 'large.jsonl', [])
  const prefix = '{"type":"turn_context","payload":{"model":"'
  fs.writeFileSync(file, ' '.repeat(65535 - prefix.length) + prefix + '模型"}}\r\n')
  const row = JSON.stringify(codexUsageRow(180, 100, 40, 30, 10))
  fs.appendFileSync(file, row + '\n')
  const block = '{"type":"other","data":"' + 'x'.repeat(1024 * 1024) + '"}\n'
  for (let i = 0; i < 64; i++) fs.appendFileSync(file, block)
  fs.appendFileSync(file, row + '\n' + JSON.stringify(codexUsageRow(200, 20, 0, 0, 0)))
  for (let i = 0; i < 2; i++) {
    const result = scanCodex(home, {})
    assert.equal(result.errorMessage, null)
    assert.deepEqual(result.events.map(e => [e.rawModel, e.inputTokens]), [['模型', 100], ['模型', 20]])
    assert.equal(result.mergedRecordCount, 1)
    result.events[0].inputTokens = 0
  }
  assert.equal(scanCodex(home, { maxFileBytes: 1024 }).events.length, 0)
  fs.appendFileSync(file, '\n' + JSON.stringify(codexUsageRow(230, 30, 0, 0, 0)))
  assert.deepEqual(scanCodex(home, {}).events.map(e => e.inputTokens), [100, 20, 30])
  // 不触碰文件版本，仅推进时钟，验证缓存命中不会把半行告警永久隐藏。
  fs.appendFileSync(file, '\n{"type":')
  const written = fs.statSync(file).mtimeMs
  const clock = t.mock.method(Date, 'now', () => Math.ceil(written) + 1000)
  assert.equal(scanCodex(home, {}).errorMessage, null)
  clock.mock.mockImplementation(() => Math.ceil(written) + 11_000)
  assert.match(scanCodex(home, {}).errorMessage ?? '', /1 malformed/)
  clock.mock.restore()
  writeJsonl(file, [codexUsageRow(5, 5, 0, 0, 0)])
  assert.deepEqual(scanCodex(home, {}).events.map(e => e.inputTokens), [5])
})

test('codex skips oversized and broken lines but keeps later records without leaking text', () => {
  const home = freshHome()
  codexFile(home, 'mixed.jsonl', ['{"value":"private' + 'x'.repeat(9 * 1024 * 1024) + '"}', '{private', codexUsageRow(60, 60, 0, 0, 0)])
  const result = scanCodex(home, {})
  assert.equal(result.events.length, 1)
  assert.match(result.errorMessage ?? '', /1 oversized/)
  assert.match(result.errorMessage ?? '', /1 malformed/)
  assert.doesNotMatch(result.errorMessage ?? '', /private/)
})

test('codex only valid calls reserve cumulative totals for deduplication', () => {
  const home = freshHome()
  codexFile(home, 'twins.jsonl', [
    { ...codexUsageRow(20, 20, 0, 0, 0), timestamp: 'invalid' },
    codexUsageRow(20, 20, 0, 0, 0),
    codexUsageRow(30, 0, 0, 0, 0),
    { type: 'event_msg', timestamp: recentIso(), payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: 10 }, total_token_usage: { total_tokens: 30 }
    } } },
    codexUsageRow(20, 20, 0, 0, 0)
  ])
  const result = scanCodex(home, {})
  assert.deepEqual(result.events.map(eventTotalTokens).sort((a, b) => a - b), [10, 20])
  assert.equal(result.mergedRecordCount, 1)
})

test('codex keeps cache-write-only calls and counts identical copies once', () => {
  const home = freshHome()
  const row = { type: 'token_usage_record', timestamp: recentIso(), payload: {
    usage: { cache_write_input_tokens: 7 }, thread_token_usage: { total_tokens: 7 }
  } }
  codexFile(home, 'cache.jsonl', [row, row])
  const result = scanCodex(home, {})
  assert.deepEqual(result.events.map(eventTotalTokens), [7])
  assert.equal(result.mergedRecordCount, 1)
})

test('codex matches UUIDs case-insensitively in both directions without folding opaque session IDs', () => {
  const home = freshHome()
  const id = '019c0000-0000-7000-8000-000000000abc'
  const other = id.slice(0, -1) + 'd'
  for (const sid of [id.toUpperCase(), other, 'Opaque']) {
    codexFile(home, sid + '.jsonl', [{ type: 'session_meta', payload: { id: sid } }, codexUsageRow(10, 10, 0, 0, 0)])
  }
  writeJson(path.join(orcaRoot(home), 'orca-codex-usage.json'), {
    sessions: [id, other.toUpperCase(), 'opaque'].map(sessionId => ({
      sessionId, lastTimestamp: recentIso(), modelBreakdown: [{ model: 'gpt-5', inputTokens: 10 }]
    }))
  })
  const events = scanCodex(home, {}).events
  assert.deepEqual(events.map(e => e.sessionId).sort(), [id, other, 'Opaque', 'opaque'].sort())
  assert.deepEqual(events.filter(e => e.dataKind === 'aggregate').map(e => e.sessionId), ['opaque'])
})

test('codex defers only fresh incomplete tails, then parses appends or warns on stale corruption', () => {
  const home = freshHome()
  const file = codexFile(home, 'writing.jsonl', [codexUsageRow(10, 10, 0, 0, 0)])
  const line = JSON.stringify(codexUsageRow(20, 10, 0, 0, 0))
  fs.appendFileSync(file, line.slice(0, -2))
  const pending = scanCodex(home, {})
  assert.equal(pending.errorMessage, null)
  assert.equal(pending.events.length, 1)
  fs.appendFileSync(file, line.slice(-2))
  assert.equal(scanCodex(home, {}).events.length, 2)
  fs.appendFileSync(file, '\n{broken')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(file, old, old)
  assert.match(scanCodex(home, {}).errorMessage ?? '', /1 malformed/)
  fs.appendFileSync(file, '\n')
  assert.match(scanCodex(home, {}).errorMessage ?? '', /1 malformed/)
})

test('codex parses model calls with reasoning tokens kept out of output', () => {
  const home = freshHome()
  codexFile(home, 'rollout-2026-12-11T00-00-00-019c0000-0000-7000-8000-000000000001.jsonl', [
    { type: 'session_meta', timestamp: recentIso(), payload: { session_id: '019c0000-0000-7000-8000-000000000001', cwd: '/tmp/demo', git: { branch: 'main' } } },
    { type: 'turn_context', timestamp: recentIso(1000), payload: { model: 'openai/gpt-5-codex:latest', cwd: '/tmp/demo' } },
    codexUsageRow(180, 100, 40, 30, 10)
  ])
  const result = scanCodex(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'codex')
  assert.equal(e.dataKind, 'detail')
  assert.equal(e.sessionId, '019c0000-0000-7000-8000-000000000001')
  assert.equal(e.model, 'gpt-5-codex')
  assert.equal(e.rawModel, 'openai/gpt-5-codex:latest')
  assert.equal(e.inputTokens, 100)
  assert.equal(e.cachedInputTokens, 40)
  assert.equal(e.outputTokens, 30)
  assert.equal(e.reasoningTokens, 10)
  assert.equal(e.projectPath, '/tmp/demo')
  assert.equal(e.gitBranch, 'main')
})

test('codex skips token_count rows that repeat an already recorded cumulative total', () => {
  const home = freshHome()
  codexFile(home, 'rollout-2026-12-11T00-00-00-019c0000-0000-7000-8000-000000000001.jsonl', [
    { type: 'turn_context', timestamp: recentIso(), payload: { model: 'gpt-5-codex' } },
    codexUsageRow(180, 100, 40, 30, 10),
    {
      type: 'event_msg',
      timestamp: recentIso(4000),
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 40, reasoning_output_tokens: 10 },
          total_token_usage: { total_tokens: 180 }
        }
      }
    }
  ])
  const result = scanCodex(home, {})
  assert.equal(result.events.length, 1)
  // 修复轮1-Important5：同一调用的双记录（usage_record + token_count）是正常合并，不是跨记录重复。
  assert.equal(result.duplicateCandidateCount, 0)
  assert.equal(result.mergedRecordCount, 1)
  assert.equal(result.status.state, 'loaded')
})

test('codex prefers the detailed session record over the Orca daily aggregate for the same session day', () => {
  const home = freshHome()
  const sid = '019c0000-0000-7000-8000-000000000001'
  codexFile(home, `rollout-2026-12-11T00-00-00-${sid}.jsonl`, [
    { type: 'session_meta', timestamp: recentIso(), payload: { session_id: sid, cwd: '/tmp/demo' } },
    { type: 'turn_context', timestamp: recentIso(1000), payload: { model: 'gpt-5-codex' } },
    codexUsageRow(180, 100, 40, 30, 10)
  ])
  const day = localDayKey(recentMs(3000))
  writeJson(path.join(orcaRoot(home), 'orca-codex-usage.json'), {
    schemaVersion: 7,
    sessions: [
      {
        sessionId: sid,
        firstTimestamp: recentIso(),
        lastTimestamp: recentIso(3000),
        eventCount: 1,
        totalInputTokens: 100,
        totalCachedInputTokens: 40,
        totalOutputTokens: 30,
        totalReasoningOutputTokens: 10,
        locationModelBreakdown: [
          { modelLabel: 'gpt-5-codex', eventCount: 1, inputTokens: 100, cachedInputTokens: 40, outputTokens: 30, reasoningOutputTokens: 10 }
        ]
      }
    ],
    dailyAggregates: []
  })
  const result = scanCodex(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].dataKind, 'detail')
  assert.equal(result.events[0].inputTokens, 100)
})

test('codex fills missing days from the Orca daily aggregate only', () => {
  const home = freshHome()
  const sid = '019c0000-0000-7000-8000-000000000002'
  const olderDay = localDayKey(recentMs(-3 * DAY))
  const detailDay = localDayKey(recentMs(3000))
  codexFile(home, `rollout-2026-12-11T00-00-00-${sid}.jsonl`, [
    { type: 'session_meta', timestamp: recentIso(), payload: { session_id: sid } },
    { type: 'turn_context', timestamp: recentIso(1000), payload: { model: 'gpt-5-codex' } },
    codexUsageRow(180, 100, 40, 30, 10)
  ])
  writeJson(path.join(orcaRoot(home), 'orca-codex-usage.json'), {
    schemaVersion: 7,
    sessions: [],
    dailyAggregates: [
      { day: detailDay, model: 'gpt-5-codex', eventCount: 1, inputTokens: 100, cachedInputTokens: 40, outputTokens: 30, reasoningOutputTokens: 10 },
      { day: olderDay, model: 'gpt-5-codex', projectLabel: 'demo', eventCount: 2, inputTokens: 50, cachedInputTokens: 10, outputTokens: 12, reasoningOutputTokens: 3 }
    ]
  })
  const result = scanCodex(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 2)
  const aggregate = result.events.find((e) => e.dataKind === 'aggregate')
  assert.ok(aggregate)
  assert.equal(localDayKey(aggregate.timestampMs), olderDay)
  assert.equal(aggregate.requestCount, 2)
  assert.equal(aggregate.confidence, 'low')
  assert.equal(aggregate.inputTokens, 50)
})

// ---------- OpenCode ----------

function seedOpencodeDb(home: string, options: { broken?: boolean } = {}): string {
  const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `)
    db.prepare('INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)').run(
      'ses_1',
      '/tmp/demo',
      'synthetic session',
      null,
      recentMs(2000)
    )
    const data = options.broken
      ? '{broken'
      : JSON.stringify({
          role: 'assistant',
          modelID: 'qwen4-max',
          providerID: 'relay',
          cost: 0,
          tokens: { input: 100, output: 30, reasoning: 10, cache: { read: 40, write: 5 } },
          time: { created: recentMs(1000), completed: recentMs(2000) }
        })
    db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
      'msg_1',
      'ses_1',
      recentMs(1000),
      recentMs(2000),
      data
    )
  } finally {
    db.close()
  }
  return dbPath
}

test('ledger backfills more than 200 files, skips unchanged content after restart and keeps rotated requests', () => {
  const home = freshHome()
  const files = Array.from({ length: 205 }, (_, i) =>
    claudeFile(home, 'many', String(i), [claudeAssistantRow('msg_' + i, 'qwen4-max', 100, 10, 0, 1)]))
  assert.equal(scanUsage(home).events.length, 205)
  const ledger = path.join(home, '.local/share/orca-usage-ledger/usage.sqlite')
  if (process.platform !== 'win32') assert.equal(fs.statSync(ledger).mode & 0o777, 0o600)
  fs.unlinkSync(files[0])
  assert.equal(scanUsage(home).events.length, 205)
  assert.equal(scanUsage(home, { enabledSources: { claude: false } }).events.length, 0)
  assert.equal(scanUsage(home).events.length, 205)
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {scanUsage} from '${new URL('../src/usage-scan.ts', import.meta.url).href}'
    import fs from 'node:fs'
    const original = fs.readSync
    let reads = 0
    fs.readSync = (...args) => { reads++; return original(...args) }
    console.log(JSON.stringify([scanUsage(process.argv[1]).events.length, reads]))
  `, home], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout), [205, 0])
})

test('ledger settles a streamed message once, replaces daily fallback and reprices after rotation', () => {
  const home = freshHome()
  const day = localDayKey(recentMs(2000))
  writeJson(path.join(orcaRoot(home), 'orca-claude-usage.json'), {
    dailyAggregates: [{ day, model: 'qwen4-max', turnCount: 8, inputTokens: 500, outputTokens: 1 }]
  })
  const prices = path.join(home, '.config', 'multi-model-usage', 'pricing.json')
  const price = (input: number) => writeJson(prices, { models: { q: { model: 'qwen4-max',
    pricing_per_m: { input, cache_read: 0, output: 0 } } } })
  price(1)
  assert.equal(scanUsage(home).events[0].requestCount, 8)
  const file = claudeFile(home, 'demo', 'q', [claudeAssistantRow('chatcmpl-1', 'qwen4-max', 100, 0, 0, 0)])
  assert.equal(scanUsage(home).events.length, 1)
  fs.appendFileSync(file, JSON.stringify(claudeAssistantRow('chatcmpl-1', 'qwen4-max', 100, 80, 0, 5)) + '\n')
  const settled = scanUsage(home).events
  assert.equal(settled.length, 1)
  assert.equal(settled[0].costUsd, 20 / 1e6)
  fs.unlinkSync(file)
  price(3)
  assert.deepEqual(scanUsage(home).events.map(e => [e.dataKind, e.outputTokens, e.costUsd]), [['detail', 5, 60 / 1e6]])
})

test('ledger backfills OpenCode beyond 200 sessions and settles WAL edits without updated timestamps', () => {
  const home = freshHome()
  const db = new DatabaseSync(seedOpencodeDb(home))
  try {
    db.exec('PRAGMA journal_mode=WAL; BEGIN')
    const session = db.prepare('INSERT INTO session (id,time_updated) VALUES (?,?)')
    const message = db.prepare('INSERT INTO message VALUES (?,?,?,?,?)')
    for (let i = 2; i <= 221; i++) {
      session.run('ses_' + i, recentMs(i * 2000))
      message.run('msg_' + i, 'ses_' + i, recentMs(i), recentMs(i),
        JSON.stringify({ role: 'assistant', tokens: { input: 99 } }))
    }
    db.exec('COMMIT')
    assert.equal(scanUsage(home).events.length, 221)
    db.prepare('UPDATE message SET data=? WHERE id=?').run(
      JSON.stringify({ role: 'assistant', cost: 2.5, tokens: { input: 55 } }), 'msg_2')
    const result = scanUsage(home)
    assert.equal(result.events.length, 221)
    assert.equal(result.events.find(e => e.id.endsWith(':msg_2'))?.inputTokens, 55)
    db.exec('DELETE FROM message')
    assert.equal(scanUsage(home).events.find(e => e.id.endsWith(':msg_2'))?.costUsd, 2.5)
  } finally { db.close() }
})

test('ledger backfill starts at local midnight and keeps collected events as the window rolls', t => {
  const home = freshHome()
  const now = Date.now()
  const { startMs } = getRangeBounds('30d', now)
  claudeFile(home, 'edge', 'boundary', [startMs - 1, startMs, now].map((ts, i) => ({
    ...claudeAssistantRow('msg_' + i, 'qwen4-max', 10, 0, 0, 1), timestamp: new Date(ts).toISOString()
  })))
  assert.deepEqual(scanUsage(home).events.map(e => e.timestampMs), [startMs, now])
  t.mock.method(Date, 'now', () => now + DAY)
  const events = scanUsage(home).events
  assert.equal(events.length, 2)
  assert.equal(events.filter(e => e.timestampMs >= getRangeBounds('30d', Date.now()).startMs).length, 1)
})

test('ledger keeps distinct rows of a daily snapshot together and replaces the group when updated', t => {
  const home = freshHome()
  const snapshot = path.join(orcaRoot(home), 'orca-codex-usage.json')
  const daily = (inputTokens: number) => ({
    day: localDayKey(BASE_MS), model: 'gpt-5', eventCount: 1, inputTokens, outputTokens: 1
  })
  writeJson(snapshot, { dailyAggregates: [daily(70), daily(30), daily(30)] })
  assert.deepEqual(scanUsage(home).events.map(e => e.inputTokens), [70, 30])
  const reader = t.mock.method(fs, 'readFileSync')
  assert.equal(scanUsage(home).events.length, 2)
  assert.equal(reader.mock.calls.filter(call => call.arguments[0] === snapshot).length, 0)
  reader.mock.restore()
  writeJson(snapshot, { dailyAggregates: [daily(110)] })
  assert.deepEqual(scanUsage(home).events.map(e => e.inputTokens), [110])
})

test('ledger rolls back the request when its checkpoint fails and retries from the original input', () => {
  const home = freshHome()
  const file = claudeFile(home, 'demo', 'failure', [claudeAssistantRow('msg_1', 'qwen4-max', 10, 0, 0, 2)])
  assert.equal(scanUsage(home).events.length, 1)
  const db = new DatabaseSync(path.join(home, '.local/share/orca-usage-ledger/usage.sqlite'))
  try {
    db.exec("CREATE TRIGGER fail_progress BEFORE UPDATE ON checkpoint BEGIN SELECT RAISE(ABORT, 'interrupted'); END")
    fs.appendFileSync(file, JSON.stringify(claudeAssistantRow('msg_2', 'qwen4-max', 30, 0, 0, 2)) + '\n')
    assert.throws(() => scanUsage(home), /interrupted/)
    assert.equal(db.prepare('SELECT count(*) n FROM usage_event').get()?.n, 1)
    db.exec('DROP TRIGGER fail_progress')
    assert.equal(scanUsage(home).events.length, 2)
    assert.equal(scanUsage(home).events.length, 2)
  } finally { db.close() }
})

test('ledger serializes competing collectors and rejects unsafe files', async () => {
  const home = freshHome()
  claudeFile(home, 'demo', 'race', [claudeAssistantRow('msg_1', 'qwen4-max', 100, 0, 0, 1)])
  const child = `import {scanUsage} from '${new URL('../src/usage-scan.ts', import.meta.url).href}';
    console.log(scanUsage(process.argv[1]).events.length)`
  const reads = await Promise.all([1, 2, 3].map(() => new Promise<string>((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', child, home],
      (error, stdout) => error ? reject(error) : resolve(stdout.trim()))
  })))
  assert.deepEqual(reads, ['1', '1', '1'])
  if (process.platform !== 'win32') {
    const file = path.join(home, '.local/share/orca-usage-ledger/usage.sqlite')
    fs.renameSync(file, file + '.saved')
    fs.symlinkSync(file + '.saved', file)
    assert.throws(() => scanUsage(home), /账本文件权限/)
  }
})

test('ledger widens backfill for unchanged files and old OpenCode messages without suppressing recent fallback', () => {
  const home = freshHome()
  const older = Date.now() - 40 * DAY
  claudeFile(home, 'demo', 'old', [{
    ...claudeAssistantRow('msg_old', 'qwen4-max', 100, 0, 0, 1), timestamp: new Date(older).toISOString()
  }])
  const db = new DatabaseSync(seedOpencodeDb(home))
  try {
    db.prepare('UPDATE message SET time_created=?,data=?').run(older, JSON.stringify({
      role: 'assistant', modelID: 'qwen4-max', tokens: { input: 64 }
    }))
  } finally { db.close() }
  writeJson(path.join(orcaRoot(home), 'orca-opencode-usage.json'), {
    dailyAggregates: [{ day: localDayKey(BASE_MS), model: 'qwen4-max', inputTokens: 37, eventCount: 1 }]
  })
  assert.deepEqual(scanUsage(home).events.map(e => e.inputTokens), [37])
  const wide = scanUsage(home, { maxAgeMs: 60 * DAY })
  assert.deepEqual(wide.events.map(e => e.inputTokens).sort((a, b) => a - b), [37, 64, 100])
})

test('opencode reuses unchanged messages, respects selection and refreshes WAL-only edits without a session timestamp change', t => {
  const home = freshHome()
  const file = seedOpencodeDb(home)
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA journal_mode=WAL')
    const scan = (maxFilesPerSource = 10) => scanOpencode(home, { opencodeDbPath: file, maxFilesPerSource })
    scan().events[0].inputTokens = 999
    const parser = t.mock.method(JSON, 'parse')
    assert.equal(scan().events[0].inputTokens, 140)
    assert.equal(parser.mock.callCount(), 0)
    parser.mock.restore()
    db.prepare('UPDATE message SET data = ? WHERE id = ?').run(
      JSON.stringify({ role: 'assistant', tokens: { input: 31 } }), 'msg_1')
    assert.equal(scan().events[0].inputTokens, 31)
    assert.equal(scan(0).events.length, 0)
    assert.equal(scan().events[0].inputTokens, 31)
    db.prepare('DELETE FROM message WHERE id = ?').run('msg_1')
    assert.equal(scan().events.length, 0)
  } finally { db.close() }
})

test('opencode reads assistant usage from the database with cache read folded into input once', () => {
  const home = freshHome()
  seedOpencodeDb(home)
  const result = scanOpencode(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'opencode')
  assert.equal(e.dataKind, 'detail')
  assert.equal(e.sessionId, 'ses_1')
  assert.equal(e.model, 'qwen4-max')
  assert.equal(e.rawModel, 'relay/qwen4-max')
  assert.equal(e.inputTokens, 140)
  assert.equal(e.cachedInputTokens, 40)
  assert.equal(e.cacheWriteTokens, 5)
  assert.equal(e.outputTokens, 30)
  assert.equal(e.reasoningTokens, 10)
  assert.equal(e.projectPath, '/tmp/demo')
  assert.equal(e.sessionTitle, 'synthetic session')
  assert.equal(result.filesRead, 1)
})

test('opencode honors a configured database path override', () => {
  const home = freshHome()
  const dbPath = seedOpencodeDb(home)
  const moved = path.join(home, 'custom', 'moved.db')
  fs.mkdirSync(path.dirname(moved), { recursive: true })
  fs.copyFileSync(dbPath, moved)
  const result = scanOpencode(home, { opencodeDbPath: moved })
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  assert.equal(scanOpencode(home, { opencodeDbPath: path.join(home, 'missing.db') }).status.state, 'missing')
})

test('opencode malformed message data produces a warning while other rows continue', () => {
  const home = freshHome()
  const dbPath = seedOpencodeDb(home, { broken: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
      'msg_2',
      'ses_1',
      recentMs(3000),
      recentMs(4000),
      JSON.stringify({
        role: 'assistant',
        modelID: 'qwen4-max',
        providerID: 'relay',
        tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: recentMs(3000) }
      })
    )
  } finally {
    db.close()
  }
  const result = scanOpencode(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  assert.ok(result.errorMessage && result.errorMessage.includes('opencode.db'))
})

test('opencode corrupt database file fails the source without throwing', () => {
  const home = freshHome()
  const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  fs.writeFileSync(dbPath, 'this is not a sqlite database')
  const result = scanOpencode(home, {})
  assert.equal(result.status.state, 'read-failed')
  assert.equal(result.events.length, 0)
  assert.ok(result.errorMessage && result.errorMessage.includes('opencode.db'))
})

// ---------- Gemini CLI ----------

function seedGemini(home: string, name: string, doc: unknown): string {
  const file = path.join(home, '.gemini', 'tmp', 'proj-1', 'chats', name)
  writeJson(file, doc)
  return file
}

test('gemini normalizes chat token fields and folds thoughts into reasoning only', () => {
  const home = freshHome()
  seedGemini(home, 'session-2026-12-11.json', {
    sessionId: 'gemini-session-1',
    startTime: recentIso(),
    messages: [
      { type: 'user', timestamp: recentIso(), content: 'synthetic question' },
      {
        type: 'gemini',
        timestamp: recentIso(2000),
        model: 'google/gemini-4-pro',
        tokens: { input: 100, cached: 40, output: 30, thoughts: 10, total: 180 }
      }
    ]
  })
  fs.writeFileSync(path.join(home, '.gemini', 'tmp', 'proj-1', '.project_root'), '/tmp/demo\n')
  const result = scanGemini(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'gemini')
  assert.equal(e.dataKind, 'detail')
  assert.equal(e.sessionId, 'gemini-session-1')
  assert.equal(e.model, 'gemini-4-pro')
  assert.equal(e.rawModel, 'google/gemini-4-pro')
  assert.equal(e.inputTokens, 100)
  assert.equal(e.cachedInputTokens, 40)
  assert.equal(e.outputTokens, 30)
  assert.equal(e.reasoningTokens, 10)
  assert.equal(e.projectPath, '/tmp/demo')
})

test('gemini keeps unknown token fields at zero and lowers confidence when only a total exists', () => {
  const home = freshHome()
  seedGemini(home, 'session-total-only.json', {
    sessionId: 'gemini-session-2',
    messages: [{ type: 'gemini', timestamp: recentIso(), model: 'gemini-4-pro', tokens: { total: 123 } }]
  })
  const result = scanGemini(home, {})
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'gemini')
  assert.equal(e.inputTokens + e.outputTokens + e.reasoningTokens, 123)
  assert.equal(e.cachedInputTokens, 0)
  assert.equal(e.cacheWriteTokens, 0)
  assert.equal(e.confidence, 'low')
})

test('gemini malformed chat JSON fails only that file and the scan keeps going', () => {
  const home = freshHome()
  seedGemini(home, 'broken.json', '{definitely not json')
  const result = scanGemini(home, {})
  assert.equal(result.status.state, 'read-failed')
  assert.equal(result.events.length, 0)
  assert.ok(result.errorMessage && result.errorMessage.includes('broken.json'))
  assert.ok(!result.errorMessage.includes('definitely'))
})

// ---------- pi ----------

function seedPi(home: string, name: string, rows: unknown[]): string {
  const file = path.join(home, '.pi', 'agent', 'sessions', '--tmp-demo--', name)
  writeJsonl(file, rows)
  return file
}

test('pi normalizes camelCase usage fields into the common token categories', () => {
  const home = freshHome()
  seedPi(home, '2026-12-11_session-pi-1.jsonl', [
    { type: 'session', timestamp: recentIso(), cwd: '/tmp/demo' },
    { type: 'message', timestamp: recentIso(), message: { role: 'user', timestamp: recentIso(), content: 'synthetic question' } },
    {
      type: 'message',
      timestamp: recentIso(2000),
      message: {
        role: 'assistant',
        timestamp: recentIso(2000),
        model: 'anthropic/claude-sonnet-4-5',
        usage: { input: 100, output: 30, reasoning: 10, cacheRead: 40, cacheWrite: 5 }
      }
    }
  ])
  const result = scanPi(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'pi')
  assert.equal(e.dataKind, 'detail')
  assert.equal(e.model, 'claude-sonnet-4-5')
  assert.equal(e.rawModel, 'anthropic/claude-sonnet-4-5')
  assert.equal(e.inputTokens, 140)
  assert.equal(e.cachedInputTokens, 40)
  assert.equal(e.cacheWriteTokens, 5)
  assert.equal(e.outputTokens, 30)
  assert.equal(e.reasoningTokens, 10)
  assert.equal(e.projectPath, '/tmp/demo')
})

test('pi total-only usage keeps unknown fields zero and lowers confidence', () => {
  const home = freshHome()
  seedPi(home, '2026-12-11_session-pi-2.jsonl', [
    { type: 'message', timestamp: recentIso(), message: { role: 'assistant', timestamp: recentIso(), model: 'claude-sonnet-4-5', usage: { total: 77 } } }
  ])
  const result = scanPi(home, {})
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'pi')
  assert.equal(e.inputTokens + e.outputTokens + e.reasoningTokens, 77)
  assert.equal(e.cachedInputTokens, 0)
  assert.equal(e.confidence, 'low')
})

// ---------- 缺失路径与编排 ----------

test('every adapter reports missing with an empty event list on a home without data', () => {
  const home = freshHome()
  const scanners = [scanAntigravity, scanClaude, scanCodex, scanOpencode, scanGemini, scanPi]
  for (const scanner of scanners) {
    const result = scanner(home, {})
    assert.equal(result.status.state, 'missing')
    assert.deepEqual(result.events, [])
    assert.equal(result.filesRead, 0)
    assert.equal(result.errorMessage, null)
    assert.equal(result.lastSuccessfulReadMs, null)
  }
})

test('scanAllSources returns one status per source in the fixed order and sorts events by timestamp', () => {
  const home = freshHome()
  claudeFile(home, '-tmp-demo', 'claude-session-1', [claudeAssistantRow('msg_1', 'claude-sonnet-4-5', 10, 0, 0, 5)])
  codexFile(home, 'rollout-2026-12-11T00-00-00-019c0000-0000-7000-8000-000000000009.jsonl', [
    { type: 'turn_context', timestamp: recentIso(), payload: { model: 'gpt-5-codex' } },
    codexUsageRow(50, 30, 0, 20, 0)
  ])
  const result = scanAllSources(home, {})
  assert.deepEqual(
    result.statuses.map((s) => s.source),
    Object.keys(SOURCE_LABELS)
  )
  assert.equal(result.statuses.length, 6)
  const bySource = new Map(result.statuses.map((s) => [s.source, s]))
  assert.equal(bySource.get('claude')?.state, 'loaded')
  assert.equal(bySource.get('codex')?.state, 'loaded')
  assert.equal(bySource.get('pi')?.state, 'missing')
  assert.ok(result.events.length >= 2)
  for (let i = 1; i < result.events.length; i++) {
    assert.ok(result.events[i - 1].timestampMs <= result.events[i].timestampMs)
  }
})

test('scanAllSources isolates a failing source and keeps the others readable', () => {
  const home = freshHome()
  seedGemini(home, 'broken.json', '{broken')
  claudeFile(home, '-tmp-demo', 'claude-session-1', [claudeAssistantRow('msg_1', 'claude-sonnet-4-5', 10, 0, 0, 5)])
  const result = scanAllSources(home, {})
  const bySource = new Map(result.statuses.map((s) => [s.source, s]))
  assert.equal(bySource.get('gemini')?.state, 'read-failed')
  assert.ok(bySource.get('gemini')?.errorMessage)
  assert.equal(bySource.get('claude')?.state, 'loaded')
  assert.equal(result.events.filter((e) => e.source === 'claude').length, 1)
  assert.equal(result.events.filter((e) => e.source === 'gemini').length, 0)
})

test('scanAllSources skips disabled sources without scanning them', () => {
  const home = freshHome()
  claudeFile(home, '-tmp-demo', 'claude-session-1', [claudeAssistantRow('msg_1', 'claude-sonnet-4-5', 10, 0, 0, 5)])
  const config: SourceScanConfig = { enabledSources: { claude: false } }
  const result = scanAllSources(home, config)
  const bySource = new Map(result.statuses.map((s) => [s.source, s]))
  assert.equal(bySource.get('claude')?.state, 'missing')
  assert.equal(bySource.get('claude')?.filesRead, 0)
  assert.equal(result.events.filter((e) => e.source === 'claude').length, 0)
})

test('scanAllSources forwards per-source path overrides through options', () => {
  const home = freshHome()
  const dbPath = seedOpencodeDb(home)
  const moved = path.join(home, 'custom', 'moved.db')
  fs.mkdirSync(path.dirname(moved), { recursive: true })
  fs.copyFileSync(dbPath, moved)
  const result = scanAllSources(home, { opencodeDbPath: moved })
  const bySource = new Map(result.statuses.map((s) => [s.source, s]))
  assert.equal(bySource.get('opencode')?.state, 'loaded')
})

test('scans are deterministic: identical fixtures yield identical event ids and dedupe keys', () => {
  const homeA = freshHome()
  const homeB = freshHome()
  for (const home of [homeA, homeB]) {
    claudeFile(home, '-tmp-demo', 'claude-session-1', [claudeAssistantRow('msg_1', 'claude-sonnet-4-5', 10, 0, 0, 5)])
  }
  const a = scanClaude(homeA, {})
  const b = scanClaude(homeB, {})
  assert.deepEqual(
    a.events.map((e) => [e.id, e.dedupeKey]),
    b.events.map((e) => [e.id, e.dedupeKey])
  )
})

test('scan options bound file discovery by age and count', () => {
  const home = freshHome()
  const staleFile = claudeFile(home, '-tmp-demo', 'claude-stale', [claudeAssistantRow('msg_stale', 'claude-sonnet-4-5', 10, 0, 0, 5)])
  const old = new Date(Date.now() - 40 * DAY)
  fs.utimesSync(staleFile, old, old)
  claudeFile(home, '-tmp-demo', 'claude-fresh', [claudeAssistantRow('msg_fresh', 'claude-sonnet-4-5', 10, 0, 0, 5)])
  const aged = scanClaude(home, { maxAgeMs: 30 * DAY })
  assert.equal(aged.filesRead, 1)
  const limited = scanClaude(home, { maxFilesPerSource: 1 })
  assert.equal(limited.filesRead, 1)
  const options: ScanOptions = { maxAgeMs: 30 * DAY, maxFilesPerSource: 5 }
  assert.equal(scanClaude(home, options).filesRead, 1)
})

// ---------- 修复轮 1 回归：Important 1–5 ----------

function opencodeAssistantData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    role: 'assistant',
    modelID: 'qwen4-max',
    providerID: 'relay',
    cost: 0,
    tokens: { input: 100, output: 30, reasoning: 10, cache: { read: 40, write: 5 } },
    time: { created: recentMs(1000), completed: recentMs(2000) },
    ...overrides
  }
}

function seedOpencodeSessionMessageDb(home: string, typeValue: string): string {
  const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `)
    db.prepare('INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)').run('ses_sm', '/tmp/demo', 'synthetic', null, recentMs(2000))
    db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'msg_sm_1',
      'ses_sm',
      typeValue,
      1,
      recentMs(1000),
      recentMs(2000),
      JSON.stringify(opencodeAssistantData())
    )
  } finally {
    db.close()
  }
  return dbPath
}

test('fix1: opencode session_message uses data.role when the type column is not a role', () => {
  const home = freshHome()
  seedOpencodeSessionMessageDb(home, 'part')
  const result = scanOpencode(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'opencode')
  assert.equal(e.sessionId, 'ses_sm')
  assert.equal(e.inputTokens, 140)
  assert.equal(e.outputTokens, 30)
  assert.equal(e.reasoningTokens, 10)
})

test('fix1: opencode accepts explicit assistant type only when JSON has no role', () => {
  const home = freshHome()
  const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `)
    db.prepare('INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)').run('ses_t', '/tmp/demo', 'synthetic', null, recentMs(2000))
    const noRole = opencodeAssistantData()
    delete noRole.role
    db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'msg_t_1', 'ses_t', 'assistant', 1, recentMs(1000), recentMs(2000), JSON.stringify(noRole)
    )
    // type 非角色且 JSON 无 role：不可判定，跳过。
    const noRole2 = opencodeAssistantData()
    delete noRole2.role
    db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'msg_t_2', 'ses_t', 'part', 2, recentMs(3000), recentMs(4000), JSON.stringify(noRole2)
    )
  } finally {
    db.close()
  }
  const result = scanOpencode(home, {})
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].id, 'opencode:ses_t:msg_t_1')
})

test('fix1: opencode falls back to the Orca snapshot when the database yields no usable events', () => {
  const home = freshHome()
  const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `)
    db.prepare('INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)').run('ses_empty', '/tmp/demo', 'synthetic', null, recentMs(2000))
    db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'msg_u', 'ses_empty', 'user', 1, recentMs(1000), recentMs(2000), JSON.stringify({ role: 'user' })
    )
  } finally {
    db.close()
  }
  const day = localDayKey(recentMs())
  writeJson(path.join(orcaRoot(home), 'orca-opencode-usage.json'), {
    schemaVersion: 8,
    sessions: [],
    dailyAggregates: [
      { day, model: 'relay/qwen4-max', projectLabel: 'demo', eventCount: 2, inputTokens: 140, cachedInputTokens: 40, outputTokens: 30, reasoningOutputTokens: 10, totalTokens: 180, cacheWriteInputTokens: 5 }
    ]
  })
  const result = scanOpencode(home, {})
  assert.equal(result.status.state, 'aggregate-only')
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].dataKind, 'aggregate')
  assert.equal(result.events[0].inputTokens, 140)
})

// ---------- Task 6 真实数据回归：空 session_message 表不得吞掉 message 表明细 ----------

test('task6: opencode falls back to the message table when session_message exists but is empty', () => {
  const home = freshHome()
  const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    // 真实本机形态：新 schema 的 session_message 已建表但 0 行，assistant 用量仍在旧 message 表。
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `)
    db.prepare('INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)').run('ses_mix', '/tmp/demo', 'synthetic', null, recentMs(2000))
    db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
      'msg_old_1', 'ses_mix', recentMs(1000), recentMs(2000), JSON.stringify(opencodeAssistantData())
    )
  } finally {
    db.close()
  }
  const result = scanOpencode(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'opencode')
  assert.equal(e.dataKind, 'detail')
  assert.equal(e.id, 'opencode:ses_mix:msg_old_1')
  assert.equal(e.inputTokens, 140)
  assert.equal(e.cachedInputTokens, 40)
  assert.equal(e.outputTokens, 30)
  assert.equal(e.reasoningTokens, 10)
  assert.equal(result.filesRead, 1)
})

test('task6: opencode prefers session_message rows and does not double count with the message table', () => {
  const home = freshHome()
  const dbPath = seedOpencodeSessionMessageDb(home, 'part')
  const db = new DatabaseSync(dbPath)
  try {
    // 两表同有数据时只采用首选表，绝不叠加双计。
    db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
      'msg_old_dup', 'ses_sm', recentMs(1000), recentMs(2000), JSON.stringify(opencodeAssistantData())
    )
  } finally {
    db.close()
  }
  const result = scanOpencode(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].id, 'opencode:ses_sm:msg_sm_1')
})

test('fix2: claude snapshot rows for different projects on the same day keep unique ids and dedupe keys', () => {
  const home = freshHome()
  const day = localDayKey(recentMs())
  const row = (projectLabel: string) => ({
    day,
    model: 'claude-sonnet-4-5',
    projectLabel,
    turnCount: 2,
    inputTokens: 100,
    cacheReadTokens: 40,
    cacheWriteTokens: 0,
    outputTokens: 30
  })
  writeJson(path.join(orcaRoot(home), 'orca-claude-usage.json'), {
    schemaVersion: 7,
    sessions: [],
    dailyAggregates: [row('alpha'), row('beta')]
  })
  const result = scanClaude(home, {})
  assert.equal(result.events.length, 2)
  const ids = result.events.map((e) => e.id)
  const keys = result.events.map((e) => e.dedupeKey)
  assert.equal(new Set(ids).size, 2, 'ids must be unique per project')
  assert.equal(new Set(keys).size, 2, 'dedupe keys must be unique per project')
  assert.deepEqual(result.events.map((e) => e.projectName).sort(), ['alpha', 'beta'])
})

test('fix2: opencode snapshot rows for different projects on the same day keep unique ids and dedupe keys', () => {
  const home = freshHome()
  const day = localDayKey(recentMs())
  const row = (projectLabel: string) => ({
    day,
    model: 'relay/qwen4-max',
    projectLabel,
    eventCount: 2,
    inputTokens: 140,
    cachedInputTokens: 40,
    outputTokens: 30,
    reasoningOutputTokens: 10,
    totalTokens: 180,
    cacheWriteInputTokens: 0
  })
  writeJson(path.join(orcaRoot(home), 'orca-opencode-usage.json'), {
    schemaVersion: 8,
    sessions: [],
    dailyAggregates: [row('alpha'), row('beta')]
  })
  const result = scanOpencode(home, {})
  assert.equal(result.events.length, 2)
  assert.equal(new Set(result.events.map((e) => e.id)).size, 2)
  assert.equal(new Set(result.events.map((e) => e.dedupeKey)).size, 2)
  assert.deepEqual(result.events.map((e) => e.projectName).sort(), ['alpha', 'beta'])
})

test('fix3: claude snapshot day with non-padded formatting still matches detail coverage', () => {
  const home = freshHome()
  const detailMs = recentMs(2000)
  claudeFile(home, '-tmp-demo', 'claude-session-1', [claudeAssistantRow('msg_1', 'claude-sonnet-4-5', 100, 40, 20, 30)])
  const d = new Date(detailMs)
  const looseDay = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  writeJson(path.join(orcaRoot(home), 'orca-claude-usage.json'), {
    schemaVersion: 7,
    sessions: [],
    dailyAggregates: [
      { day: looseDay, model: 'claude-sonnet-4-5', turnCount: 3, inputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 20, outputTokens: 30 }
    ]
  })
  const result = scanClaude(home, {})
  assert.equal(result.events.length, 1, 'same local day must not double count detail plus snapshot')
  assert.equal(result.events[0].dataKind, 'detail')
})

test('fix3: codex snapshot day with non-padded formatting still matches detail coverage', () => {
  const home = freshHome()
  const sid = '019c0000-0000-7000-8000-00000000000a'
  codexFile(home, `rollout-2026-12-11T00-00-00-${sid}.jsonl`, [
    { type: 'session_meta', timestamp: recentIso(), payload: { session_id: sid } },
    { type: 'turn_context', timestamp: recentIso(1000), payload: { model: 'gpt-5-codex' } },
    codexUsageRow(180, 100, 40, 30, 10)
  ])
  const d = new Date(recentMs(3000))
  const looseDay = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  writeJson(path.join(orcaRoot(home), 'orca-codex-usage.json'), {
    schemaVersion: 7,
    sessions: [],
    dailyAggregates: [
      { day: looseDay, model: 'gpt-5-codex', eventCount: 1, inputTokens: 100, cachedInputTokens: 40, outputTokens: 30, reasoningOutputTokens: 10 }
    ]
  })
  const result = scanCodex(home, {})
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].dataKind, 'detail')
})

test('fix4: opencode snapshot splits reasoning out of output when totalTokens proves inclusion', () => {
  const home = freshHome()
  const day = localDayKey(recentMs())
  writeJson(path.join(orcaRoot(home), 'orca-opencode-usage.json'), {
    schemaVersion: 8,
    sessions: [],
    dailyAggregates: [
      // totalTokens = input + output（output 已含 reasoning）：必须拆出 reasoning。
      { day, model: 'relay/qwen4-max', projectLabel: 'demo', eventCount: 1, inputTokens: 100, cachedInputTokens: 40, outputTokens: 40, reasoningOutputTokens: 10, totalTokens: 140, cacheWriteInputTokens: 0 }
    ]
  })
  const result = scanOpencode(home, {})
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'opencode')
  assert.equal(e.inputTokens, 100)
  assert.equal(e.outputTokens, 30)
  assert.equal(e.reasoningTokens, 10)
  assert.equal(e.inputTokens + e.outputTokens + e.reasoningTokens, 140)
})

test('fix4: opencode snapshot keeps output as-is when totalTokens proves exclusion', () => {
  const home = freshHome()
  const day = localDayKey(recentMs())
  writeJson(path.join(orcaRoot(home), 'orca-opencode-usage.json'), {
    schemaVersion: 8,
    sessions: [],
    dailyAggregates: [
      // totalTokens = input + output + reasoning（output 不含 reasoning）：保持原值。
      { day, model: 'relay/qwen4-max', projectLabel: 'demo', eventCount: 1, inputTokens: 140, cachedInputTokens: 40, outputTokens: 30, reasoningOutputTokens: 10, totalTokens: 180, cacheWriteInputTokens: 0 }
    ]
  })
  const result = scanOpencode(home, {})
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assert.equal(e.outputTokens, 30)
  assert.equal(e.reasoningTokens, 10)
  assert.equal(e.inputTokens + e.outputTokens + e.reasoningTokens, 180)
})

test('fix5: codex mirror copies of the same session do not report duplicate-detected', () => {
  const home = freshHome()
  const sid = '019c0000-0000-7000-8000-00000000000b'
  const rows = [
    { type: 'session_meta', timestamp: recentIso(), payload: { session_id: sid } },
    { type: 'turn_context', timestamp: recentIso(1000), payload: { model: 'gpt-5-codex' } },
    codexUsageRow(180, 100, 40, 30, 10)
  ]
  codexFile(home, `rollout-2026-12-11T00-00-00-${sid}.jsonl`, rows)
  const mirror = path.join(orcaRoot(home), 'codex-runtime-home', 'home', 'sessions', '2026', '12', '11', `rollout-2026-12-11T00-00-00-${sid}.jsonl`)
  writeJsonl(mirror, rows)
  const result = scanCodex(home, {})
  assert.equal(result.events.length, 1)
  assert.equal(result.duplicateCandidateCount, 0)
  assert.equal(result.mirroredFileCount, 1)
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.status.duplicateCount, 0)
})

test('fix5: claude cross-record duplicates with identical fingerprints still drive duplicate-detected', () => {
  const home = freshHome()
  const row = claudeAssistantRow('msg_dup', 'claude-sonnet-4-5', 100, 40, 20, 30)
  claudeFile(home, '-tmp-demo', 'claude-session-1', [row])
  claudeFile(home, '-tmp-demo-copy', 'claude-session-1', [{ ...row, uuid: 'uuid-other' }])
  const result = scanClaude(home, {})
  assert.equal(result.events.length, 2)
  assert.equal(result.events[0].dedupeKey, result.events[1].dedupeKey)
  assert.equal(result.duplicateCandidateCount, 1)
  assert.equal(result.status.state, 'duplicate-detected')
})

// ---------- Task 6 修复轮 2 回归：I-5 快照判定纳入 cacheWrite ----------

test('fix I-5: opencode snapshot splits reasoning out of output when cacheWrite is present', () => {
  const home = freshHome()
  const day = localDayKey(recentMs())
  writeJson(path.join(orcaRoot(home), 'orca-opencode-usage.json'), {
    schemaVersion: 8,
    sessions: [],
    dailyAggregates: [
      // totalTokens = input + cacheWrite + output（output 已含 reasoning）：必须拆出 reasoning，
      // 看板总量 = input(含 cached) + cacheWrite + output + reasoning = 145，reasoning 不得双计。
      { day, model: 'relay/qwen4-max', projectLabel: 'demo', eventCount: 1, inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 5, outputTokens: 40, reasoningOutputTokens: 10, totalTokens: 145 }
    ]
  })
  const result = scanOpencode(home, {})
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'opencode')
  assert.equal(e.inputTokens, 100)
  assert.equal(e.cachedInputTokens, 40)
  assert.equal(e.cacheWriteTokens, 5)
  assert.equal(e.outputTokens, 30)
  assert.equal(e.reasoningTokens, 10)
  assert.equal(e.inputTokens + e.cacheWriteTokens + e.outputTokens + e.reasoningTokens, 145)
})

test('fix I-5: opencode snapshot keeps output as-is when cacheWrite proves reasoning exclusion', () => {
  const home = freshHome()
  const day = localDayKey(recentMs())
  writeJson(path.join(orcaRoot(home), 'orca-opencode-usage.json'), {
    schemaVersion: 8,
    sessions: [],
    dailyAggregates: [
      // totalTokens = input + cacheWrite + output + reasoning（output 不含 reasoning）：保持原值。
      { day, model: 'relay/qwen4-max', projectLabel: 'demo', eventCount: 1, inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 5, outputTokens: 30, reasoningOutputTokens: 10, totalTokens: 145 }
    ]
  })
  const result = scanOpencode(home, {})
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assert.equal(e.outputTokens, 30)
  assert.equal(e.reasoningTokens, 10)
  assert.equal(e.cacheWriteTokens, 5)
  assert.equal(e.inputTokens + e.cacheWriteTokens + e.outputTokens + e.reasoningTokens, 145)
})

test('fix I-5: opencode snapshot keeps a cacheWrite-only row instead of dropping it as zero', () => {
  const home = freshHome()
  const day = localDayKey(recentMs())
  writeJson(path.join(orcaRoot(home), 'orca-opencode-usage.json'), {
    schemaVersion: 8,
    sessions: [],
    dailyAggregates: [
      { day, model: 'relay/qwen4-max', projectLabel: 'demo', eventCount: 1, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 7, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 7 }
    ]
  })
  const result = scanOpencode(home, {})
  assert.equal(result.status.state, 'aggregate-only')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'opencode')
  assert.equal(e.cacheWriteTokens, 7)
  assert.equal(e.inputTokens + e.cacheWriteTokens + e.outputTokens + e.reasoningTokens, 7)
})

test('fix I-5: opencode database keeps a cacheWrite-only assistant message', () => {
  const home = freshHome()
  const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `)
    db.prepare('INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)').run('ses_cw', '/tmp/demo', 'synthetic', null, recentMs(2000))
    db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
      'msg_cw',
      'ses_cw',
      recentMs(1000),
      recentMs(2000),
      JSON.stringify(opencodeAssistantData({ tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 9 } } }))
    )
  } finally {
    db.close()
  }
  const result = scanOpencode(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  const e = result.events[0]
  assertValidEvent(e, 'opencode')
  assert.equal(e.cacheWriteTokens, 9)
  assert.equal(e.inputTokens + e.cacheWriteTokens + e.outputTokens + e.reasoningTokens, 9)
})

test('opencode applies bot_routing_usage.jsonl model override and refreshes checkpoints when routing log updates', () => {
  const home = freshHome()
  const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const t1 = recentMs(10_000)
  const t2 = recentMs(40_000)
  const botDir = path.join(home, '.orca', 'bots', 'assistant-bot')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `)
    db.prepare('INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)').run('ses_bot', botDir, 'bot run', 'qwen4-max', t2 + 2000)
    db.prepare('INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)').run('ses_user', '/tmp/user-proj', 'manual run', 'qwen4-max', t2 + 2000)
    db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
      'msg_bot_1',
      'ses_bot',
      t1,
      t1 + 1500,
      JSON.stringify(opencodeAssistantData({ providerID: 'relay', modelID: 'qwen4-max', time: { created: t1, completed: t1 + 1500 }, tokens: { input: 100, output: 30, reasoning: 0, cache: { read: 400, write: 0 } } }))
    )
    db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
      'msg_bot_2',
      'ses_bot',
      t2,
      t2 + 1200,
      JSON.stringify(opencodeAssistantData({ providerID: 'relay', modelID: 'qwen4-max', time: { created: t2, completed: t2 + 1200 }, tokens: { input: 200, output: 20, reasoning: 0, cache: { read: 600, write: 0 } } }))
    )
    db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
      'msg_user_1',
      'ses_user',
      t1,
      t1 + 1000,
      JSON.stringify(opencodeAssistantData({ providerID: 'relay', modelID: 'qwen4-max', time: { created: t1, completed: t1 + 1000 }, tokens: { input: 100, output: 30, reasoning: 0, cache: { read: 400, write: 0 } } }))
    )
  } finally {
    db.close()
  }

  // 首次无路由日志扫描，带 checkpoints：全部按 qwen4-max 记账
  const checkpoints = new Map<string, string>()
  const first = scanOpencode(home, { checkpoints })
  assert.equal(first.events.length, 3)
  assert.deepEqual(
    first.events.map((e) => [e.id, e.model]).sort(),
    [
      ['opencode:ses_bot:msg_bot_1', 'qwen4-max'],
      ['opencode:ses_bot:msg_bot_2', 'qwen4-max'],
      ['opencode:ses_user:msg_user_1', 'qwen4-max']
    ]
  )

  // 写入网关真实路由日志并通过本地 config.json 声明：msg_bot_1 实际命中 custom-fast-model，msg_bot_2 故障替补为 qwen4-max
  const routingLog = path.join(home, 'custom-routing', 'bot_routing_usage.jsonl')
  writeJson(path.join(home, '.config', 'multi-model-usage', 'config.json'), {
    opencode: { routingLogPath: '~/custom-routing/bot_routing_usage.jsonl' }
  })
  writeJsonl(routingLog, [
    {
      ts_ms: t1 + 1500,
      started_at_ms: t1 - 200,
      finished_at_ms: t1 + 1500,
      bot: 'assistant-bot',
      requested_model: 'qwen4-max',
      selected_model: 'custom-fast-model',
      did_failover: false,
      prompt_tokens: 500,
      completion_tokens: 30,
      cached_tokens: 400
    },
    {
      ts_ms: t2 + 1200,
      started_at_ms: t2 - 100,
      finished_at_ms: t2 + 1200,
      bot: 'assistant-bot',
      requested_model: 'qwen4-max',
      selected_model: 'qwen4-max',
      did_failover: true,
      prompt_tokens: 800,
      completion_tokens: 20,
      cached_tokens: 600
    }
  ])

  // 增量重扫：只重发射模型变更的 msg_bot_1（变为 custom-fast-model），非 Bot 会话与未变消息复用 checkpoint
  const second = scanOpencode(home, { checkpoints })
  assert.equal(second.events.length, 1)
  assert.equal(second.events[0].id, 'opencode:ses_bot:msg_bot_1')
  assert.equal(second.events[0].model, 'custom-fast-model')
  assert.equal(second.events[0].rawModel, 'relay/custom-fast-model')

  // 无 checkpoints 全扫核对最终模型归属
  const full = scanOpencode(home, {})
  assert.deepEqual(
    full.events.map((e) => [e.id, e.model]).sort(),
    [
      ['opencode:ses_bot:msg_bot_1', 'custom-fast-model'],
      ['opencode:ses_bot:msg_bot_2', 'qwen4-max'],
      ['opencode:ses_user:msg_user_1', 'qwen4-max']
    ]
  )
})

test('opencode discovers isolated extra bot databases from bot_routing.json and applies routing log overrides', () => {
  const home = freshHome()
  const extHome = path.join(home, 'ext-bot-a', 'opencode-home')
  const extCfg = path.join(extHome, 'opencode.json')
  const extDb = path.join(extHome, '.local', 'share', 'opencode', 'opencode.db')
  writeJson(extCfg, { model: 'relay/qwen4-max' })
  const routingConfig = path.join(home, 'custom-routing', 'bot_routing.json')
  const routingLog = path.join(home, 'custom-routing', 'bot_routing_usage.jsonl')
  writeJson(path.join(home, '.config', 'multi-model-usage', 'config.json'), {
    opencode: {
      routingConfigPath: '~/custom-routing/bot_routing.json',
      routingLogPath: '~/custom-routing/bot_routing_usage.jsonl'
    }
  })
  writeJson(routingConfig, {
    schema_version: 1,
    gateway_enabled: true,
    bots: {
      'external-bot': {
        primary: 'qwen4-max',
        fallback: 'custom-fast-model',
        mutual_fallback: true,
        opencode_config_path: extCfg
      }
    }
  })

  const t1 = recentMs(15_000)
  fs.mkdirSync(path.dirname(extDb), { recursive: true })
  const db = new DatabaseSync(extDb)
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `)
    db.prepare('INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)').run('ses_ext', '/tmp/repo', 'qa check', 'qwen4-max', t1 + 1000)
    db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
      'msg_ext_1',
      'ses_ext',
      t1,
      t1 + 900,
      JSON.stringify(opencodeAssistantData({ providerID: 'relay', modelID: 'qwen4-max', time: { created: t1, completed: t1 + 900 }, tokens: { input: 50, output: 15, reasoning: 0, cache: { read: 150, write: 0 } } }))
    )
  } finally {
    db.close()
  }

  writeJsonl(routingLog, [
    {
      ts_ms: t1 + 900,
      started_at_ms: t1 - 50,
      finished_at_ms: t1 + 900,
      bot: 'external-bot',
      requested_model: 'qwen4-max',
      selected_model: 'custom-fast-model',
      did_failover: true,
      prompt_tokens: 200,
      completion_tokens: 15,
      cached_tokens: 150
    }
  ])

  const result = scanOpencode(home, {})
  assert.equal(result.status.state, 'loaded')
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].id, 'opencode:external-bot:ses_ext:msg_ext_1')
  assert.equal(result.events[0].model, 'custom-fast-model')
  assert.equal(result.events[0].projectName, 'external-bot')
})

test('custom pricing.json direct map, aliases and config.json pricingFiles override pricing with CNY conversion', () => {
  const home = freshHome()
  claudeFile(home, 'demo', 'custom-price', [
    claudeAssistantRow('msg-direct', 'my-direct-model', 1_000_000, 0, 0, 1_000_000),
    claudeAssistantRow('msg-alias', 'my-alias-model-high', 1_000_000, 0, 0, 1_000_000),
    claudeAssistantRow('msg-cny', 'my-cny-model', 1_000_000, 0, 0, 1_000_000)
  ])
  writeJson(path.join(home, '.config', 'multi-model-usage', 'pricing.json'), {
    aliases: { 'my-alias-model': 'my-direct-model' },
    prices: {
      'my-direct-model': { input: 2.5, output: 10, cached: 0.25, cacheWrite: 2.5 }
    }
  })
  writeJson(path.join(home, 'extra-prices.json'), {
    'my-cny-model': { currency: 'CNY', usd_rate: 7, input: 7, output: 21, cache_read: 0.7, cache_write: 7 }
  })
  writeJson(path.join(home, '.config', 'multi-model-usage', 'config.json'), {
    pricingFiles: ['~/extra-prices.json']
  })
  const scanned = scanUsage(home)
  const byId = new Map(scanned.events.map((e) => [e.model, e]))
  assert.equal(byId.get('my-direct-model')?.costUsd, 12.5)
  assert.equal(byId.get('my-direct-model')?.costKind, 'estimated')
  assert.equal(byId.get('my-alias-model-high')?.costUsd, 12.5)
  assert.equal(byId.get('my-alias-model-high')?.costKind, 'estimated')
  assert.equal(byId.get('my-cny-model')?.costUsd, 4)
  assert.equal(byId.get('my-cny-model')?.costKind, 'estimated')
})
