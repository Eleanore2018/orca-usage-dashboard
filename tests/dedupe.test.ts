import test from 'node:test'
import assert from 'node:assert/strict'
import type { UsageEvent } from '../src/protocol.ts'
import { dedupeUsageEvents } from '../src/aggregate.ts'

const nowMs = new Date('2026-12-10T15:00:00').getTime()

function makeEvent(overrides: Partial<UsageEvent>): UsageEvent {
  return {
    id: 'event-1',
    source: 'codex',
    model: 'gpt-5',
    rawModel: 'openai/gpt-5:latest',
    timestampMs: nowMs,
    sessionId: 'session-1',
    sessionTitle: null,
    projectPath: null,
    projectName: null,
    gitBranch: null,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    requestCount: 1,
    status: 'success',
    costUsd: null,
    costKind: 'unpriced',
    dataKind: 'detail',
    confidence: 'high',
    dedupeKey: 'event-1',
    ...overrides
  }
}

const detailEvent = makeEvent({ id: 'detail', dataKind: 'detail', confidence: 'high', dedupeKey: 'same', inputTokens: 10, outputTokens: 5 })
const aggregateEvent = makeEvent({ id: 'aggregate', dataKind: 'aggregate', confidence: 'low', dedupeKey: 'same', inputTokens: 99, outputTokens: 99 })

test('keeps the detail event when aggregate and detail overlap', () => {
  const result = dedupeUsageEvents([aggregateEvent, detailEvent])
  assert.deepEqual(result.events, [detailEvent])
  assert.equal(result.duplicateCount, 1)
})

test('detail outranks aggregate even when the aggregate claims high confidence', () => {
  const confidentAggregate = makeEvent({ id: 'ga', dataKind: 'aggregate', confidence: 'high', dedupeKey: 'k' })
  const weakDetail = makeEvent({ id: 'wd', dataKind: 'detail', confidence: 'low', dedupeKey: 'k' })
  const result = dedupeUsageEvents([confidentAggregate, weakDetail])
  assert.deepEqual(result.events, [weakDetail])
})

test('within the same data kind higher confidence wins', () => {
  const low = makeEvent({ id: 'l', confidence: 'low', dedupeKey: 'k', timestampMs: nowMs + 1000 })
  const medium = makeEvent({ id: 'm', confidence: 'medium', dedupeKey: 'k' })
  const high = makeEvent({ id: 'h', confidence: 'high', dedupeKey: 'k', timestampMs: nowMs - 1000 })
  const result = dedupeUsageEvents([low, medium, high])
  assert.deepEqual(result.events, [high])
  assert.equal(result.duplicateCount, 2)
})

test('within the same kind and confidence the latest timestamp wins', () => {
  const older = makeEvent({ id: 'old', dedupeKey: 'k', timestampMs: nowMs - 60_000 })
  const newer = makeEvent({ id: 'new', dedupeKey: 'k', timestampMs: nowMs })
  const result = dedupeUsageEvents([newer, older])
  assert.deepEqual(result.events, [newer])
  assert.equal(result.duplicateCount, 1)
})

test('duplicate counts are tracked per source of the dropped events', () => {
  const claudeAggregate = makeEvent({ id: 'ca', source: 'claude', dataKind: 'aggregate', confidence: 'low', dedupeKey: 'k1' })
  const claudeDetail = makeEvent({ id: 'cd', source: 'claude', dedupeKey: 'k1' })
  const codexAggregate = makeEvent({ id: 'xa', source: 'codex', dataKind: 'aggregate', confidence: 'low', dedupeKey: 'k2' })
  const codexDetail = makeEvent({ id: 'xd', source: 'codex', dedupeKey: 'k2' })
  const result = dedupeUsageEvents([claudeAggregate, codexAggregate, claudeDetail, codexDetail])
  assert.equal(result.duplicateCount, 2)
  assert.deepEqual(result.duplicatesBySource, { claude: 1, codex: 1 })
  assert.deepEqual(result.events, [claudeDetail, codexDetail])
})

test('the same object appearing twice counts as one duplicate and keeps the first occurrence', () => {
  const other = makeEvent({ id: 'other', dedupeKey: 'other' })
  const result = dedupeUsageEvents([detailEvent, other, detailEvent])
  assert.deepEqual(result.events.map(event => event.id), ['detail', 'other'])
  assert.equal(result.duplicateCount, 1)
  assert.equal(result.duplicatesBySource[detailEvent.source], 1)
})

test('events without duplicates pass through in input order', () => {
  const a = makeEvent({ id: 'a', dedupeKey: 'ka' })
  const b = makeEvent({ id: 'b', dedupeKey: 'kb' })
  const result = dedupeUsageEvents([a, b])
  assert.deepEqual(result.events, [a, b])
  assert.equal(result.duplicateCount, 0)
  assert.deepEqual(result.duplicatesBySource, {})
})

test('retained events keep their relative input order', () => {
  const first = makeEvent({ id: 'first', dedupeKey: 'k', timestampMs: nowMs - 1000 })
  const other = makeEvent({ id: 'other', dedupeKey: 'other' })
  const winner = makeEvent({ id: 'winner', dedupeKey: 'k', timestampMs: nowMs })
  const result = dedupeUsageEvents([first, other, winner])
  assert.deepEqual(result.events, [other, winner])
})

test('events without a dedupe key are never merged', () => {
  const a = makeEvent({ id: 'a', dedupeKey: '' })
  const b = makeEvent({ id: 'b', dedupeKey: '' })
  const result = dedupeUsageEvents([a, b])
  assert.deepEqual(result.events, [a, b])
  assert.equal(result.duplicateCount, 0)
})

test('same dedupeKey from different sources never removes each other', () => {
  const claudeEvent = makeEvent({ id: 'c', source: 'claude', dedupeKey: 'shared-key' })
  const codexEvent = makeEvent({ id: 'x', source: 'codex', dedupeKey: 'shared-key' })
  const result = dedupeUsageEvents([claudeEvent, codexEvent])
  assert.deepEqual(result.events, [claudeEvent, codexEvent])
  assert.equal(result.duplicateCount, 0)
  assert.deepEqual(result.duplicatesBySource, {})
})

test('shared key across sources still dedupes within each source by priority', () => {
  const claudeAggregate = makeEvent({ id: 'ca', source: 'claude', dataKind: 'aggregate', confidence: 'low', dedupeKey: 'shared' })
  const claudeDetail = makeEvent({ id: 'cd', source: 'claude', dedupeKey: 'shared' })
  const codexDetail = makeEvent({ id: 'xd', source: 'codex', dedupeKey: 'shared' })
  const result = dedupeUsageEvents([claudeAggregate, codexDetail, claudeDetail])
  assert.deepEqual(result.events, [codexDetail, claudeDetail])
  assert.equal(result.duplicateCount, 1)
  assert.deepEqual(result.duplicatesBySource, { claude: 1 })
})
