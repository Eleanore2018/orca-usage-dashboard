import test from 'node:test'
import assert from 'node:assert/strict'
import { eventTotalTokens, type UsageEvent, type UsageFilter } from '../src/protocol.ts'
import { buildDashboard, buildModelDetail } from '../src/aggregate.ts'
import { buildInsights } from '../src/insights.ts'
import { estimateCostUsd, normalizeModelName } from '../src/pricing.ts'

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

const filter: UsageFilter = { range: 'today', sources: [], modelQuery: '', selectedDate: null }

const events: UsageEvent[] = [
  makeEvent({ id: 'a', dedupeKey: 'a', inputTokens: 60, cachedInputTokens: 50, outputTokens: 20, reasoningTokens: 40 }),
  makeEvent({ id: 'b', dedupeKey: 'b', inputTokens: 40, cachedInputTokens: 30, outputTokens: 20, reasoningTokens: 40 })
]

const unpricedEvent = makeEvent({
  id: 'u',
  dedupeKey: 'u',
  model: 'local-custom-model',
  rawModel: 'local-custom-model',
  inputTokens: 100,
  outputTokens: 50
})

test('insights dedupe before scope selection and share the winning rows across all views', () => {
  const loser = makeEvent({ projectPath: '/work/code', projectName: 'code', dataKind: 'aggregate', inputTokens: 91 })
  const winner = makeEvent({ projectPath: '/home/.orca/bots/demo', projectName: 'demo', inputTokens: 10 })
  const batch = { events: [loser, winner], statuses: [], revision: '1', lastRefreshMs: nowMs, scanMs: 0 }
  const coding = buildInsights(batch, { filter: { scope: 'coding' }, detailModel: 'gpt-5' }, '/home', nowMs, null)
  assert.equal(coding.scopeBreakdown.coding.tokens, 0)
  assert.equal(coding.dashboard.summary.totalTokens, 0)
  assert.equal(coding.modelDetail, null)
  const bot = buildInsights(batch, { filter: { scope: 'bot' }, detailModel: 'gpt-5', detailProject: winner.projectPath }, '/home', nowMs, null)
  assert.equal(bot.dashboard.summary.totalTokens, 10)
  assert.equal(bot.projectDetail?.summary.totalTokens, 10)
  assert.equal(bot.modelDetail?.requestsTotal, 1)
  assert.equal(bot.hourlyView?.totalTokens, 10)
})

test('aggregates model totals and preserves token categories', () => {
  const result = buildDashboard(events, { range: 'today', sources: [], modelQuery: '', selectedDate: null }, nowMs)
  assert.equal(result.models[0].totalTokens, 220)
  assert.equal(result.models[0].inputTokens, 100)
  assert.equal(result.models[0].cachedInputTokens, 80)
  assert.equal(result.models[0].outputTokens, 40)
})

test('unpriced models do not create a fake cost', () => {
  const result = buildDashboard([unpricedEvent], filter, nowMs)
  assert.equal(result.summary.costUsd, null)
  assert.equal(result.summary.unpricedEventCount, 1)
})

test('summary totals equal the sum of retained model rows', () => {
  const result = buildDashboard(events, filter, nowMs)
  const sum = (pick: (row: (typeof result.models)[number]) => number) =>
    result.models.reduce((acc, row) => acc + pick(row), 0)
  assert.equal(result.summary.totalTokens, sum((r) => r.totalTokens))
  assert.equal(result.summary.inputTokens, sum((r) => r.inputTokens))
  assert.equal(result.summary.cachedInputTokens, sum((r) => r.cachedInputTokens))
  assert.equal(result.summary.cacheWriteTokens, sum((r) => r.cacheWriteTokens))
  assert.equal(result.summary.outputTokens, sum((r) => r.outputTokens))
  assert.equal(result.summary.reasoningTokens, sum((r) => r.reasoningTokens))
  assert.equal(result.summary.requestCount, sum((r) => r.requestCount))
  assert.equal(result.summary.totalTokens, 220)
  assert.equal(result.summary.reasoningTokens, 80)
  assert.equal(result.summary.requestCount, 2)
  assert.equal(result.summary.activeModelCount, 1)
  assert.equal(result.summary.cacheHitPercent, 80)
})

test('priced models get an estimated cost without double counting cached input', () => {
  const result = buildDashboard(events, filter, nowMs)
  // gpt-5: 未缓存输入 20*1.25 + 缓存 80*0.125 + (输出 40+推理 80)*10 = 1235 USD/1M
  assert.ok(Math.abs((result.summary.costUsd ?? NaN) - 0.001235) < 1e-12)
  assert.equal(result.summary.pricedEventCount, 2)
  assert.equal(result.summary.unpricedEventCount, 0)
  assert.ok(Math.abs((result.models[0].costUsd ?? NaN) - 0.001235) < 1e-12)
})

test('reported cost wins over the internal price table', () => {
  const reported = makeEvent({ id: 'r', dedupeKey: 'r', model: 'local-custom-model', rawModel: 'local-custom-model', costUsd: 0.5, costKind: 'reported' })
  const result = buildDashboard([reported], filter, nowMs)
  assert.equal(result.summary.costUsd, 0.5)
  assert.equal(result.summary.pricedEventCount, 1)
  assert.equal(result.summary.unpricedEventCount, 0)
})

test('mixed priced and unpriced events keep the group cost null but expose counts', () => {
  const priced = makeEvent({ id: 'p', dedupeKey: 'p', model: null, rawModel: null, costUsd: 0.2, costKind: 'reported' })
  const unpriced = makeEvent({ id: 'q', dedupeKey: 'q', model: null, rawModel: null, inputTokens: 10 })
  const result = buildDashboard([priced, unpriced], filter, nowMs)
  assert.equal(result.models[0].model, 'unknown')
  assert.equal(result.models[0].costUsd, null)
  assert.equal(result.models[0].pricedEventCount, 1)
  assert.equal(result.models[0].unpricedEventCount, 1)
  assert.equal(result.summary.costUsd, 0.2)
  assert.equal(result.summary.unpricedEventCount, 1)
  assert.equal(result.requests.length, 2)
  assert.ok(result.requests.every((e) => e.model === null && e.rawModel === null))
})

test('model rows keep raw variants and the request list preserves rawModel', () => {
  const variant = makeEvent({ id: 'v', dedupeKey: 'v', rawModel: 'gpt-5' })
  const result = buildDashboard([...events, variant], filter, nowMs)
  assert.deepEqual(result.models[0].rawModels, ['gpt-5', 'openai/gpt-5:latest'])
  assert.deepEqual(
    result.requests.map((e) => e.rawModel).sort(),
    ['gpt-5', 'openai/gpt-5:latest', 'openai/gpt-5:latest']
  )
})

test('empty sources filter means all six supported sources', () => {
  const mixed = [
    makeEvent({ id: 'c1', dedupeKey: 'c1', source: 'claude' }),
    makeEvent({ id: 'x1', dedupeKey: 'x1', source: 'codex' }),
    makeEvent({ id: 'p1', dedupeKey: 'p1', source: 'pi' })
  ]
  const result = buildDashboard(mixed, filter, nowMs)
  assert.equal(result.requests.length, 3)
  assert.deepEqual(result.filter.sources, ['antigravity', 'claude', 'codex', 'opencode', 'gemini', 'pi'])
})

test('source filter keeps only the selected sources', () => {
  const mixed = [
    makeEvent({ id: 'c1', dedupeKey: 'c1', source: 'claude', inputTokens: 100 }),
    makeEvent({ id: 'x1', dedupeKey: 'x1', source: 'codex', inputTokens: 50 })
  ]
  const result = buildDashboard(mixed, { ...filter, sources: ['claude'] }, nowMs)
  assert.equal(result.requests.length, 1)
  assert.equal(result.sources.length, 1)
  assert.equal(result.sources[0].source, 'claude')
  assert.equal(result.summary.totalTokens, 100)
})

test('model query matches normalized names and raw variants case-insensitively', () => {
  const codexVariant = makeEvent({ id: 'cx', dedupeKey: 'cx', rawModel: 'openai/gpt-5-codex:latest' })
  const other = makeEvent({ id: 'o', dedupeKey: 'o', model: 'claude-sonnet-4-5', rawModel: 'claude-sonnet-4-5' })
  const byRaw = buildDashboard([codexVariant, other], { ...filter, modelQuery: 'CODEX' }, nowMs)
  assert.equal(byRaw.requests.length, 1)
  assert.equal(byRaw.requests[0].id, 'cx')
  const byNormalized = buildDashboard([codexVariant, other], { ...filter, modelQuery: 'sonnet' }, nowMs)
  assert.equal(byNormalized.requests.length, 1)
  assert.equal(byNormalized.requests[0].id, 'o')
})

test('range today excludes yesterday events', () => {
  const yesterday = makeEvent({ id: 'y', dedupeKey: 'y', timestampMs: new Date('2026-12-09T23:59:59').getTime() })
  const result = buildDashboard([...events, yesterday], filter, nowMs)
  assert.equal(result.requests.length, 2)
  assert.ok(result.requests.every((e) => e.id !== 'y'))
})

test('selectedDate narrows a wider range to one local day', () => {
  const yesterday = makeEvent({ id: 'y', dedupeKey: 'y', timestampMs: new Date('2026-12-09T12:00:00').getTime(), inputTokens: 7 })
  const result = buildDashboard([...events, yesterday], { ...filter, range: '7d', selectedDate: '2026-12-09' }, nowMs)
  assert.equal(result.requests.length, 1)
  assert.equal(result.requests[0].id, 'y')
  assert.equal(result.days.length, 1)
  assert.equal(result.days[0].date, '2026-12-09')
})

test('model rows sort by totalTokens then requestCount then name', () => {
  const rows = [
    makeEvent({ id: 't1', dedupeKey: 't1', model: 'zzz-tie', rawModel: 'zzz-tie', inputTokens: 100 }),
    makeEvent({ id: 't2', dedupeKey: 't2', model: 'aaa-tie', rawModel: 'aaa-tie', inputTokens: 100 }),
    makeEvent({ id: 't3', dedupeKey: 't3', model: 'bbb-more-requests', rawModel: 'bbb-more-requests', inputTokens: 50 }),
    makeEvent({ id: 't4', dedupeKey: 't4', model: 'bbb-more-requests', rawModel: 'bbb-more-requests', inputTokens: 50 }),
    makeEvent({ id: 't5', dedupeKey: 't5', model: 'top-model', rawModel: 'top-model', inputTokens: 200 })
  ]
  const result = buildDashboard(rows, filter, nowMs)
  assert.deepEqual(result.models.map((r) => r.model), ['top-model', 'bbb-more-requests', 'aaa-tie', 'zzz-tie'])
})

test('daily rows ascend by date and break down models by tokens', () => {
  const yesterday = makeEvent({ id: 'y', dedupeKey: 'y', timestampMs: new Date('2026-12-09T12:00:00').getTime(), model: 'claude-sonnet-4-5', rawModel: 'claude-sonnet-4-5', inputTokens: 30 })
  const result = buildDashboard([...events, yesterday], { ...filter, range: '7d' }, nowMs)
  assert.deepEqual(result.days.map((d) => d.date), ['2026-12-09', '2026-12-10'])
  assert.equal(result.days[1].totalTokens, 220)
  assert.deepEqual(result.days[1].models, [{ model: 'gpt-5', totalTokens: 220 }])
  assert.deepEqual(result.days[0].models, [{ model: 'claude-sonnet-4-5', totalTokens: 30 }])
})

test('buildDashboard dedupes overlapping records before summing', () => {
  const detail = makeEvent({ id: 'd', dedupeKey: 'same', inputTokens: 10, outputTokens: 5 })
  const aggregate = makeEvent({ id: 'g', dedupeKey: 'same', dataKind: 'aggregate', confidence: 'low', inputTokens: 99, outputTokens: 99 })
  const result = buildDashboard([aggregate, detail], filter, nowMs)
  assert.equal(result.summary.totalTokens, 15)
  assert.equal(result.summary.requestCount, 1)
  assert.equal(result.requests.length, 1)
  const codexStatus = result.sourceStatuses.find((s) => s.source === 'codex')
  assert.equal(codexStatus?.duplicateCount, 1)
  assert.equal(codexStatus?.state, 'duplicate-detected')
})

test('project rows group by path with branches and sort by tokens', () => {
  const alphaMain = makeEvent({ id: 'a1', dedupeKey: 'a1', projectPath: '/tmp/alpha', projectName: 'alpha', gitBranch: 'main', inputTokens: 40 })
  const alphaDev = makeEvent({ id: 'a2', dedupeKey: 'a2', projectPath: '/tmp/alpha', projectName: 'alpha', gitBranch: 'dev', inputTokens: 40 })
  const beta = makeEvent({ id: 'b1', dedupeKey: 'b1', projectPath: '/tmp/beta', projectName: 'beta', inputTokens: 100 })
  const noProject = makeEvent({ id: 'n1', dedupeKey: 'n1', inputTokens: 5 })
  const result = buildDashboard([alphaMain, alphaDev, beta, noProject], filter, nowMs)
  assert.deepEqual(result.projects.map((p) => p.projectName), ['beta', 'alpha', 'unknown'])
  assert.deepEqual(result.projects[1].gitBranches, ['dev', 'main'])
  assert.equal(result.projects[1].totalTokens, 80)
  assert.equal(result.projects[2].projectPath, null)
  assert.equal(result.models[0].projectCount, 3)
})

test('source statuses mark unused sources missing and used sources loaded', () => {
  const result = buildDashboard(events, filter, nowMs)
  const bySource = new Map(result.sourceStatuses.map((s) => [s.source, s]))
  assert.equal(result.sourceStatuses.length, 6)
  assert.equal(bySource.get('codex')?.state, 'loaded')
  assert.equal(bySource.get('codex')?.eventCount, 2)
  assert.equal(bySource.get('claude')?.state, 'missing')
  assert.equal(bySource.get('claude')?.eventCount, 0)
})

test('requests carry estimated cost and kind for priced models without mutating inputs', () => {
  const result = buildDashboard(events, filter, nowMs)
  const byId = new Map(result.requests.map((e) => [e.id, e]))
  const a = byId.get('a')
  const b = byId.get('b')
  assert.ok(a && b)
  // gpt-5 单价：a = (10*1.25 + 50*0.125 + 60*10)/1M = 0.00061875；b = (10*1.25 + 30*0.125 + 60*10)/1M = 0.00061625
  assert.equal(a.costKind, 'estimated')
  assert.ok(Math.abs((a.costUsd ?? NaN) - 0.00061875) < 1e-12)
  assert.equal(b.costKind, 'estimated')
  assert.ok(Math.abs((b.costUsd ?? NaN) - 0.00061625) < 1e-12)
  assert.ok(Math.abs((result.summary.costUsd ?? NaN) - ((a.costUsd ?? 0) + (b.costUsd ?? 0))) < 1e-12)
  assert.equal(result.summary.pricedEventCount, 2)
  assert.equal(result.summary.unpricedEventCount, 0)
  assert.equal(events[0].costUsd, null)
  assert.equal(events[0].costKind, 'unpriced')
  assert.equal(events[1].costUsd, null)
  assert.equal(events[1].costKind, 'unpriced')
})

test('requests preserve explicitly reported cost and kind', () => {
  const reported = makeEvent({ id: 'r', dedupeKey: 'r', costUsd: 0.5, costKind: 'reported' })
  const result = buildDashboard([reported], filter, nowMs)
  assert.equal(result.requests[0].costUsd, 0.5)
  assert.equal(result.requests[0].costKind, 'reported')
  assert.equal(result.summary.costUsd, 0.5)
  assert.equal(result.summary.pricedEventCount, 1)
})

test('requests stay null and unpriced when no price rule matches', () => {
  const result = buildDashboard([unpricedEvent], filter, nowMs)
  assert.equal(result.requests[0].costUsd, null)
  assert.equal(result.requests[0].costKind, 'unpriced')
  assert.equal(result.summary.costUsd, null)
  assert.equal(result.summary.unpricedEventCount, 1)
})

test('normalizeModelName strips known prefixes, tags and dated suffixes only', () => {
  assert.equal(normalizeModelName('openai/gpt-5-codex:latest'), 'gpt-5-codex')
  assert.equal(normalizeModelName('anthropic/claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5')
  assert.equal(normalizeModelName('claude-3-5-sonnet-20241022'), 'claude-3-5-sonnet')
  assert.equal(normalizeModelName('openrouter/anthropic/claude-opus-4:beta'), 'claude-opus-4')
  assert.equal(normalizeModelName('qwen/qwen3-max:free'), 'qwen3-max')
  assert.equal(normalizeModelName('relay/qwen4-max'), 'qwen4-max')
  assert.equal(normalizeModelName('google/gemini-2.5-pro'), 'gemini-2.5-pro')
  assert.equal(normalizeModelName('local-custom-model'), 'local-custom-model')
  assert.equal(normalizeModelName('gpt-5-mini'), 'gpt-5-mini')
  assert.equal(normalizeModelName(null), 'unknown')
  assert.equal(normalizeModelName('  '), 'unknown')
})

test('normalizeModelName matches known prefixes case-insensitively', () => {
  assert.equal(normalizeModelName('OpenAI/GPT-5-Codex:latest'), 'GPT-5-Codex')
  assert.equal(normalizeModelName('ANTHROPIC/claude-opus-4'), 'claude-opus-4')
  assert.equal(normalizeModelName('OpenRouter/Anthropic/claude-sonnet-4-5'), 'claude-sonnet-4-5')
  assert.equal(normalizeModelName('RELAY/Qwen4-Max'), 'Qwen4-Max')
})

test('normalizeModelName keeps unknown path prefixes in the display name', () => {
  assert.equal(normalizeModelName('mycompany/custom-model'), 'mycompany/custom-model')
  assert.equal(normalizeModelName('unknown-vendor/gpt-5'), 'unknown-vendor/gpt-5')
  assert.equal(normalizeModelName('mycompany/openai/gpt-5'), 'mycompany/openai/gpt-5')
  assert.equal(normalizeModelName('mycompany/custom-model-20250101'), 'mycompany/custom-model')
})

test('estimateCostUsd prices per million tokens and returns null without a rule', () => {
  const zero = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 }
  assert.equal(estimateCostUsd('gpt-5', { ...zero, inputTokens: 1_000_000 }), 1.25)
  assert.equal(estimateCostUsd('gpt-5', { ...zero, inputTokens: 1_000_000, cachedInputTokens: 1_000_000 }), 0.125)
  assert.equal(estimateCostUsd('gpt-5', { ...zero, cacheWriteTokens: 1_000_000 }), 1.25)
  assert.equal(estimateCostUsd('gpt-5', { ...zero, outputTokens: 1_000_000 }), 10)
  assert.equal(estimateCostUsd('gpt-5', { ...zero, reasoningTokens: 1_000_000 }), 10)
  assert.equal(estimateCostUsd('claude-sonnet-4-5', { ...zero, inputTokens: 1_000_000 }), 3)
  assert.equal(estimateCostUsd('gemini-2.5-flash', { ...zero, outputTokens: 1_000_000 }), 2.5)
  assert.equal(estimateCostUsd('deepseek-chat', { ...zero, inputTokens: 1_000_000 }), 0.27)
  assert.equal(estimateCostUsd('qwen3-max', { ...zero, inputTokens: 1_000_000 }), 0.4)
  assert.equal(estimateCostUsd('qwen4-max', { ...zero, inputTokens: 1_000_000 }), 1.5)
  assert.equal(estimateCostUsd('qwen4-max', { ...zero, outputTokens: 1_000_000 }), 4.28)
  assert.equal(estimateCostUsd('qwen4-max', { ...zero, inputTokens: 1_000_000, cachedInputTokens: 1_000_000 }), 0.01)
  assert.equal(estimateCostUsd('deepseek-v4.1-flash', { ...zero, inputTokens: 1_000_000 }), 0.2)
  assert.equal(estimateCostUsd('deepseek-v4-1-flash-261214', { ...zero, outputTokens: 1_000_000 }), 0.5)
  assert.equal(estimateCostUsd('claude-opus-4-5', { ...zero, inputTokens: 1_000_000 }), 5)
  assert.equal(estimateCostUsd('claude-opus-4-5', { ...zero, outputTokens: 1_000_000 }), 25)
  assert.equal(estimateCostUsd('gemini-2.5-pro', { ...zero, inputTokens: 1_000_000 }), 1.25)
  assert.equal(estimateCostUsd('local-custom-model', { ...zero, inputTokens: 1_000_000 }), null)
  assert.equal(estimateCostUsd(null, { ...zero, inputTokens: 1_000_000 }), null)
})

// ---------- 修复轮（Task 6 review）回归：I-1 totalTokens 计入 cacheWrite、缓存读取只计一次 ----------

test('fix I-1: totalTokens includes cacheWriteTokens exactly once without double-counting cached input', () => {
  const cached = makeEvent({ id: 'cw', dedupeKey: 'cw', inputTokens: 100, cachedInputTokens: 80, cacheWriteTokens: 25, outputTokens: 40, reasoningTokens: 10 })
  const result = buildDashboard([cached], { ...filter, range: 'all' }, nowMs)
  // total = input(已含 cached 80) + cacheWrite 25 + output 40 + reasoning 10 = 175；
  // 绝不能再加 cachedInputTokens（那会双计缓存读取）。
  assert.equal(result.summary.totalTokens, 175)
  assert.equal(result.summary.totalTokens, result.summary.inputTokens + result.summary.cacheWriteTokens + result.summary.outputTokens + result.summary.reasoningTokens)
  assert.equal(result.summary.cachedInputTokens, 80)
  assert.equal(result.summary.cacheWriteTokens, 25)
  const model = result.models[0]
  assert.equal(model.totalTokens, 175)
  assert.equal(model.totalTokens, model.inputTokens + model.cacheWriteTokens + model.outputTokens + model.reasoningTokens)
  assert.equal(result.sources[0].totalTokens, 175)
  assert.equal(result.projects[0].totalTokens, 175)
  assert.equal(result.days[0].totalTokens, 175)
  assert.deepEqual(result.days[0].models, [{ model: 'gpt-5', totalTokens: 175 }])
  assert.deepEqual(model.daily.map((day) => day.totalTokens), [175])
  assert.deepEqual(model.daily[0].models, [{ model: 'gpt-5', totalTokens: 175 }])
})

test('fix I-1: model detail distributions and share use the same cacheWrite-inclusive total', () => {
  const a = makeEvent({ id: 'd1', dedupeKey: 'd1', projectPath: '/tmp/a', projectName: 'a', inputTokens: 100, cachedInputTokens: 80, cacheWriteTokens: 25, outputTokens: 40, reasoningTokens: 10 })
  const b = makeEvent({ id: 'd2', dedupeKey: 'd2', source: 'claude', model: 'gpt-5', projectPath: '/tmp/b', projectName: 'b', inputTokens: 50, cacheWriteTokens: 5, outputTokens: 10 })
  const detail = buildModelDetail([a, b], { ...filter, range: 'all' }, 'gpt-5', nowMs)
  assert.ok(detail)
  const detailTotal = 175 + 65
  assert.equal(detail.sources.reduce((sum, row) => sum + row.totalTokens, 0), detailTotal)
  assert.equal(detail.projects.reduce((sum, row) => sum + row.totalTokens, 0), detailTotal)
  const codexShare = detail.sources.find((row) => row.source === 'codex')
  assert.equal(codexShare?.sharePercent, 72.92)
})

test('fix I-1: aggregate-only events follow the same cacheWrite-inclusive identity', () => {
  const agg = makeEvent({ id: 'ag', dedupeKey: 'ag', dataKind: 'aggregate', confidence: 'low', inputTokens: 140, cachedInputTokens: 40, cacheWriteTokens: 5, outputTokens: 30, reasoningTokens: 10, requestCount: 2 })
  const result = buildDashboard([agg], { ...filter, range: 'all' }, nowMs)
  assert.equal(result.summary.totalTokens, 185)
  assert.equal(result.summary.totalTokens, result.summary.inputTokens + result.summary.cacheWriteTokens + result.summary.outputTokens + result.summary.reasoningTokens)
  assert.equal(result.models[0].totalTokens, 185)
})

test('fix I-1: eventTotalTokens is the single shared formula and never adds cachedInputTokens', () => {
  // 公式只依赖 input/cacheWrite/output/reasoning 四个字段；cachedInputTokens 已含在 input 内，不参与求和。
  const tokens = { inputTokens: 100, cacheWriteTokens: 25, outputTokens: 40, reasoningTokens: 10 }
  assert.equal(eventTotalTokens(tokens), 175)
  assert.equal(eventTotalTokens({ inputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 }), 0)
})
test('hourly bars use filtered local-hour detail before paging and exclude untimed aggregates', () => {
  const rows = [...events, { ...events[0] },
    makeEvent({ dedupeKey: 'cw', id: 'cw', cacheWriteTokens: 7, timestampMs: nowMs - 3600000 }),
    makeEvent({ dedupeKey: 'other', source: 'claude', inputTokens: 1 }),
    makeEvent({ dedupeKey: 'agg', inputTokens: 900, requestCount: 3, dataKind: 'aggregate' })]
  const scope = { ...filter, sources: ['codex'] as UsageFilter['sources'] }
  const data = buildDashboard(rows, scope, nowMs, { hourly: true, requestsLimit: 0 })
  assert.equal(data.requests.length, 0)
  assert.equal(data.summary.totalTokens, 1127)
  assert.equal(data.hourlyTokens?.length, 24)
  assert.equal(data.hourlyTokens?.[15], 220)
  assert.equal(data.hourlyTokens?.[14], 7)
  assert.equal(data.hourlyTokens?.reduce((a,b) => a+b), 227)
  assert.equal(buildDashboard(rows, scope, nowMs).hourlyTokens, undefined)
  assert.equal(buildDashboard(rows, { ...scope, range: 'all' }, nowMs, { hourly: true }).hourlyTokens, undefined)
  assert.equal(buildDashboard(rows, { ...scope, range: 'all', selectedDate: '2026-12-10' }, nowMs, { hourly: true }).hourlyTokens?.[15], 220)
})

test('buildInsights heatmap aggregates daily, dailyHours, weekdayHours, excludes aggregate-only from hourly, and preserves range on selectedDate', () => {
  // 2026-12-10 is Thursday (dow=3)
  const pricedDetail = makeEvent({
    id: 'hm1', dedupeKey: 'hm1', timestampMs: new Date('2026-12-10T15:20:00').getTime(),
    inputTokens: 100, outputTokens: 20, requestCount: 2, costUsd: 0.45, costKind: 'reported'
  })
  const unpricedDetail = makeEvent({
    id: 'hm2', dedupeKey: 'hm2', timestampMs: new Date('2026-12-10T15:40:00').getTime(),
    inputTokens: 50, outputTokens: 10, requestCount: 1, model: 'custom-unpriced', costUsd: null, costKind: 'unpriced'
  })
  const prevDayDetail = makeEvent({
    id: 'hm3', dedupeKey: 'hm3', timestampMs: new Date('2026-12-09T10:15:00').getTime(),
    inputTokens: 80, outputTokens: 20, requestCount: 1, costUsd: 0.2, costKind: 'reported'
  })
  const aggOnly = makeEvent({
    id: 'hm4', dedupeKey: 'hm4', timestampMs: new Date('2026-12-10T00:00:00').getTime(),
    inputTokens: 300, outputTokens: 0, requestCount: 3, dataKind: 'aggregate', costUsd: null, costKind: 'unpriced'
  })
  const batch = {
    revision: 'r1', statuses: [], lastRefreshMs: nowMs, scanMs: 5,
    events: [pricedDetail, unpricedDetail, prevDayDetail, aggOnly]
  }

  // today: 1 row in dailyHours, hourly excludes aggregate-only and reports unassignedHourlyTokens
  const todayRes = buildInsights(batch, { filter: { range: 'today' } }, '/home', nowMs, null)
  assert.equal(todayRes.heatmap.todayKey, '2026-12-10')
  assert.equal(todayRes.heatmap.currentHour, 15)
  assert.equal(todayRes.heatmap.dailyHours?.length, 1)
  assert.equal(todayRes.heatmap.dailyHours?.[0].date, '2026-12-10')
  assert.equal(todayRes.heatmap.dailyHours?.[0].hours[15].totalTokens, 180)
  assert.equal(todayRes.heatmap.dailyHours?.[0].hours[15].requestCount, 3)
  assert.equal(todayRes.heatmap.dailyHours?.[0].hours[15].costUsd, 0.45)
  assert.equal(todayRes.heatmap.dailyHours?.[0].hours[15].unpricedEventCount, 1)
  assert.equal(todayRes.heatmap.unassignedHourlyTokens, 300)
  // Day cell includes aggregate-only tokens too
  assert.equal(todayRes.heatmap.days.length, 1)
  assert.equal(todayRes.heatmap.days[0].totalTokens, 480)
  assert.equal(todayRes.heatmap.days[0].costUsd, 0.45)
  assert.equal(todayRes.heatmap.days[0].unpricedEventCount, 2)

  // week: 7 rows Mon (12-07) .. Sun (12-13)
  const weekRes = buildInsights(batch, { filter: { range: 'week' } }, '/home', nowMs, null)
  assert.equal(weekRes.heatmap.dailyHours?.length, 7)
  assert.equal(weekRes.heatmap.dailyHours?.[0].date, '2026-12-07')
  assert.equal(weekRes.heatmap.dailyHours?.[6].date, '2026-12-13')

  // 7d + selectedDate preserves full 7d heatmap while narrowing hourlyView
  const focused = buildInsights(batch, { filter: { range: '7d', selectedDate: '2026-12-09' } }, '/home', nowMs, null)
  assert.equal(focused.heatmap.days.length, 2)
  assert.equal(focused.heatmap.dailyHours?.length, 7)
  assert.equal(focused.hourlyView?.date, '2026-12-09')
  assert.equal(focused.hourlyView?.hours[10].costUsd, 0.2)

  // 30d: dailyHours is null, weekdayHours populated (Wed=2 hour 10, Thu=3 hour 15)
  const monthRes = buildInsights(batch, { filter: { range: '30d' } }, '/home', nowMs, null)
  assert.equal(monthRes.heatmap.dailyHours, null)
  assert.equal(monthRes.heatmap.weekdayHours[2][10].totalTokens, 100)
  assert.equal(monthRes.heatmap.weekdayHours[3][15].totalTokens, 180)
})
