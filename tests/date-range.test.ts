import test from 'node:test'
import assert from 'node:assert/strict'
import { getRangeBounds, startOfLocalDayMs, toLocalDateKey } from '../src/date-range.ts'

function localTimestamp(value: string): number {
  const parsed = new Date(value).getTime()
  assert.ok(Number.isFinite(parsed))
  return parsed
}

test('today begins at local midnight', () => {
  const nowMs = localTimestamp('2026-12-10T15:00:00')
  const bounds = getRangeBounds('today', nowMs)
  assert.equal(bounds.startMs, localTimestamp('2026-12-10T00:00:00'))
  assert.equal(bounds.endMs, localTimestamp('2026-12-11T00:00:00'))
  assert.ok(bounds.startMs <= nowMs && nowMs < bounds.endMs)
})

test('week starts on local Monday', () => {
  const bounds = getRangeBounds('week', localTimestamp('2026-12-10T15:00:00'))
  assert.equal(toLocalDateKey(bounds.startMs), '2026-12-07')
})

test('Monday keeps its own midnight for today and week', () => {
  const nowMs = localTimestamp('2026-12-07T08:30:00')
  assert.equal(getRangeBounds('today', nowMs).startMs, localTimestamp('2026-12-07T00:00:00'))
  assert.equal(getRangeBounds('week', nowMs).startMs, localTimestamp('2026-12-07T00:00:00'))
})

test('Sunday week still starts on the previous Monday', () => {
  const nowMs = localTimestamp('2026-12-13T21:00:00')
  const bounds = getRangeBounds('week', nowMs)
  assert.equal(toLocalDateKey(bounds.startMs), '2026-12-07')
  assert.equal(bounds.endMs, localTimestamp('2026-12-14T00:00:00'))
  assert.equal(getRangeBounds('today', nowMs).startMs, localTimestamp('2026-12-13T00:00:00'))
})

test('7d covers today plus six previous local dates', () => {
  const bounds = getRangeBounds('7d', localTimestamp('2026-12-10T15:00:00'))
  assert.equal(toLocalDateKey(bounds.startMs), '2026-12-04')
  assert.equal(bounds.endMs, localTimestamp('2026-12-11T00:00:00'))
})

test('30d covers today plus twenty-nine previous local dates', () => {
  const bounds = getRangeBounds('30d', localTimestamp('2026-12-10T15:00:00'))
  assert.equal(toLocalDateKey(bounds.startMs), '2026-11-11')
  assert.equal(bounds.endMs, localTimestamp('2026-12-11T00:00:00'))
})

test('all keeps every epoch timestamp up to next local midnight', () => {
  const bounds = getRangeBounds('all', localTimestamp('2026-12-10T15:00:00'))
  assert.equal(bounds.startMs, 0)
  assert.equal(bounds.endMs, localTimestamp('2026-12-11T00:00:00'))
})

test('toLocalDateKey pads month and day from local fields', () => {
  assert.equal(toLocalDateKey(localTimestamp('2026-01-05T23:59:59')), '2026-01-05')
})

test('startOfLocalDayMs is idempotent', () => {
  const midnight = startOfLocalDayMs(localTimestamp('2026-12-10T15:00:00'))
  assert.equal(startOfLocalDayMs(midnight), midnight)
})