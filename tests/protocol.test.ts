import test from 'node:test'
import assert from 'node:assert/strict'
import { SOURCE_LABELS, eventTotalTokens, type UsageEvent } from '../src/protocol.ts'

test('exposes all six supported sources', () => {
  assert.deepEqual(Object.keys(SOURCE_LABELS).sort(), [
    'antigravity',
    'claude',
    'codex',
    'gemini',
    'opencode',
    'pi'
  ])
})

test('UsageEvent represents a complete normalized usage record', () => {
  const event: UsageEvent = {
    id: 'codex:session-1:turn-1',
    source: 'codex',
    model: 'gpt-5-codex',
    rawModel: 'openai/gpt-5-codex:latest',
    timestampMs: 1_800_000_000_000,
    sessionId: 'session-1',
    sessionTitle: 'demo',
    projectPath: '/tmp/demo',
    projectName: 'demo',
    gitBranch: 'main',
    inputTokens: 10,
    cachedInputTokens: 4,
    cacheWriteTokens: 0,
    outputTokens: 6,
    reasoningTokens: 2,
    requestCount: 1,
    status: 'success',
    costUsd: null,
    costKind: 'unpriced',
    dataKind: 'detail',
    confidence: 'high',
    dedupeKey: 'codex:session-1:turn-1:10:4:0:6:2'
  }
  // 统一总量口径：input 已含 cachedInput（只计一次），cacheWrite/output/reasoning 单列计入。
  assert.equal(eventTotalTokens(event), event.inputTokens + event.cacheWriteTokens + event.outputTokens + event.reasoningTokens)
  assert.equal(eventTotalTokens(event), 18)
  assert.equal(eventTotalTokens({ ...event, cacheWriteTokens: 7 }), 25)
})