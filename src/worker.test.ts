// Runs src/worker.ts's activate(orca) over a mock host: smoke tests for the dashboard requests.
// The refresh smoke disables all six sources in settings so scanAllSources does no real file I/O;
// real scanner behavior (serialization, failure isolation) is covered by tests/worker.test.ts.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { registerDashboard, deactivate } from './worker'
const main = { default: registerDashboard, deactivate }

const SOURCES = ['antigravity', 'claude', 'codex', 'opencode', 'gemini', 'pi'] as const

test('getDashboard answers an empty dashboard without scanning', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const answer = await worker.request('getDashboard')
  assert.equal(answer.dashboard.summary.totalTokens, 0)
  assert.equal(answer.dashboard.filter.range, 'today')
  assert.equal(answer.refreshing, false)
  assert.equal(answer.lastSuccessfulRefreshMs, null)
  assert.equal(answer.refreshError, null)
  assert.deepEqual(
    answer.dashboard.sourceStatuses.map((status) => status.source),
    [...SOURCES]
  )
  assert.deepEqual(worker.posts, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('refresh with all sources disabled stores a snapshot and posts dashboard.updated once', async () => {
  const settings = Object.fromEntries(SOURCES.map((source) => [`sources.${source}.enabled`, false]))
  const host = mockHost({ settings })
  const worker = await mountWorker(main, { host })
  const answer = await worker.request('refresh', { kind: 'refresh' })
  assert.equal(answer.dashboard.summary.totalTokens, 0)
  assert.equal(answer.refreshError, null)
  assert.ok(answer.lastSuccessfulRefreshMs !== null)
  assert.equal(worker.posts.filter((post) => post.event === 'dashboard.updated').length, 1)
  const stored = host.data().storage['dashboard.snapshot.v1'] as { summary: { totalTokens: number } } | undefined
  assert.ok(stored, 'the official snapshot key must be written')
  assert.equal(stored.summary.totalTokens, 0)
  assert.ok(host.data().storage['dashboard.settings.v1'], 'the settings key must be written')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('HTML sidebar reads the committed dashboard and opens a page through the existing worker', async () => {
  const settings = Object.fromEntries(SOURCES.map(source => [`sources.${source}.enabled`, false]))
  const worker = await mountWorker(main, { host: mockHost({ settings }) })
  try {
    const panel = await worker.request('getInsightsPreview', { action: 'refresh', filter: { range: 'today' } })
    const current = await worker.request('getDashboard')
    assert.equal(panel.lastSuccessfulRefreshMs, current.lastSuccessfulRefreshMs)
    assert.deepEqual(panel.dashboard.summary, current.dashboard.summary)
    assert.equal(panel.hourlyView?.hours.length, 24)
    assert.deepEqual(panel.enabledSources, Object.fromEntries(SOURCES.map(source => [source, false])))
    const filtered = await worker.request('getInsightsPreview', { summaryOnly: true, filter: { range: '7d', scope: 'bot' } })
    const page = await worker.request('getRequestPage', { filter: { range: '7d', scope: 'bot' }, page: 1 })
    assert.equal(page.total, filtered.dashboard.requestsTotal)
    assert.equal(page.page, 1)
    assert.equal(filtered.scope, 'bot')
    assert.equal(filtered.revision, panel.revision)
    assert.equal(filtered.hourlyView, null)
    assert.equal(worker.posts.length, 1)
  } finally {
    await worker.deactivate()
  }
})

test('deactivate unregisters request handlers and commands', async () => {
  // 禁用全部来源：refresh 命令不做任何真实文件 I/O，与其余 smoke 一致。
  const settings = Object.fromEntries(SOURCES.map((source) => [`sources.${source}.enabled`, false]))
  const host = mockHost({ settings })
  const worker = await mountWorker(main, { host })
  await worker.request('getDashboard')
  await worker.command('multi-model-usage.refresh')
  await worker.deactivate()
  await assert.rejects(worker.request('getDashboard'), (error: unknown) => (error as { code?: string }).code === 'unknown_method')
  await assert.rejects(worker.command('multi-model-usage.refresh'))
})

test('re-activate leaves no stale registrations behind', async () => {
  const settings = Object.fromEntries(SOURCES.map((source) => [`sources.${source}.enabled`, false]))
  const host = mockHost({ settings })
  const first = await mountWorker(main, { host })
  await first.request('refresh', { kind: 'refresh' })
  // 重复激活：旧 core 与旧注册项必须全部释放，新请求只由新注册项应答。
  const second = await mountWorker(main, { host })
  const answer = await second.request('refresh', { kind: 'refresh' })
  assert.equal(answer.refreshError, null)
  assert.equal(second.posts.filter((post) => post.event === 'dashboard.updated').length, 1)
  assert.deepEqual(second.refusals, [])
  await second.deactivate()
  await assert.rejects(second.request('refresh', { kind: 'refresh' }), (error: unknown) => (error as { code?: string }).code === 'unknown_method')
})
