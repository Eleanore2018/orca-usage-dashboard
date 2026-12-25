// Worker 运行时行为测试：createTestWorker 注入 scanner 与假 Orca API，不读取任何真实用户数据。
// 覆盖：刷新串行化（重叠请求只扫一次 + 最多一次 pending）、失败保留上一份快照、
// getDashboard 四维过滤、成功替换后 post 一次 dashboard.updated、存储恢复、坏/空存储走空看板、
// 单来源失败隔离、状态栏失败不阻断刷新、来源启用设置透传。
import test from 'node:test'
import assert from 'node:assert/strict'
import type { OrcaWorkerApi } from 'orca/worker'
import { createDashboardWorker, type DashboardWorkerDeps } from '../src/worker.ts'
import { SOURCE_LABELS, type AgentSource, type SourceStatus, type UsageEvent, type UsageFilter } from '../src/protocol.ts'

const NOW = new Date('2026-12-10T15:00:00').getTime()
const ALL_SOURCES = Object.keys(SOURCE_LABELS) as AgentSource[]

function makeEvent(overrides: Partial<UsageEvent>): UsageEvent {
  return {
    id: 'event-1',
    source: 'codex',
    model: 'gpt-5',
    rawModel: 'openai/gpt-5:latest',
    timestampMs: NOW - 3_600_000,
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

/** 总量恰为 100 的事件：input 60 + output 40。 */
const event100 = makeEvent({ inputTokens: 60, outputTokens: 40 })

function missingStatuses(): SourceStatus[] {
  return ALL_SOURCES.map((source) => ({ source, state: 'missing', filesRead: 0, eventCount: 0, duplicateCount: 0, lastSuccessfulReadMs: null, errorMessage: null }))
}

type Scanner = NonNullable<DashboardWorkerDeps['scan']>

interface TestWorkerOptions {
  scan: Scanner
  useDefaultPolling?: boolean
  storage?: Record<string, unknown>
  settings?: Record<string, unknown>
  now?: () => number
  statusBarFails?: boolean
  pendingRefreshDelayMs?: number
  /** panels.post 同步抛错开关（Important 3 回归）。 */
  postThrows?: boolean
  /** storage.get/set 的调用记录（dispose 提交门禁回归）。 */
  storageCalls?: { method: string; key: string }[]
  /** storage.delete 失败开关（I-7 提交后清理 best-effort 回归）。 */
  deleteThrows?: boolean
  /** 每次 storage.set 落盘后的钩子（临时读回损坏回归）。 */
  onStorageSet?: (key: string, value: unknown) => void
  /** 模拟宿主单值上限（Task 6 真实缺陷回归）：超限 set reject。 */
  storageValueLimitBytes?: number
}

/** 假 Orca API + 注入 scanner 的测试 harness；只实现 Worker 实际用到的方法。 */
function createTestWorker(options: TestWorkerOptions) {
  const storage = new Map<string, unknown>(Object.entries(options.storage ?? {}))
  const settings = options.settings ?? {}
  const posts: { event: string; payload: unknown }[] = []
  const statusBarCalls: unknown[] = []
  const logs: string[] = []
  const storageCalls = options.storageCalls ?? []
  const fake = {
    storage: {
      get: async (key: string) => {
        storageCalls.push({ method: 'get', key })
        return storage.get(key) ?? null
      },
      set: async (key: string, value: unknown) => {
        storageCalls.push({ method: 'set', key })
        if (options.storageValueLimitBytes !== undefined && Buffer.byteLength(JSON.stringify(value), 'utf8') > options.storageValueLimitBytes) {
          throw new Error(`value exceeds ${options.storageValueLimitBytes} bytes`)
        }
        storage.set(key, value)
        options.onStorageSet?.(key, value)
      },
      delete: async (key: string) => {
        storageCalls.push({ method: 'delete', key })
        if (options.deleteThrows) throw new Error('delete unavailable')
        storage.delete(key)
      },
      keys: async () => [...storage.keys()]
    },
    settings: { get: async () => ({ ...settings }) },
    panels: {
      post: (event: string, payload: unknown) => {
        if (options.postThrows) throw new Error('post fail')
        posts.push({ event, payload })
      },
      handle: () => ({ dispose() {} })
    },
    host: {
      has: (method: string) => method === 'statusBar.update',
      call: async (method: string, params: unknown) => {
        if (method === 'statusBar.update') {
          statusBarCalls.push(params)
          if (options.statusBarFails) throw new Error('status bar unavailable')
          return { ok: true }
        }
        throw new Error(`unexpected host call: ${method}`)
      }
    },
    commands: { register: () => ({ dispose() {} }) },
    log: (message: string) => { logs.push(message) }
  }
  const core = createDashboardWorker(fake as unknown as OrcaWorkerApi, {
    scan: options.scan,
    homeDir: '/fake-home',
    now: options.now ?? (() => NOW),
    pollIntervalMs: options.useDefaultPolling ? undefined : 0,
    pendingRefreshDelayMs: options.pendingRefreshDelayMs ?? 60_000
  })
  return {
    refresh: (filter?: Partial<UsageFilter>, detailModel?: string) => core.requestRefresh(filter, detailModel),
    refreshResponse: core.refreshResponse,
    insights: core.insights,
    getDashboard: core.getDashboard,
    getRequestPage: core.getRequestPage,
    getSnapshot: () => core.getSnapshot(),
    posts,
    statusBarCalls,
    logs,
    storage,
    storageCalls,
    dispose: () => core.dispose()
  }
}

function scanReturning(events: UsageEvent[], statuses: SourceStatus[] = missingStatuses()): Scanner {
  return () => ({ events, statuses })
}

test('default polling waits 30 seconds, manual scans stay immediate and dispose cancels future ticks', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let calls = 0
  const worker = createTestWorker({
    useDefaultPolling: true,
    scan: () => {
      calls++
      return { events: [event100], statuses: missingStatuses() }
    }
  })
  t.after(worker.dispose)
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  await advance(29_999)
  assert.equal(calls, 0)
  await advance(1)
  assert.equal(calls, 1)
  await worker.insights({ action: 'refresh' })
  assert.equal(calls, 2)
  await advance(30_000)
  assert.equal(calls, 3)
  worker.dispose()
  await advance(60_000)
  assert.equal(calls, 3)
})

test('refresh calls the scanner once when two refresh requests overlap', async (t) => {
  let scanCalls = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const worker = createTestWorker({
    scan: async () => {
      scanCalls += 1
      await gate
      return { events: [event100], statuses: missingStatuses() }
    }
  })
  t.after(() => worker.dispose())
  const first = worker.refresh()
  const second = worker.refresh()
  release()
  await Promise.all([first, second])
  assert.equal(scanCalls, 1)
  assert.equal(worker.getSnapshot().summary.totalTokens, 100)
})

test('overlapping requests schedule at most one pending refresh', async (t) => {
  let scanCalls = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const worker = createTestWorker({
    pendingRefreshDelayMs: 10,
    scan: async () => {
      scanCalls += 1
      await gate
      return { events: [event100], statuses: missingStatuses() }
    }
  })
  t.after(() => worker.dispose())
  const all = Promise.all([worker.refresh(), worker.refresh(), worker.refresh()])
  release()
  await all
  assert.equal(scanCalls, 1)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(scanCalls, 2, 'three overlapping requests must coalesce into one pending refresh')
})

test('failed refresh keeps the previous successful snapshot', async (t) => {
  let calls = 0
  const worker = createTestWorker({
    scan: () => {
      calls += 1
      if (calls === 1) return { events: [event100], statuses: missingStatuses() }
      throw new Error('source failure')
    }
  })
  t.after(() => worker.dispose())
  await worker.refresh()
  await assert.rejects(worker.refresh(), /source failure/)
  assert.equal(worker.getSnapshot().summary.totalTokens, 100)
  const answer = await worker.getDashboard()
  assert.equal(answer.dashboard.summary.totalTokens, 100)
  assert.match(answer.refreshError ?? '', /source failure/)
  assert.ok(answer.lastSuccessfulRefreshMs !== null)
})

test('getDashboard applies range/source/modelQuery/selectedDate filters', async (t) => {
  const yesterday = NOW - 86_400_000
  const events = [
    event100,
    makeEvent({ id: 'claude-1', dedupeKey: 'claude-1', source: 'claude', model: 'claude-sonnet-4-5', rawModel: 'claude-sonnet-4-5', inputTokens: 30, outputTokens: 20 }),
    makeEvent({ id: 'old-1', dedupeKey: 'old-1', timestampMs: yesterday, inputTokens: 20, outputTokens: 10 })
  ]
  const worker = createTestWorker({ scan: scanReturning(events) })
  t.after(() => worker.dispose())
  await worker.refresh()

  const today = await worker.getDashboard({ range: 'today' })
  assert.equal(today.dashboard.summary.totalTokens, 150)

  const claudeOnly = await worker.getDashboard({ range: 'today', sources: ['claude'] })
  assert.equal(claudeOnly.dashboard.summary.totalTokens, 50)
  assert.deepEqual(claudeOnly.dashboard.models.map((row) => row.model), ['claude-sonnet-4-5'])

  const gptAll = await worker.getDashboard({ range: 'all', modelQuery: 'GPT' })
  assert.equal(gptAll.dashboard.summary.totalTokens, 130)

  const yesterdayKey = '2026-12-09'
  const dayOnly = await worker.getDashboard({ range: 'all', selectedDate: yesterdayKey })
  assert.equal(dayOnly.dashboard.summary.totalTokens, 30)
  assert.deepEqual(dayOnly.dashboard.days.map((row) => row.date), [yesterdayKey])

  const combined = await worker.getDashboard({ range: 'all', sources: ['codex'], modelQuery: 'gpt', selectedDate: yesterdayKey })
  assert.equal(combined.dashboard.summary.totalTokens, 30)
})

test('successful refresh posts dashboard.updated exactly once per replacement', async (t) => {
  // 无变化刷新会跳过持久化与广播（Task 6 稳态零写入），第二次替换必须带来真实数据变化。
  let calls = 0
  const worker = createTestWorker({
    scan: () => {
      calls += 1
      return { events: calls === 1 ? [event100] : [event100, makeEvent({ id: 'extra', dedupeKey: 'extra', inputTokens: 10, outputTokens: 5 })], statuses: missingStatuses() }
    }
  })
  t.after(() => worker.dispose())
  await worker.refresh()
  const updated = worker.posts.filter((post) => post.event === 'dashboard.updated')
  assert.equal(updated.length, 1)
  const payload = updated[0].payload as { generatedAt: number; totalTokens: number }
  assert.equal(payload.totalTokens, 100)
  assert.ok(Number.isFinite(payload.generatedAt))
  await worker.refresh()
  assert.equal(worker.posts.filter((post) => post.event === 'dashboard.updated').length, 2)
})

test('getDashboard works from a restored storage snapshot without scanning', async (t) => {
  const liveEvent = makeEvent({ timestampMs: Date.now() - 1_000, inputTokens: 60, outputTokens: 40 })
  const first = createTestWorker({ scan: scanReturning([liveEvent]), now: Date.now })
  t.after(() => first.dispose())
  await first.refresh()
  const persisted = Object.fromEntries(first.storage)
  assert.ok(persisted['dashboard.snapshot.v1'])

  let secondScanCalls = 0
  const second = createTestWorker({
    storage: persisted,
    now: Date.now,
    scan: () => {
      secondScanCalls += 1
      return { events: [], statuses: missingStatuses() }
    }
  })
  t.after(() => second.dispose())
  const answer = await second.getDashboard()
  assert.equal(secondScanCalls, 0)
  assert.equal(answer.dashboard.summary.totalTokens, 100)
  const stored = persisted['dashboard.snapshot.v1'] as { savedAtMs: number }
  assert.equal(answer.lastSuccessfulRefreshMs, stored.savedAtMs)
  assert.equal(answer.refreshError, null)
})

test('malformed storage falls back to an empty dashboard without throwing', async (t) => {
  const worker = createTestWorker({
    storage: { 'dashboard.snapshot.v1': { version: 1, savedAtMs: NOW, events: 'not-an-array', sourceStatuses: [], summary: {} } },
    scan: scanReturning([event100])
  })
  t.after(() => worker.dispose())
  const answer = await worker.getDashboard()
  assert.equal(answer.dashboard.summary.totalTokens, 0)
  assert.equal(answer.refreshError, null)
  assert.equal(answer.lastSuccessfulRefreshMs, null)
  assert.deepEqual(answer.dashboard.sourceStatuses.map((status) => status.source), ALL_SOURCES)
})

test('non-object stored snapshot and empty storage both yield an empty dashboard', async (t) => {
  const garbage = createTestWorker({ storage: { 'dashboard.snapshot.v1': 'garbage' }, scan: scanReturning([]) })
  t.after(() => garbage.dispose())
  assert.equal((await garbage.getDashboard()).dashboard.summary.totalTokens, 0)

  const empty = createTestWorker({ scan: scanReturning([]) })
  t.after(() => empty.dispose())
  const answer = await empty.getDashboard()
  assert.equal(answer.dashboard.summary.totalTokens, 0)
  assert.deepEqual(answer.dashboard.sourceStatuses.map((status) => status.state), ALL_SOURCES.map(() => 'missing'))
})

test('a single failed source keeps other sources and its read-failed status', async (t) => {
  const statuses = missingStatuses().map((status) =>
    status.source === 'codex'
      ? { ...status, state: 'read-failed' as const, errorMessage: 'codex: scan failed (Error)' }
      : status.source === 'claude'
        ? { ...status, state: 'loaded' as const, filesRead: 1, eventCount: 1, lastSuccessfulReadMs: NOW }
        : status
  )
  const claudeEvent = makeEvent({ id: 'c1', dedupeKey: 'c1', source: 'claude', model: 'claude-sonnet-4-5', inputTokens: 30, outputTokens: 20 })
  const worker = createTestWorker({ scan: scanReturning([claudeEvent], statuses) })
  t.after(() => worker.dispose())
  await worker.refresh()
  const answer = await worker.getDashboard()
  assert.equal(answer.refreshError, null)
  assert.equal(answer.dashboard.summary.totalTokens, 50)
  const codex = answer.dashboard.sourceStatuses.find((status) => status.source === 'codex')
  assert.equal(codex?.state, 'read-failed')
  assert.match(codex?.errorMessage ?? '', /scan failed/)
})

test('status bar update failure does not fail the refresh', async (t) => {
  const worker = createTestWorker({ scan: scanReturning([event100]), statusBarFails: true })
  t.after(() => worker.dispose())
  await worker.refresh()
  assert.equal(worker.getSnapshot().summary.totalTokens, 100)
  assert.equal(worker.posts.filter((post) => post.event === 'dashboard.updated').length, 1)
  assert.ok(worker.statusBarCalls.length >= 1)
  const answer = await worker.getDashboard()
  assert.equal(answer.refreshError, null)
})

test('source enable settings are passed to the scanner', async (t) => {
  let seen: Record<string, boolean> | undefined
  const worker = createTestWorker({
    settings: { 'sources.codex.enabled': false, 'sources.pi.enabled': false },
    scan: (_homeDir, config) => {
      seen = config.enabledSources as Record<string, boolean>
      return { events: [], statuses: missingStatuses() }
    }
  })
  t.after(() => worker.dispose())
  await worker.refresh()
  assert.equal(seen?.codex, false)
  assert.equal(seen?.pi, false)
  assert.equal((await worker.insights({})).enabledSources.codex, false)
  assert.equal(seen?.claude, true)
  assert.ok(worker.storage.get('dashboard.settings.v1'), 'effective settings must be persisted')
})

test('empty scan results still replace the snapshot with a valid zero summary', async (t) => {
  const worker = createTestWorker({ scan: scanReturning([]) })
  t.after(() => worker.dispose())
  await worker.refresh()
  assert.equal(worker.getSnapshot().summary.totalTokens, 0)
  assert.equal(worker.posts.filter((post) => post.event === 'dashboard.updated').length, 1)
  const stored = worker.storage.get('dashboard.snapshot.v1') as { summary: { totalTokens: number } }
  assert.equal(stored.summary.totalTokens, 0)
  assert.equal(worker.storage.get('dashboard.snapshot.v1.tmp'), undefined, 'temporary key must be cleaned up')
})

// ---------- 修复轮 1 回归：Important 1 pending timer 竞态 ----------

test('fix1: a refresh arriving while a pending timer is armed joins it instead of starting an extra scan', async (t) => {
  let scanCalls = 0
  let releaseFirst!: () => void
  let releaseSecond!: () => void
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
  const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve })
  const worker = createTestWorker({
    pendingRefreshDelayMs: 40,
    scan: async () => {
      scanCalls += 1
      if (scanCalls === 1) {
        await firstGate
        return { events: [event100], statuses: missingStatuses() }
      }
      await secondGate
      return { events: [event100, makeEvent({ id: 'extra', dedupeKey: 'extra', inputTokens: 10, outputTokens: 5 })], statuses: missingStatuses() }
    }
  })
  t.after(() => worker.dispose())
  // 首轮扫描进行中插入重叠请求 -> 首轮完成后安排一次 pending timer。
  const first = worker.refresh()
  const overlapping = worker.refresh()
  releaseFirst()
  await Promise.all([first, overlapping])
  assert.equal(scanCalls, 1)
  // pending timer 已安排但尚未触发：此时新请求必须加入该 pending 刷新，而不是立即再扫一次。
  const late = worker.refresh()
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(scanCalls, 2, 'the armed pending timer must absorb the late request; no immediate extra scan')
  releaseSecond()
  const answer = await late
  assert.equal(answer.dashboard.summary.totalTokens, 115, 'the late request must observe the pending scan result')
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(scanCalls, 2, 'the timer must not queue yet another scan after the joined one')
})

// ---------- 修复轮 1 回归：Important 2 schema 校验 ----------

test('fix2: scanner events with bogus enum fields are rejected before the official snapshot', async (t) => {
  const bogusCases: Array<Partial<UsageEvent>> = [
    { status: 'BOGUS' as UsageEvent['status'] },
    { dataKind: 'BOGUS' as UsageEvent['dataKind'] },
    { confidence: 'BOGUS' as UsageEvent['confidence'] },
    { costKind: 'BOGUS' as UsageEvent['costKind'] },
    { model: 123 as unknown as string },
    { sessionId: false as unknown as string }
  ]
  for (const overrides of bogusCases) {
    const worker = createTestWorker({ scan: scanReturning([makeEvent(overrides)]) })
    await assert.rejects(worker.refresh(), /snapshot validation failed/)
    assert.equal(worker.storage.get('dashboard.snapshot.v1'), undefined, `official snapshot must stay absent for ${JSON.stringify(overrides)}`)
    assert.equal(worker.storage.get('dashboard.snapshot.v1.tmp'), undefined, 'temporary key must be cleaned up')
    assert.equal(worker.getSnapshot().summary.totalTokens, 0)
    worker.dispose()
  }
})

test('fix2: a stored snapshot with bogus event enums is not restored', async (t) => {
  const good = createTestWorker({ scan: scanReturning([makeEvent({ timestampMs: Date.now() - 1_000, inputTokens: 60, outputTokens: 40 })]), now: Date.now })
  t.after(() => good.dispose())
  await good.refresh()
  const persisted = JSON.parse(JSON.stringify(Object.fromEntries(good.storage))) as Record<string, unknown>
  const doc = persisted['dashboard.snapshot.v1'] as { recentRequests: Record<string, unknown>[] }
  doc.recentRequests[0].dataKind = 'BOGUS'

  const restored = createTestWorker({ storage: persisted, scan: scanReturning([]) })
  t.after(() => restored.dispose())
  const answer = await restored.getDashboard()
  assert.equal(answer.dashboard.summary.totalTokens, 0)
  assert.equal(answer.lastSuccessfulRefreshMs, null)
})

test('fix2: a stored snapshot with bogus source status fields is not restored', async (t) => {
  const good = createTestWorker({ scan: scanReturning([makeEvent({ timestampMs: Date.now() - 1_000, inputTokens: 60, outputTokens: 40 })]), now: Date.now })
  t.after(() => good.dispose())
  await good.refresh()
  const base = JSON.parse(JSON.stringify(Object.fromEntries(good.storage))) as Record<string, unknown>

  const bogusState = JSON.parse(JSON.stringify(base)) as Record<string, unknown>
  ;(bogusState['dashboard.snapshot.v1'] as { sourceStatuses: Record<string, unknown>[] }).sourceStatuses[0].state = 'BOGUS'
  const workerA = createTestWorker({ storage: bogusState, now: Date.now, scan: scanReturning([]) })
  t.after(() => workerA.dispose())
  const answerA = await workerA.getDashboard()
  assert.equal(answerA.dashboard.summary.totalTokens, 0)
  assert.equal(answerA.lastSuccessfulRefreshMs, null)

  const bogusFilesRead = JSON.parse(JSON.stringify(base)) as Record<string, unknown>
  ;(bogusFilesRead['dashboard.snapshot.v1'] as { sourceStatuses: Record<string, unknown>[] }).sourceStatuses[0].filesRead = -1
  const workerB = createTestWorker({ storage: bogusFilesRead, now: Date.now, scan: scanReturning([]) })
  t.after(() => workerB.dispose())
  const answerB = await workerB.getDashboard()
  assert.equal(answerB.dashboard.summary.totalTokens, 0)
  assert.equal(answerB.lastSuccessfulRefreshMs, null)
})

test('fix2: temporary read-back summary inconsistent with stored events blocks the official replacement', async (t) => {
  // 篡改 requestCount 而非 totalTokens：恒等式仍成立，只有由读回 events 重新聚合才能发现不一致。
  const worker = createTestWorker({
    scan: scanReturning([event100]),
    onStorageSet: (key, value) => {
      if (key === 'dashboard.snapshot.v1.tmp' && value && typeof value === 'object') {
        const doc = JSON.parse(JSON.stringify(value)) as { summary: { requestCount: number } }
        doc.summary.requestCount = 999
        worker.storage.set(key, doc)
      }
    }
  })
  t.after(() => worker.dispose())
  await assert.rejects(worker.refresh(), /temporary snapshot validation failed/)
  assert.equal(worker.storage.get('dashboard.snapshot.v1'), undefined)
  assert.equal(worker.getSnapshot().summary.totalTokens, 0)
})

// ---------- 修复轮 1 回归：Important 3 post 与提交隔离 ----------

test('fix3: a synchronous panels.post throw does not fail an already committed refresh', async (t) => {
  const worker = createTestWorker({ scan: scanReturning([event100]), postThrows: true })
  t.after(() => worker.dispose())
  await worker.refresh()
  assert.equal(worker.getSnapshot().summary.totalTokens, 100)
  const stored = worker.storage.get('dashboard.snapshot.v1') as { summary: { totalTokens: number } } | undefined
  assert.ok(stored, 'the official snapshot must be committed despite the post failure')
  assert.equal(stored.summary.totalTokens, 100)
  const answer = await worker.getDashboard()
  assert.equal(answer.refreshError, null)
  assert.ok(answer.lastSuccessfulRefreshMs !== null)
  assert.ok(worker.logs.some((line) => /post/i.test(line)), 'the post failure must be logged')
})

// ---------- 修复轮 1 回归：Important 4 dispose 生命周期 ----------

test('fix4: dispose during an in-flight scan blocks commit, storage writes, post and status bar', async (t) => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const storageCalls: { method: string; key: string }[] = []
  const worker = createTestWorker({
    storageCalls,
    scan: async () => {
      await gate
      return { events: [event100], statuses: missingStatuses() }
    }
  })
  const pending = worker.refresh()
  worker.dispose()
  const writesBefore = storageCalls.filter((call) => call.method !== 'get').length
  release()
  await assert.rejects(pending, /disposed/)
  assert.equal(storageCalls.filter((call) => call.method !== 'get').length, writesBefore, 'no storage write may happen after dispose')
  assert.equal(worker.storage.get('dashboard.snapshot.v1'), undefined)
  assert.equal(worker.storage.get('dashboard.snapshot.v1.tmp'), undefined)
  assert.equal(worker.getSnapshot().summary.totalTokens, 0)
  assert.equal(worker.posts.length, 0)
  assert.equal(worker.statusBarCalls.length, 0)
})

test('fix4: refreshResponse after dispose returns a stable error instead of scanning', async (t) => {
  let scanCalls = 0
  const worker = createTestWorker({
    scan: () => {
      scanCalls += 1
      return { events: [event100], statuses: missingStatuses() }
    }
  })
  worker.dispose()
  const answer = await worker.refreshResponse()
  assert.equal(scanCalls, 0)
  assert.match(answer.refreshError ?? '', /disposed/)
  assert.equal(answer.dashboard.summary.totalTokens, 0)
})

test('fix4: activate saves handler/command disposables and deactivate releases all of them', async (t) => {
  const { default: activate, deactivate } = await import('../src/worker.ts')
  const handlers = new Map<string, unknown>()
  const commands = new Map<string, unknown>()
  let disposedCount = 0
  const fake = {
    storage: { get: async () => null, set: async () => {}, delete: async () => {} },
    settings: { get: async () => ({}) },
    panels: {
      post: () => {},
      handle: (name: string, handler: unknown) => {
        handlers.set(name, handler)
        return { dispose() { disposedCount += 1; if (handlers.get(name) === handler) handlers.delete(name) } }
      }
    },
    host: { has: () => false, call: async () => ({ ok: true }) },
    commands: {
      register: (id: string, handler: unknown) => {
        commands.set(id, handler)
        return { dispose() { disposedCount += 1; if (commands.get(id) === handler) commands.delete(id) } }
      }
    },
    log: () => {}
  }
  // activate 只注册并启动 3s 轮询，不立即扫描；同步 deactivate 保证不触碰真实来源。
  activate(fake as unknown as OrcaWorkerApi)
  t.after(() => deactivate())
  assert.deepEqual([...handlers.keys()].sort(), ['getDashboard', 'getInsightsPreview', 'getRequestPage', 'refresh', 'runPluginUpdate'])
  assert.deepEqual([...commands.keys()].sort(), ['multi-model-usage.open', 'multi-model-usage.refresh'])
  deactivate()
  assert.equal(disposedCount, 7, 'five request handlers and both commands must be disposed')
  assert.equal(handlers.size, 0)
  assert.equal(commands.size, 0)
})

test('fix4: re-activate releases the previous registrations before creating new ones', async (t) => {
  const { default: activate, deactivate } = await import('../src/worker.ts')
  const live: { name: string; dispose: () => void }[] = []
  let disposedCount = 0
  const fake = {
    storage: { get: async () => null, set: async () => {}, delete: async () => {} },
    settings: { get: async () => ({}) },
    panels: {
      post: () => {},
      handle: (name: string) => {
        const entry = { name, dispose() { disposedCount += 1; const i = live.indexOf(entry); if (i >= 0) live.splice(i, 1) } }
        live.push(entry)
        return entry
      }
    },
    host: { has: () => false, call: async () => ({ ok: true }) },
    commands: {
      register: (name: string) => {
        const entry = { name, dispose() { disposedCount += 1; const i = live.indexOf(entry); if (i >= 0) live.splice(i, 1) } }
        live.push(entry)
        return entry
      }
    },
    log: () => {}
  }
  activate(fake as unknown as OrcaWorkerApi)
  t.after(() => deactivate())
  assert.equal(live.length, 7)
  activate(fake as unknown as OrcaWorkerApi)
  assert.equal(disposedCount, 7, 'the first activation must be fully released')
  assert.equal(live.length, 7, 'only the new registrations stay live')
  deactivate()
  assert.equal(live.length, 0)
})
// ---------- Task 6 真实数据回归：宿主 storage 单值 256KiB 上限 ----------

/** 生成超过单值上限的事件集（约 470B/事件 × 600 ≈ 282KB）；时间戳相对真实当前时间，保证 today 视图可见。 */
function makeLargeEvents(count: number): UsageEvent[] {
  return Array.from({ length: count }, (_, i) =>
    makeEvent({
      id: `big-${i}`,
      dedupeKey: `big-${i}`,
      timestampMs: Date.now() - 60_000 - i,
      sessionId: `session-big-${i}`,
      sessionTitle: `合成会话标题 ${i}`,
      projectPath: `/tmp/project-${i % 7}`,
      projectName: `project-${i % 7}`,
      inputTokens: 100 + i,
      cachedInputTokens: 40,
      outputTokens: 30,
      reasoningTokens: 10
    })
  )
}

const HOST_LIMIT = 262_144

test('task6: a snapshot larger than the host value limit is chunked and refresh succeeds', async (t) => {
  const events = makeLargeEvents(600)
  assert.ok(Buffer.byteLength(JSON.stringify(events), 'utf8') > HOST_LIMIT, 'fixture must exceed the host limit')
  const worker = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  t.after(() => worker.dispose())
  await worker.refresh()
  const answer = await worker.getDashboard({ range: 'all' })
  assert.equal(answer.refreshError, null)
  assert.equal(answer.dashboard.summary.requestCount, 600)
  assert.equal(answer.dashboard.requests.length, 600)
  const manifest = worker.storage.get('dashboard.snapshot.v1') as { chunked: boolean; chunkCount: number; events?: unknown }
  assert.equal(manifest.chunked, true)
  assert.ok(manifest.chunkCount >= 2)
  assert.equal(manifest.events, undefined, 'chunked manifest must not inline events')
  for (const [key, value] of worker.storage) {
    assert.ok(Buffer.byteLength(JSON.stringify(value), 'utf8') <= HOST_LIMIT, `stored value too large: ${key}`)
  }
  assert.equal(worker.storage.get('dashboard.snapshot.v1.tmp'), undefined, 'temporary key must be cleaned up')
})

test('task6: a chunked snapshot restores across worker restart without scanning', async (t) => {
  const events = makeLargeEvents(600)
  const first = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  t.after(() => first.dispose())
  await first.refresh()
  const persisted = JSON.parse(JSON.stringify(Object.fromEntries(first.storage))) as Record<string, unknown>

  let secondScanCalls = 0
  const second = createTestWorker({
    storage: persisted,
    storageValueLimitBytes: HOST_LIMIT,
    now: Date.now,
    scan: () => {
      secondScanCalls += 1
      return { events: [], statuses: missingStatuses() }
    }
  })
  t.after(() => second.dispose())
  const answer = await second.getDashboard({ range: 'all' })
  assert.equal(secondScanCalls, 0)
  assert.equal(answer.dashboard.summary.requestCount, 600)
  assert.equal(answer.refreshError, null)
  assert.ok(answer.lastSuccessfulRefreshMs !== null)
})

test('each staged chunk is verified once after staging and valid JSON with altered metadata cannot commit', async t => {
  let corrupt = false
  const worker = createTestWorker({
    now: Date.now,
    scan: () => ({ events: makeLargeEvents(corrupt ? 601 : 600), statuses: missingStatuses() }),
    onStorageSet(key, value) {
      if (!corrupt || key !== 'dashboard.snapshot.v1.tmp') return
      const doc = value as { generation: number }
      const chunk = 'dashboard.snapshot.v1.chunk.' + doc.generation + '.0'
      const rows = JSON.parse(worker.storage.get(chunk) as string)
      rows[0].sessionTitle = 'modified'
      worker.storage.set(chunk, JSON.stringify(rows))
    }
  })
  t.after(worker.dispose)
  await worker.refresh()
  const manifest = worker.storage.get('dashboard.snapshot.v1') as { chunkCount: number }
  assert.ok(manifest.chunkCount > 1)
  const reads = worker.storageCalls.filter(c => c.method === 'get' && c.key.startsWith('dashboard.snapshot.v1.chunk.'))
  assert.equal(reads.length, manifest.chunkCount)
  corrupt = true
  await assert.rejects(worker.refresh(), /temporary snapshot validation failed/)
  assert.equal(worker.storage.get('dashboard.snapshot.v1'), manifest)
  assert.equal(worker.getSnapshot().summary.requestCount, 600)
})

test('task6: a failed chunked refresh keeps the previous snapshot and cleans only the new chunks', async (t) => {
  const goodEvents = makeLargeEvents(600)
  let calls = 0
  const worker = createTestWorker({
    storageValueLimitBytes: HOST_LIMIT,
    now: Date.now,
    scan: () => {
      calls += 1
      if (calls === 1) return { events: goodEvents, statuses: missingStatuses() }
      return { events: makeLargeEvents(650), statuses: missingStatuses() }
    },
    onStorageSet: (key, value) => {
      // 第二次刷新：临时 manifest 落盘后篡改 summary，使读回重聚合核对失败。
      if (calls === 2 && key === 'dashboard.snapshot.v1.tmp' && value && typeof value === 'object') {
        const doc = JSON.parse(JSON.stringify(value)) as { summary: { requestCount: number } }
        doc.summary.requestCount = 999999
        worker.storage.set(key, doc)
      }
    }
  })
  t.after(() => worker.dispose())
  await worker.refresh()
  const firstManifest = worker.storage.get('dashboard.snapshot.v1') as { generation: number }
  await assert.rejects(worker.refresh(), /temporary snapshot validation failed/)
  const answer = await worker.getDashboard({ range: 'all' })
  assert.equal(answer.dashboard.summary.requestCount, 600, 'previous snapshot must survive')
  assert.match(answer.refreshError ?? '', /temporary snapshot validation failed/)
  const manifest = worker.storage.get('dashboard.snapshot.v1') as { generation: number }
  assert.equal(manifest.generation, firstManifest.generation, 'official manifest must stay at the old generation')
  const chunkKeys = [...worker.storage.keys()].filter((key) => key.startsWith('dashboard.snapshot.v1.chunk.'))
  assert.ok(chunkKeys.length > 0)
  for (const key of chunkKeys) {
    assert.ok(key.startsWith(`dashboard.snapshot.v1.chunk.${firstManifest.generation}.`), `orphan chunk must be cleaned: ${key}`)
  }
  assert.equal(worker.storage.get('dashboard.snapshot.v1.tmp'), undefined)
})

test('task6: a successful chunked refresh reclaims the previous generation chunks', async (t) => {
  let calls = 0
  const worker = createTestWorker({
    storageValueLimitBytes: HOST_LIMIT,
    scan: () => {
      calls += 1
      // 无变化刷新跳过持久化；第二次刷新增加一条事件触发真实替换。
      return { events: makeLargeEvents(calls === 1 ? 600 : 601), statuses: missingStatuses() }
    }
  })
  t.after(() => worker.dispose())
  await worker.refresh()
  const firstManifest = worker.storage.get('dashboard.snapshot.v1') as { generation: number }
  await worker.refresh()
  const secondManifest = worker.storage.get('dashboard.snapshot.v1') as { generation: number }
  assert.notEqual(secondManifest.generation, firstManifest.generation)
  const chunkKeys = [...worker.storage.keys()].filter((key) => key.startsWith('dashboard.snapshot.v1.chunk.'))
  assert.ok(chunkKeys.length > 0)
  for (const key of chunkKeys) {
    assert.ok(key.startsWith(`dashboard.snapshot.v1.chunk.${secondManifest.generation}.`), `old generation chunk must be reclaimed: ${key}`)
  }
})

test('task6: a chunked manifest with a missing or corrupt chunk is not restored', async (t) => {
  const good = createTestWorker({ scan: scanReturning(makeLargeEvents(600)), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  t.after(() => good.dispose())
  await good.refresh()
  const base = JSON.parse(JSON.stringify(Object.fromEntries(good.storage))) as Record<string, unknown>
  const manifest = base['dashboard.snapshot.v1'] as { generation: number }

  const missing = { ...base }
  delete missing[`dashboard.snapshot.v1.chunk.${manifest.generation}.0`]
  const workerA = createTestWorker({ storage: missing, now: Date.now, scan: scanReturning([]) })
  t.after(() => workerA.dispose())
  const answerA = await workerA.getDashboard()
  assert.equal(answerA.dashboard.summary.totalTokens, 0)
  assert.equal(answerA.lastSuccessfulRefreshMs, null)

  const corrupt = { ...base, [`dashboard.snapshot.v1.chunk.${manifest.generation}.0`]: '{not json' }
  const workerB = createTestWorker({ storage: corrupt, now: Date.now, scan: scanReturning([]) })
  t.after(() => workerB.dispose())
  const answerB = await workerB.getDashboard()
  assert.equal(answerB.dashboard.summary.totalTokens, 0)
  assert.equal(answerB.lastSuccessfulRefreshMs, null)
})

test('task6: restore sweeps orphan chunks from an older generation', async (t) => {
  const good = createTestWorker({ scan: scanReturning(makeLargeEvents(600)), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  t.after(() => good.dispose())
  await good.refresh()
  const base = JSON.parse(JSON.stringify(Object.fromEntries(good.storage))) as Record<string, unknown>
  base['dashboard.snapshot.v1.chunk.1.0'] = '[]'
  const worker = createTestWorker({ storage: base, now: Date.now, scan: scanReturning([]) })
  t.after(() => worker.dispose())
  const answer = await worker.getDashboard({ range: 'all' })
  assert.equal(answer.dashboard.summary.requestCount, 600)
  assert.equal(worker.storage.get('dashboard.snapshot.v1.chunk.1.0'), undefined, 'orphan chunk must be swept on restore')
})

test('task6: two chunked refreshes within the same millisecond never reuse chunk keys', async (t) => {
  let calls = 0
  const worker = createTestWorker({
    storageValueLimitBytes: HOST_LIMIT,
    now: () => Date.now(),
    scan: () => {
      calls += 1
      return { events: makeLargeEvents(calls === 1 ? 600 : 601), statuses: missingStatuses() }
    }
  })
  t.after(() => worker.dispose())
  await worker.refresh()
  const firstManifest = worker.storage.get('dashboard.snapshot.v1') as { generation: number }
  await worker.refresh()
  const secondManifest = worker.storage.get('dashboard.snapshot.v1') as { generation: number }
  assert.ok(secondManifest.generation > firstManifest.generation, 'generation must strictly increase even at identical timestamps')
  const answer = await worker.getDashboard({ range: 'all' })
  assert.equal(answer.dashboard.summary.requestCount, 601)
})

// ---------- Task 6 真实数据回归：有界快照 + 内存全量 + 响应预算 ----------

test('task6: a huge event set persists a bounded snapshot within host storage limits', async (t) => {
  // 6000 条明细（约 2.8MB）远超宿主 5MiB 总量上限下的全量持久化可能；快照必须只存近期明细。
  const events = makeLargeEvents(6000)
  const worker = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  t.after(() => worker.dispose())
  await worker.refresh()
  const answer = await worker.getDashboard({ range: 'all' })
  assert.equal(answer.refreshError, null)
  assert.equal(answer.degraded, false)
  // 内存全量：汇总与模型行是全量口径
  assert.equal(answer.dashboard.summary.requestCount, 6000)
  // 响应明细被显式截断
  assert.equal(answer.dashboard.requestsTruncated, true)
  assert.equal(answer.dashboard.requestsTotal, 6000)
  assert.ok(answer.dashboard.requests.length < 6000)
  assert.ok(answer.dashboard.requests.length <= 1000)
  // 存储总量与单值都在宿主限制内
  let totalBytes = 0
  for (const [key, value] of worker.storage) {
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
    assert.ok(bytes <= HOST_LIMIT, `stored value too large: ${key}`)
    totalBytes += bytes
  }
  assert.ok(totalBytes <= 5_242_880, `plugin storage total too large: ${totalBytes}`)
  const manifest = worker.storage.get('dashboard.snapshot.v1') as { recentRequests?: unknown; totalEventCount: number; recentRequestsTruncated: boolean }
  assert.equal(manifest.totalEventCount, 6000)
  assert.equal(manifest.recentRequestsTruncated, true)
})

test('task6: response JSON stays within the 1MiB panel request budget', async (t) => {
  const events = makeLargeEvents(6000)
  const worker = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  t.after(() => worker.dispose())
  await worker.refresh()
  const answer = await worker.getDashboard({ range: 'all' }, 'gpt-5')
  const bytes = Buffer.byteLength(JSON.stringify(answer), 'utf8')
  assert.ok(bytes <= 1_048_576, `response too large: ${bytes}`)
  assert.ok(answer.modelDetail, 'modelDetail must be present when requested')
  assert.equal(answer.modelDetail!.model, 'gpt-5')
  // 详情分布来自全量事件，不受明细截断影响
  assert.equal(answer.modelDetail!.requestsTotal, 6000)
  assert.equal(answer.modelDetail!.sources.reduce((sum, row) => sum + row.requestCount, 0), 6000)
})

test('task6: restart restores a degraded bounded view, then the first refresh rebuilds full data', async (t) => {
  const events = makeLargeEvents(6000)
  const first = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  t.after(() => first.dispose())
  await first.refresh()
  const persisted = JSON.parse(JSON.stringify(Object.fromEntries(first.storage))) as Record<string, unknown>

  let secondScanCalls = 0
  const second = createTestWorker({
    storage: persisted,
    storageValueLimitBytes: HOST_LIMIT,
    now: Date.now,
    scan: () => {
      secondScanCalls += 1
      return { events, statuses: missingStatuses() }
    }
  })
  t.after(() => second.dispose())
  // 恢复期：默认「全部」用快照内全量聚合行，明细只有近期事件，显式 degraded。
  const restored = await second.getDashboard({ range: 'all' })
  assert.equal(secondScanCalls, 0)
  assert.equal(restored.degraded, true)
  assert.equal(restored.dashboard.summary.requestCount, 6000)
  assert.equal(restored.dashboard.requestsTruncated, true)
  assert.ok(restored.dashboard.requests.length < 6000)
  // 恢复期 today 视图由近期明细重算：只覆盖快照保留的近期事件（显式 degraded + 截断）。
  const today = await second.getDashboard({ range: 'today' })
  assert.equal(today.degraded, true)
  assert.equal((await second.getDashboard({ range: 'today' }, 'missing', true)).dashboard.hourlyTokens, undefined)
  assert.ok(today.dashboard.summary.requestCount > 0)
  assert.ok(today.dashboard.summary.requestCount < 6000, 'restored today view must be honest about the bounded subset')
  // 首次刷新后重建全量：degraded 消失，today 明细恢复全量口径。
  await second.refresh()
  const rebuilt = await second.getDashboard({ range: 'all' })
  assert.equal(rebuilt.degraded, false)
  assert.equal(rebuilt.dashboard.summary.requestCount, 6000)
  const rebuiltToday = await second.getDashboard({ range: 'today' })
  assert.equal(rebuiltToday.dashboard.summary.requestCount, 6000)
})

test('task6: an unchanged refresh skips storage writes and the dashboard.updated post', async (t) => {
  const worker = createTestWorker({ scan: scanReturning([event100]), storageValueLimitBytes: HOST_LIMIT })
  t.after(() => worker.dispose())
  await worker.refresh()
  const writesAfterFirst = worker.storageCalls.filter((call) => call.method !== 'get').length
  const postsAfterFirst = worker.posts.length
  await worker.refresh()
  assert.equal(worker.storageCalls.filter((call) => call.method !== 'get').length, writesAfterFirst, 'unchanged refresh must not rewrite storage')
  assert.equal(worker.posts.length, postsAfterFirst, 'unchanged refresh must not post dashboard.updated')
  const answer = await worker.getDashboard()
  assert.equal(answer.refreshError, null)
  assert.equal(answer.dashboard.summary.totalTokens, 100)
})

test('task6: modelDetail reflects the current filter and returns null for an absent model', async (t) => {
  const yesterday = NOW - 86_400_000
  const events = [
    event100,
    makeEvent({ id: 'claude-1', dedupeKey: 'claude-1', source: 'claude', model: 'claude-sonnet-4-5', inputTokens: 30, outputTokens: 20 }),
    makeEvent({ id: 'old-1', dedupeKey: 'old-1', timestampMs: yesterday, inputTokens: 20, outputTokens: 10 })
  ]
  const worker = createTestWorker({ scan: scanReturning(events) })
  t.after(() => worker.dispose())
  await worker.refresh()
  const today = await worker.getDashboard({ range: 'today' }, 'gpt-5')
  assert.equal(today.modelDetail!.requestsTotal, 1)
  const all = await worker.getDashboard({ range: 'all' }, 'gpt-5')
  assert.equal(all.modelDetail!.requestsTotal, 2)
  assert.equal(all.modelDetail!.sources[0].requestCount, 2)
  const absent = await worker.getDashboard({ range: 'today' }, 'no-such-model')
  assert.equal(absent.modelDetail, null)
  const noDetail = await worker.getDashboard({ range: 'today' })
  assert.equal('modelDetail' in noDetail, false, 'responses without detailModel must not carry modelDetail')
})

// ---------- Task 6 复查修复回归：I-1 totalTokens 计入 cacheWrite ----------

test('fix I-1: refresh with cacheWriteTokens includes them in summary, rows and persisted snapshot exactly once', async (t) => {
  const event = makeEvent({
    timestampMs: Date.now() - 60_000,
    inputTokens: 100,
    cachedInputTokens: 80,
    cacheWriteTokens: 25,
    outputTokens: 40,
    reasoningTokens: 10
  })
  const worker = createTestWorker({ scan: scanReturning([event]), now: Date.now })
  t.after(() => worker.dispose())
  await worker.refresh()
  const answer = await worker.getDashboard({ range: 'all' }, 'gpt-5')
  const expected = 100 + 25 + 40 + 10
  assert.equal(answer.dashboard.summary.totalTokens, expected)
  assert.equal(answer.dashboard.models[0].totalTokens, expected)
  assert.equal(answer.dashboard.days[0].totalTokens, expected)
  assert.deepEqual(answer.dashboard.days[0].models, [{ model: 'gpt-5', totalTokens: expected }])
  assert.equal(answer.modelDetail!.sources[0].totalTokens, expected)
  assert.equal(answer.refreshError, null)
  const stored = worker.storage.get('dashboard.snapshot.v1') as { summary: { totalTokens: number; cacheWriteTokens: number } }
  assert.equal(stored.summary.totalTokens, expected)
  assert.equal(stored.summary.cacheWriteTokens, 25)
})

test('fix I-1: a stored snapshot whose total omits cacheWrite is rejected by the summary invariant', async (t) => {
  const event = makeEvent({ timestampMs: Date.now() - 60_000, inputTokens: 100, cachedInputTokens: 80, cacheWriteTokens: 25, outputTokens: 40, reasoningTokens: 10 })
  const good = createTestWorker({ scan: scanReturning([event]), now: Date.now })
  t.after(() => good.dispose())
  await good.refresh()
  const persisted = JSON.parse(JSON.stringify(Object.fromEntries(good.storage))) as Record<string, unknown>
  const doc = persisted['dashboard.snapshot.v1'] as { summary: { totalTokens: number } }
  // 旧口径总量（不含 cacheWrite）必须被恒等式校验拒绝，恢复为空看板。
  doc.summary.totalTokens -= 25
  const restored = createTestWorker({ storage: persisted, now: Date.now, scan: scanReturning([]) })
  t.after(() => restored.dispose())
  const answer = await restored.getDashboard()
  assert.equal(answer.dashboard.summary.totalTokens, 0)
  assert.equal(answer.lastSuccessfulRefreshMs, null)
})

// ---------- Task 6 复查修复回归：I-2 指纹覆盖全部影响视图的字段 ----------

test('fix I-2: metadata-only changes persist, broadcast and survive restart', async (t) => {
  const base = makeEvent({ timestampMs: NOW - 60_000, inputTokens: 60, outputTokens: 40, projectPath: '/tmp/old', projectName: 'old' })
  const metadataCases: Array<Partial<UsageEvent>> = [
    { projectPath: '/tmp/new', projectName: 'new' },
    { projectName: 'renamed-only' },
    { model: 'gpt-5-mini', rawModel: 'openai/gpt-5-mini:latest' },
    { rawModel: 'openai/gpt-5:beta' },
    { sessionTitle: '新会话标题' },
    { sessionId: 'session-2' },
    { gitBranch: 'feature/x' },
    { requestCount: 3 },
    { status: 'error' },
    { confidence: 'medium' },
    { dataKind: 'aggregate' },
    { costUsd: 0.5, costKind: 'reported' },
    { costKind: 'estimated' }
  ]
  for (const overrides of metadataCases) {
    let calls = 0
    const changed = { ...base, ...overrides }
    const worker = createTestWorker({
      scan: () => {
        calls += 1
        return { events: [calls === 1 ? base : changed], statuses: missingStatuses() }
      }
    })
    await worker.refresh()
    const writesAfterFirst = worker.storageCalls.filter((call) => call.method !== 'get').length
    const postsAfterFirst = worker.posts.filter((post) => post.event === 'dashboard.updated').length
    await worker.refresh()
    const label = JSON.stringify(overrides)
    assert.ok(worker.storageCalls.filter((call) => call.method !== 'get').length > writesAfterFirst, `metadata change must rewrite storage: ${label}`)
    assert.equal(worker.posts.filter((post) => post.event === 'dashboard.updated').length, postsAfterFirst + 1, `metadata change must broadcast: ${label}`)
    const stored = worker.storage.get('dashboard.snapshot.v1') as { recentRequests: UsageEvent[] }
    for (const [key, value] of Object.entries(overrides)) {
      assert.deepEqual((stored.recentRequests[0] as unknown as Record<string, unknown>)[key], value, `stored event must carry new ${key}: ${label}`)
    }
    worker.dispose()
  }
})

test('fix I-2: a project rename is visible after worker restart (restored state follows metadata)', async (t) => {
  let calls = 0
  const first = createTestWorker({
    scan: () => {
      calls += 1
      return {
        events: [makeEvent({ timestampMs: NOW - 60_000, inputTokens: 60, outputTokens: 40, projectPath: calls === 1 ? '/tmp/old' : '/tmp/new', projectName: calls === 1 ? 'old' : 'new' })],
        statuses: missingStatuses()
      }
    }
  })
  t.after(() => first.dispose())
  await first.refresh()
  await first.refresh()
  const persisted = JSON.parse(JSON.stringify(Object.fromEntries(first.storage))) as Record<string, unknown>
  const second = createTestWorker({ storage: persisted, scan: scanReturning([]) })
  t.after(() => second.dispose())
  const answer = await second.getDashboard({ range: 'all' })
  assert.deepEqual(answer.dashboard.projects.map((row) => row.projectName), ['new'])
  assert.equal(answer.dashboard.projects[0].projectPath, '/tmp/new')
})

test('published request and status rows cannot mutate the committed comparison baseline', async t => {
  const event = makeEvent({ inputTokens: 12, costUsd: 1, costKind: 'reported' })
  const worker = createTestWorker({ scan: scanReturning([event]) })
  t.after(worker.dispose)
  const view = await worker.insights({})
  view.dashboard.requests[0].inputTokens = 123
  view.dashboard.sourceStatuses[0].errorMessage = 'changed'
  const another = await worker.getDashboard()
  assert.equal(another.dashboard.summary.totalTokens, 12)
  assert.equal(another.dashboard.sourceStatuses[0].errorMessage, null)
  another.dashboard.requests[0].inputTokens = 456
  another.dashboard.sourceStatuses[0].errorMessage = 'also changed'
  await worker.refresh()
  assert.equal(worker.posts.length, 1)
})

test('unchanged scans update timestamps without rewriting, but null and empty warnings are distinct', async t => {
  let time = NOW
  const statuses = missingStatuses()
  const events = [makeEvent({ inputTokens: 17 })]
  const worker = createTestWorker({ scan: scanReturning(events, statuses), now: () => time })
  t.after(worker.dispose)
  await worker.refresh()
  const writes = worker.storageCalls.length
  statuses[0].lastSuccessfulReadMs = ++time
  const same = await worker.refresh()
  assert.equal(same.lastSuccessfulRefreshMs, time)
  assert.equal(same.dashboard.sourceStatuses[0].lastSuccessfulReadMs, time)
  assert.equal(worker.storageCalls.length, writes)
  statuses[0].errorMessage = ''
  await worker.refresh()
  assert.equal(worker.posts.length, 2)
  events[0].inputTokens = 19
  assert.equal((await worker.getDashboard()).dashboard.summary.totalTokens, 17)
  await worker.refresh()
  assert.equal(worker.posts.length, 3)
  assert.equal(worker.getSnapshot().summary.totalTokens, 19)
  events[0].inputTokens = NaN
  await assert.rejects(worker.refresh(), /validation failed/)
  assert.equal(worker.getSnapshot().summary.totalTokens, 19)
})

test('fix I-2: a fully unchanged refresh still skips storage writes and broadcast', async (t) => {
  const worker = createTestWorker({ scan: scanReturning([makeEvent({ timestampMs: NOW - 60_000, inputTokens: 60, outputTokens: 40, projectPath: '/tmp/p', projectName: 'p', gitBranch: 'main', sessionTitle: 't' })]) })
  t.after(() => worker.dispose())
  await worker.refresh()
  const writesAfterFirst = worker.storageCalls.filter((call) => call.method !== 'get').length
  const postsAfterFirst = worker.posts.length
  await worker.refresh()
  assert.equal(worker.storageCalls.filter((call) => call.method !== 'get').length, writesAfterFirst)
  assert.equal(worker.posts.length, postsAfterFirst)
})

// ---------- Task 6 复查修复回归：I-3 快照文档总预算 + 聚合行有界化 ----------

/** 千级不同项目事件：每个项目一条明细，Token 随序号递增保证用量排序确定。 */
function makeManyProjectEvents(count: number): UsageEvent[] {
  return Array.from({ length: count }, (_, i) =>
    makeEvent({
      id: `proj-${i}`,
      dedupeKey: `proj-${i}`,
      timestampMs: Date.now() - 60_000 - i,
      projectPath: `/tmp/project-${i}`,
      projectName: `project-${i}`,
      inputTokens: 100 + i,
      outputTokens: 10
    })
  )
}

test('fix I-3: ten thousand projects persist within host limits and the document budget with explicit bounds', async (t) => {
  const events = makeManyProjectEvents(10_000)
  const worker = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  t.after(() => worker.dispose())
  await worker.refresh()
  const answer = await worker.getDashboard({ range: 'all' })
  assert.equal(answer.refreshError, null)
  // summary 保持全量口径
  assert.equal(answer.dashboard.summary.requestCount, 10_000)
  assert.equal(answer.dashboard.summary.totalTokens, events.reduce((sum, e) => sum + e.inputTokens + e.outputTokens, 0))
  // 每个存储值都在宿主单值上限内，总量在宿主上限内
  let totalBytes = 0
  let docBytes = 0
  for (const [key, value] of worker.storage) {
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
    assert.ok(bytes <= HOST_LIMIT, `stored value too large: ${key}`)
    totalBytes += bytes
    if (key === 'dashboard.snapshot.v1' || key.startsWith('dashboard.snapshot.v1.chunk.')) docBytes += bytes
  }
  assert.ok(totalBytes <= 5_242_880, `plugin storage total too large: ${totalBytes}`)
  assert.ok(docBytes <= 2_000_000, `snapshot document too large: ${docBytes}`)
  const manifest = worker.storage.get('dashboard.snapshot.v1') as {
    aggregateBounds: { models: { kept: number; total: number; omittedTokens: number; omittedRequestCount: number }; projects: { kept: number; total: number; omittedTokens: number; omittedRequestCount: number }; days: { kept: number; total: number; omittedTokens: number; omittedRequestCount: number } }
    projects: Array<{ totalTokens: number; requestCount: number }>
    summary: { totalTokens: number; requestCount: number }
  }
  assert.equal(manifest.aggregateBounds.projects.total, 10_000)
  assert.ok(manifest.aggregateBounds.projects.kept < 10_000, 'projects must be bounded')
  assert.equal(manifest.aggregateBounds.projects.kept, manifest.projects.length)
  // 恒等式：保留行 + 省略量 == 全量 summary
  const keptTokens = manifest.projects.reduce((sum, row) => sum + row.totalTokens, 0)
  const keptRequests = manifest.projects.reduce((sum, row) => sum + row.requestCount, 0)
  assert.equal(keptTokens + manifest.aggregateBounds.projects.omittedTokens, manifest.summary.totalTokens)
  assert.equal(keptRequests + manifest.aggregateBounds.projects.omittedRequestCount, manifest.summary.requestCount)
})

test('fix I-3: restart restores the bounded aggregate view with explicit degraded/truncation metadata', async (t) => {
  const events = makeManyProjectEvents(10_000)
  const first = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  t.after(() => first.dispose())
  await first.refresh()
  const persisted = JSON.parse(JSON.stringify(Object.fromEntries(first.storage))) as Record<string, unknown>
  const second = createTestWorker({ storage: persisted, storageValueLimitBytes: HOST_LIMIT, now: Date.now, scan: scanReturning([]) })
  t.after(() => second.dispose())
  const answer = await second.getDashboard({ range: 'all' })
  assert.equal(answer.degraded, true)
  assert.equal(answer.dashboard.summary.requestCount, 10_000)
  assert.equal(answer.dashboard.aggregatesTruncated, true)
  assert.equal(answer.dashboard.aggregateRowCounts?.projects, 10_000)
  assert.ok(answer.dashboard.projects.length < 10_000)
  assert.equal(answer.dashboard.requestsTruncated, true)
})

test('fix I-3: bounded snapshot construction is deterministic for identical inputs', async (t) => {
  const events = makeManyProjectEvents(3_000)
  const fixedNow = Date.now()
  const build = async (): Promise<unknown> => {
    const worker = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: () => fixedNow })
    await worker.refresh()
    const doc = worker.storage.get('dashboard.snapshot.v1')
    worker.dispose()
    return doc
  }
  const a = await build()
  const b = await build()
  assert.deepEqual(a, b)
})

// ---------- Task 6 复查修复回归：I-4 响应预算终裁覆盖聚合行 ----------

test('fix I-4: getDashboard stays under the response budget when projects dominate', async (t) => {
  const events = makeManyProjectEvents(10_000)
  const fixedNow = Date.now()
  const worker = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: () => fixedNow })
  t.after(() => worker.dispose())
  await worker.refresh()
  const answer = await worker.getDashboard({ range: 'all' })
  const bytes = Buffer.byteLength(JSON.stringify(answer), 'utf8')
  assert.ok(bytes <= 900_000, `response too large: ${bytes}`)
  assert.equal(answer.dashboard.summary.requestCount, 10_000)
  assert.equal(answer.dashboard.aggregatesTruncated, true)
  assert.equal(answer.dashboard.aggregateRowCounts?.projects, 10_000)
  assert.ok(answer.dashboard.projects.length < 10_000)
  // 确定性：同一状态两次请求结果完全一致
  const again = await worker.getDashboard({ range: 'all' })
  assert.deepEqual(again, answer)
})

test('fix I-4: modelDetail projects are bounded with explicit truncation metadata', async (t) => {
  const events = makeManyProjectEvents(10_000)
  const worker = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  t.after(() => worker.dispose())
  await worker.refresh()
  const answer = await worker.getDashboard({ range: 'all' }, 'gpt-5')
  const bytes = Buffer.byteLength(JSON.stringify(answer), 'utf8')
  assert.ok(bytes <= 900_000, `response too large: ${bytes}`)
  assert.ok(answer.modelDetail)
  assert.equal(answer.modelDetail!.requestsTotal, 10_000)
  assert.equal(answer.modelDetail!.aggregatesTruncated, true)
  assert.equal(answer.modelDetail!.projectsTotal, 10_000)
  assert.ok(answer.modelDetail!.projects.length < 10_000)
  // 来源分布不受截断影响（≤6 行）
  assert.equal(answer.modelDetail!.sources.reduce((sum, row) => sum + row.requestCount, 0), 10_000)
})

test('fix I-4: thousands of models are bounded in the response with explicit metadata', async (t) => {
  const events = Array.from({ length: 3_000 }, (_, i) =>
    makeEvent({
      id: `m-${i}`,
      dedupeKey: `m-${i}`,
      timestampMs: Date.now() - 60_000 - i,
      model: `model-${i}`,
      rawModel: `vendor/model-${i}:latest`,
      inputTokens: 100 + i,
      outputTokens: 10
    })
  )
  const worker = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  t.after(() => worker.dispose())
  await worker.refresh()
  const answer = await worker.getDashboard({ range: 'all' })
  const bytes = Buffer.byteLength(JSON.stringify(answer), 'utf8')
  assert.ok(bytes <= 900_000, `response too large: ${bytes}`)
  assert.equal(answer.dashboard.summary.activeModelCount, 3_000)
  assert.equal(answer.dashboard.aggregatesTruncated, true)
  assert.equal(answer.dashboard.aggregateRowCounts?.models, 3_000)
  assert.ok(answer.dashboard.models.length < 3_000)
})

// ---------- Task 6 修复轮 2 回归：I-6 恢复期聚合恒等式门禁 ----------

/** 用合法事件完成一次刷新并导出存储副本（内联或分块由事件规模决定）。 */
async function persistedStorageOf(events: UsageEvent[]): Promise<Record<string, unknown>> {
  const worker = createTestWorker({ scan: scanReturning(events), storageValueLimitBytes: HOST_LIMIT, now: Date.now })
  await worker.refresh()
  const persisted = JSON.parse(JSON.stringify(Object.fromEntries(worker.storage))) as Record<string, unknown>
  worker.dispose()
  return persisted
}

test('fix I-6: an inline snapshot with a corrupted project token row is rejected on restore, not shown as healthy', async (t) => {
  const persisted = await persistedStorageOf([makeEvent({ timestampMs: Date.now() - 1_000, inputTokens: 60, outputTokens: 40 })])
  const doc = persisted['dashboard.snapshot.v1'] as { projects: Array<{ totalTokens: number }>; summary: { totalTokens: number } }
  assert.equal(doc.summary.totalTokens, 100)
  doc.projects[0].totalTokens = 101

  let scanCalls = 0
  const worker = createTestWorker({
    storage: persisted,
    now: Date.now,
    scan: () => {
      scanCalls += 1
      return { events: [], statuses: missingStatuses() }
    }
  })
  t.after(() => worker.dispose())
  const answer = await worker.getDashboard({ range: 'all' })
  assert.equal(scanCalls, 0)
  // 矛盾数据不得进入恢复态：既不能展示 summary=100/project=101 的"健康"看板，也不能标 degraded 伪装降级可用。
  assert.equal(answer.dashboard.summary.totalTokens, 0)
  assert.equal(answer.dashboard.projects.length, 0)
  assert.equal(answer.degraded, false)
  assert.equal(answer.refreshError, null)
  assert.equal(answer.lastSuccessfulRefreshMs, null)
  assert.equal(worker.storage.get('dashboard.snapshot.v1'), undefined, 'the corrupted official document must be purged')
  // 首次刷新重建后恢复健康。
  await worker.refresh()
  const rebuilt = await worker.getDashboard({ range: 'all' })
  assert.equal(rebuilt.refreshError, null)
})

test('fix I-6: an inline snapshot with a corrupted model request count is rejected on restore', async (t) => {
  const persisted = await persistedStorageOf([makeEvent({ timestampMs: Date.now() - 1_000, inputTokens: 60, outputTokens: 40 })])
  const doc = persisted['dashboard.snapshot.v1'] as { models: Array<{ requestCount: number }> }
  doc.models[0].requestCount += 1
  const worker = createTestWorker({ storage: persisted, now: Date.now, scan: scanReturning([]) })
  t.after(() => worker.dispose())
  const answer = await worker.getDashboard({ range: 'all' })
  assert.equal(answer.dashboard.summary.totalTokens, 0)
  assert.equal(answer.degraded, false)
  assert.equal(answer.lastSuccessfulRefreshMs, null)
  assert.equal(worker.storage.get('dashboard.snapshot.v1'), undefined)
})

test('fix I-6: a chunked manifest with a corrupted aggregate row is rejected and its chunks are swept', async (t) => {
  const persisted = await persistedStorageOf(makeLargeEvents(600))
  const manifest = persisted['dashboard.snapshot.v1'] as { chunked: boolean; generation: number; projects: Array<{ totalTokens: number }> }
  assert.equal(manifest.chunked, true)
  manifest.projects[0].totalTokens += 1

  const worker = createTestWorker({ storage: persisted, storageValueLimitBytes: HOST_LIMIT, now: Date.now, scan: scanReturning([]) })
  t.after(() => worker.dispose())
  const answer = await worker.getDashboard({ range: 'all' })
  assert.equal(answer.dashboard.summary.totalTokens, 0)
  assert.equal(answer.dashboard.summary.requestCount, 0)
  assert.equal(answer.degraded, false)
  assert.equal(answer.refreshError, null)
  assert.equal(answer.lastSuccessfulRefreshMs, null)
  assert.equal(worker.storage.get('dashboard.snapshot.v1'), undefined, 'the corrupted manifest must be purged')
  const chunkKeys = [...worker.storage.keys()].filter((key) => key.startsWith('dashboard.snapshot.v1.chunk.'))
  assert.deepEqual(chunkKeys, [], 'chunks of the rejected manifest must be swept')
})

test('fix I-6: a valid bounded snapshot with omitted rows still restores through the same gate', async (t) => {
  // 反例护栏：有界化（保留行 + 省略量）的合法快照不得被恢复门禁误杀。
  const persisted = await persistedStorageOf(makeManyProjectEvents(10_000))
  const worker = createTestWorker({ storage: persisted, storageValueLimitBytes: HOST_LIMIT, now: Date.now, scan: scanReturning([]) })
  t.after(() => worker.dispose())
  const answer = await worker.getDashboard({ range: 'all' })
  assert.equal(answer.dashboard.summary.requestCount, 10_000)
  assert.equal(answer.degraded, true)
  assert.equal(answer.refreshError, null)
  assert.ok(worker.storage.get('dashboard.snapshot.v1'))
})

// ---------- Task 6 修复轮 2 回归：I-7 正式键提交点与 dispose 窄窗口 ----------

test('fix I-7: dispose during the formal-key write still commits the refresh without reporting failure', async (t) => {
  const worker = createTestWorker({
    scan: scanReturning([event100]),
    onStorageSet: (key) => {
      // 宿主窄窗口：正式键落盘完成的同一时刻触发 dispose。
      if (key === 'dashboard.snapshot.v1') worker.dispose()
    }
  })
  const answer = await worker.refreshResponse({ range: 'all' })
  assert.equal(answer.refreshError, null, 'a committed replacement must never be reported as failed')
  assert.equal(answer.dashboard.summary.totalTokens, 100)
  assert.ok(answer.lastSuccessfulRefreshMs !== null)
  assert.equal(worker.getSnapshot().summary.totalTokens, 100)
  assert.ok(worker.storage.get('dashboard.snapshot.v1'), 'the official key must stay committed')
  assert.equal(worker.storage.get('dashboard.snapshot.v1.tmp'), undefined, 'the temporary key must not leak')
  assert.ok(!worker.logs.some((line) => /refresh failed/.test(line)), 'no failure may be logged for the committed refresh')
  // dispose 门禁保留：提交后的对外副作用（post/状态栏）不再执行。
  assert.equal(worker.posts.length, 0)
  assert.equal(worker.statusBarCalls.length, 0)
})

test('fix I-7: dispose during a chunked formal-key write commits, cleans the tmp key and reclaims old chunks', async (t) => {
  let calls = 0
  let formalWrites = 0
  const worker = createTestWorker({
    storageValueLimitBytes: HOST_LIMIT,
    now: Date.now,
    scan: () => {
      calls += 1
      return { events: makeLargeEvents(calls === 1 ? 600 : 601), statuses: missingStatuses() }
    },
    onStorageSet: (key) => {
      if (key === 'dashboard.snapshot.v1') {
        formalWrites += 1
        if (formalWrites === 2) worker.dispose()
      }
    }
  })
  await worker.refresh()
  const firstManifest = worker.storage.get('dashboard.snapshot.v1') as { generation: number }
  const postsAfterFirst = worker.posts.length
  const answer = await worker.refreshResponse({ range: 'all' })
  assert.equal(answer.refreshError, null)
  assert.equal(answer.dashboard.summary.requestCount, 601)
  const secondManifest = worker.storage.get('dashboard.snapshot.v1') as { generation: number; chunkCount: number }
  assert.notEqual(secondManifest.generation, firstManifest.generation)
  assert.equal(worker.storage.get('dashboard.snapshot.v1.tmp'), undefined, 'the temporary key must not leak')
  const chunkKeys = [...worker.storage.keys()].filter((key) => key.startsWith('dashboard.snapshot.v1.chunk.'))
  assert.ok(chunkKeys.length > 0)
  for (const key of chunkKeys) {
    assert.ok(key.startsWith(`dashboard.snapshot.v1.chunk.${secondManifest.generation}.`), `old generation chunk must be reclaimed: ${key}`)
  }
  assert.equal(worker.posts.length, postsAfterFirst, 'no post may happen after dispose')
  assert.ok(!worker.logs.some((line) => /refresh failed/.test(line)))
  // 提交后的新快照必须可跨重启恢复（证明"失败"表象下没有留下损坏状态）。
  const persisted = JSON.parse(JSON.stringify(Object.fromEntries(worker.storage))) as Record<string, unknown>
  const restored = createTestWorker({ storage: persisted, storageValueLimitBytes: HOST_LIMIT, now: Date.now, scan: scanReturning([]) })
  t.after(() => restored.dispose())
  const restoredAnswer = await restored.getDashboard({ range: 'all' })
  assert.equal(restoredAnswer.dashboard.summary.requestCount, 601)
  assert.equal(restoredAnswer.refreshError, null)
})

test('fix I-7: dispose before the formal-key write still blocks the commit and reports a stable error', async (t) => {
  const worker = createTestWorker({
    scan: scanReturning([event100]),
    onStorageSet: (key) => {
      if (key === 'dashboard.snapshot.v1.tmp') worker.dispose()
    }
  })
  const answer = await worker.refreshResponse({ range: 'all' })
  assert.match(answer.refreshError ?? '', /disposed/)
  assert.equal(worker.storage.get('dashboard.snapshot.v1'), undefined, 'the official key must not be written after dispose')
  assert.equal(worker.storage.get('dashboard.snapshot.v1.tmp'), undefined, 'the temporary key must be cleaned after a pre-commit dispose')
  assert.equal([...worker.storage.keys()].some((key) => key.startsWith('dashboard.snapshot.v1.chunk.')), false, 'new chunks must be cleaned after a pre-commit dispose')
  assert.equal(answer.dashboard.summary.totalTokens, 0)
  assert.equal(worker.posts.length, 0)
  assert.equal(worker.statusBarCalls.length, 0)
})

test('fix I-7: a post-commit cleanup failure does not fail the committed refresh', async (t) => {
  const worker = createTestWorker({ scan: scanReturning([event100]), deleteThrows: true })
  t.after(() => worker.dispose())
  const answer = await worker.refreshResponse({ range: 'all' })
  assert.equal(answer.refreshError, null)
  assert.equal(answer.dashboard.summary.totalTokens, 100)
  assert.ok(worker.storage.get('dashboard.snapshot.v1'))
  assert.equal(worker.posts.filter((post) => post.event === 'dashboard.updated').length, 1)
})

test('web and sidebar use the same committed scan, even on refresh failure', async t => {
  let scans = 0
  let fail = false
  const w = createTestWorker({ scan: () => {
    scans++
    if (fail) throw new Error('failed scan')
    return { events: [makeEvent({ inputTokens: scans, outputTokens: 3 }),
      makeEvent({ id: 'daily', dedupeKey: 'daily', dataKind: 'aggregate', inputTokens: 20 })], statuses: missingStatuses() }
  } })
  t.after(w.dispose)
  const req = { filter: { range: 'today' }, detailModel: 'gpt-5' }
  const first = await w.insights(req)
  const sidebar = await w.getDashboard({}, undefined, true)
  assert.deepEqual(first.dashboard.summary, sidebar.dashboard.summary)
  assert.equal(first.lastSuccessfulRefreshMs, sidebar.lastSuccessfulRefreshMs)
  assert.deepEqual(first.hourlyView?.hours.map(h => h.totalTokens), sidebar.dashboard.hourlyTokens)
  assert.equal(first.hourlyView?.unassignedTokens, 20)
  assert.equal(first.modelDetail?.requestsTotal, 2)
  assert.equal((await w.insights(req)).revision, first.revision)
  assert.equal(scans, 1)
  const [a, b] = await Promise.all([w.insights({ action: 'refresh' }), w.insights({ action: 'refresh' })])
  assert.equal(scans, 2)
  assert.equal(a.revision, b.revision)
  assert.notEqual(first.revision, a.revision)
  assert.equal((await w.getDashboard()).dashboard.summary.totalTokens, 25)
  assert.equal(w.posts.length, 2)
  assert.equal(scans, 2)
  fail = true
  const failed = await w.insights({ action: 'refresh' })
  assert.equal(scans, 3)
  assert.ok(failed.refreshError)
  assert.equal(failed.revision, a.revision)
  assert.deepEqual(failed.dashboard.summary, a.dashboard.summary)
  assert.equal(w.posts.length, 2)
})

for (const detailTokens of [0, 40]) {
  test(`day comparisons include unassigned tokens without inflating hourly peaks (detail=${detailTokens})`, async t => {
    const events = [
      makeEvent({ id: 'prior', dedupeKey: 'prior', timestampMs: NOW - 86400000, inputTokens: 100 }),
      makeEvent({ id: 'daily', dedupeKey: 'daily', dataKind: 'aggregate', inputTokens: 60 })
    ]
    if (detailTokens) events.push(makeEvent({ inputTokens: detailTokens }))
    const worker = createTestWorker({ scan: scanReturning(events) })
    t.after(worker.dispose)
    const { hourlyView: view, dashboard } = await worker.insights({
      filter: { range: '7d', selectedDate: '2026-12-10' }
    })
    assert.ok(view)
    assert.equal(dashboard.summary.totalTokens, 60 + detailTokens)
    assert.equal(view.unassignedTokens, 60)
    assert.equal(view.totalTokens, detailTokens)
    assert.equal(view.hours.reduce((sum, hour) => sum + hour.totalTokens, 0), detailTokens)
    assert.equal(view.peakHour?.totalTokens ?? null, detailTokens || null)
    assert.equal(view.shareOfRangePercent, detailTokens ? 50 : 37.5)
    assert.equal(view.vsDailyAvgPercent, detailTokens ? 0 : -25)
    const today = (await worker.insights({})).hourlyView
    assert.equal(today?.shareOfRangePercent, null)
    assert.equal(today?.vsDailyAvgPercent, null)
  })
}

test('unchanged local midnight rolls over both views and notifies once without rewriting storage', async t => {
  let now = NOW
  const w = createTestWorker({ scan: scanReturning([event100]), now: () => now })
  t.after(w.dispose)
  const first = await w.insights({})
  assert.equal(first.dashboard.summary.totalTokens, 100)
  const writes = w.storageCalls.length
  now += 24 * 3600000
  const next = await w.insights({ action: 'refresh' })
  assert.equal(next.dashboard.summary.totalTokens, 0)
  assert.equal((await w.getDashboard()).dashboard.summary.totalTokens, 0)
  assert.equal(w.posts.length, 2)
  assert.equal(w.statusBarCalls.length, 2)
  await w.refresh()
  assert.equal(w.posts.length, 2)
  assert.equal(w.storageCalls.length, writes)
})

test('single-day summary can return to the hourly list when a detail model disappears', async t => {
  const remaining = makeEvent({ id: 'b', dedupeKey: 'b', model: 'other', inputTokens: 17 })
  let events = [event100, remaining]
  const worker = createTestWorker({ scan: () => ({ events, statuses: missingStatuses() }) })
  t.after(worker.dispose)
  const filter = { range: 'today' as const }
  const opened = await worker.refreshResponse(filter, event100.model, true)
  assert.equal(opened.modelDetail?.model, event100.model)
  events = [remaining]
  const updated = await worker.refreshResponse(filter, event100.model, true)
  const restored = createTestWorker({ storage: Object.fromEntries(worker.storage), scan: scanReturning([]) })
  t.after(restored.dispose)
  for (const answer of [updated, await worker.getDashboard(filter, event100.model, true),
    await restored.getDashboard({ range: '7d', selectedDate: '2026-12-10' }, event100.model, true)]) {
    assert.equal(answer.modelDetail, null)
    assert.equal(answer.dashboard.summary.totalTokens, 17)
    assert.equal(answer.dashboard.hourlyTokens?.[14], 17)
    assert.deepEqual(answer.dashboard.requests, [])
  }
  assert.equal((await worker.getDashboard(filter, event100.model)).dashboard.hourlyTokens, undefined)
})

test('summary mode skips payloads; frozen pages cover every match once across refresh and cannot cross scopes', async (t) => {
  let now = NOW
  let events = Array.from({ length: 1107 }, (_, i) => makeEvent({
    id: String(i), dedupeKey: String(i), model: i === 0 ? 'other' : 'gpt-5-codex', inputTokens: 10
  }))
  let scans = 0
  const w = createTestWorker({ now: () => now, scan: () => ({ events, statuses: missingStatuses(), sequence: ++scans }) })
  t.after(w.dispose)
  const answer = await w.refreshResponse({}, 'gpt-5-codex', true)
  assert.equal(answer.summaryOnly, true)
  assert.equal(answer.dashboard.requestsTotal, 1107)
  assert.equal(answer.modelDetail?.requestsTotal, 1106)
  for (const data of [answer.dashboard, answer.modelDetail!]) {
    assert.deepEqual(data.requests, [])
    assert.equal(data.requestsTruncated, false)
  }
  assert.equal((await w.getDashboard({}, undefined, true)).dashboard.requests.length, 0)
  const first = await w.getRequestPage({})
  assert.equal(first.requests.length, 50)
  assert.equal(first.total, 1107)
  const { snapshotId } = first
  events = [makeEvent({ id: 'latest', timestampMs: NOW, dedupeKey: 'latest' }), ...events]
  await w.refresh()
  const ids = first.requests.map(e => e.id)
  for (let page = 2; ids.length < first.total; page++) {
    const next = await w.getRequestPage({ snapshotId, page })
    assert.equal(next.page, page)
    assert.equal(next.total, 1107)
    assert.ok(next.requests.length > 0)
    ids.push(...next.requests.map(e => e.id))
  }
  assert.deepEqual(ids.sort(), events.slice(1).map(e => e.id).sort())
  assert.deepEqual(await w.getRequestPage({ snapshotId, page: 1 }), first)
  await assert.rejects(w.getRequestPage({ snapshotId, detailModel: 'other' }))
  await assert.rejects(w.getRequestPage({ snapshotId, filter: { range: 'all' } }))
  await assert.rejects(w.getRequestPage({ snapshotId }, 'different-panel'))
  await assert.rejects(w.getRequestPage({ page: 2 }))
  await assert.rejects(w.getRequestPage({ snapshotId, page: -1 }))
  const scoped = await w.getRequestPage({ detailModel: 'gpt-5-codex' })
  assert.equal(scoped.total, 1106)
  assert.equal(scoped.requests[0].costKind, 'estimated')
  assert.equal((await w.getRequestPage({ filter: { sources: ['claude'] } })).total, 0)
  assert.equal((await w.getRequestPage({})).requests[0].id, 'latest')
  assert.equal(scans, 2)
  now += 301_000
  await assert.rejects(w.getRequestPage({ snapshotId }), /过期/)
})

test('summary-only insights omit rows without signalling truncation, unlike a limited response', async t => {
  const events = Array.from({ length: 51 }, (_, i) => makeEvent({
    id: String(i), dedupeKey: String(i), projectPath: '/src/repo', inputTokens: 100
  }))
  const worker = createTestWorker({ scan: scanReturning(events) })
  t.after(worker.dispose)
  const input = { detailModel: 'gpt-5', detailProject: '/src/repo', requestsLimit: 50 }
  for (const [summaryOnly, length, truncated] of [[true, 0, false], [false, 50, true]] as const) {
    const view = await worker.insights(input, summaryOnly)
    for (const part of [view.dashboard, view.modelDetail, view.projectDetail]) {
      assert.ok(part)
      assert.equal(part.requestsTotal, 51)
      assert.equal(part.requests.length, length)
      assert.equal(part.requestsTruncated, truncated)
    }
  }
})

test('HTML pages bind scene and project path, matching the full insights scope', async t => {
  const events = Array.from({ length: 107 }, (_, i) => makeEvent({
    id: String(i), dedupeKey: String(i), inputTokens: i + 1, projectName: 'repo',
    projectPath: i < 101 ? '/src/repo' : i < 106 ? '/other/repo' : '/fake-home/.orca/bots/repo'
  }))
  const w = createTestWorker({ scan: scanReturning(events) })
  t.after(w.dispose)
  const filter = { scope: 'coding', selectedDate: '2026-12-10', modelQuery: 'gpt' }
  const input = { filter, detailProject: '/src/repo' }
  const view = await w.insights(input, true)
  assert.equal(view.dashboard.requestsTotal, 106)
  assert.equal(view.projectDetail?.requestsTotal, 101)
  const first = await w.getRequestPage(input)
  assert.equal(first.total, 101)
  const pinned = { ...input, snapshotId: first.snapshotId }
  const pages = [first, await w.getRequestPage({ ...pinned, page: 2 }), await w.getRequestPage({ ...pinned, page: 3 })]
  assert.deepEqual(pages.map(p => p.requests.length), [50, 50, 1])
  const rows = pages.flatMap(p => p.requests)
  assert.ok(rows.every(row => row.projectPath === '/src/repo'))
  assert.equal(new Set(rows.map(row => row.id)).size, 101)
  await assert.rejects(w.getRequestPage({ ...pinned, detailProject: '/other/repo' }), /过期/)
  await assert.rejects(w.getRequestPage({ ...pinned, filter: { ...filter, scope: 'all' } }), /过期/)
  assert.equal((await w.getRequestPage({ filter })).total, 106)
  assert.equal((await w.getRequestPage({ filter: { scope: 'bot' }, detailModel: 'gpt-5' })).total, 1)
  assert.deepEqual(view.dashboard.requests, [])
  assert.deepEqual(view.projectDetail?.requests, [])
  assert.equal((await w.insights(input)).projectDetail?.requests.length, 101)
})

test('oversized text cannot block a page or drop a row', async (t) => {
  const w = createTestWorker({ scan: scanReturning([makeEvent({ sessionTitle: '长'.repeat(350000), inputTokens: 123 })]) })
  t.after(w.dispose)
  await w.refresh()
  const page = await w.getRequestPage({})
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 900000)
  assert.equal(page.textClipped, true)
  assert.equal(page.requests[0].inputTokens, 123)
})

test('failed settings refresh leaves active pages valid until the replacement commits', async (t) => {
  const settings = { 'sources.codex.enabled': true }
  let fail = false
  const w = createTestWorker({
    settings, scan: scanReturning([event100]),
    onStorageSet: key => {
      if (fail && key === 'dashboard.snapshot.v1.tmp') throw new Error('tmp failed')
    }
  })
  t.after(w.dispose)
  await w.refresh()
  const first = await w.getRequestPage({})
  settings['sources.codex.enabled'] = false
  fail = true
  await assert.rejects(w.refresh(), /tmp failed/)
  assert.deepEqual(await w.getRequestPage({ snapshotId: first.snapshotId }), first)
  fail = false
  await w.refresh()
  await assert.rejects(w.getRequestPage({ snapshotId: first.snapshotId }), /过期/)
})

test('status bar localizes by language setting and hostLocale cache and updates live on change', async (t) => {
  const settings: Record<string, unknown> = { language: 'auto' }
  const settingsListeners: Array<(change: { key: string }) => void> = []
  const storageListeners: Array<(change: { key: string }) => void> = []
  const store = new Map<string, unknown>([['ui.hostLocale', 'en-US']])
  const statusBarCalls: Array<{ text?: string; tooltip?: string }> = []
  const fakeOrca = {
    storage: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: unknown) => {
        store.set(key, value)
        for (const fn of storageListeners) fn({ key })
      },
      delete: async (key: string) => { store.delete(key) },
      keys: async () => [...store.keys()],
      onDidChange: (fn: (change: { key: string }) => void) => {
        storageListeners.push(fn)
        return { dispose: () => { const i = storageListeners.indexOf(fn); if (i >= 0) storageListeners.splice(i, 1) } }
      }
    },
    settings: {
      get: async () => ({ ...settings }),
      onDidChange: (fn: (change: { key: string }) => void) => {
        settingsListeners.push(fn)
        return { dispose: () => { const i = settingsListeners.indexOf(fn); if (i >= 0) settingsListeners.splice(i, 1) } }
      }
    },
    panels: { post: () => {} },
    host: {
      has: (m: string) => m === 'statusBar.update',
      call: async (_m: string, params: { text?: string; tooltip?: string }) => { statusBarCalls.push(params) }
    },
    log: () => {}
  } as unknown as OrcaWorkerApi

  const core = createDashboardWorker(fakeOrca, { scan: scanReturning([event100]), now: () => NOW, pollIntervalMs: 0 })
  t.after(core.dispose)

  await core.requestRefresh()
  assert.equal(core.getLanguage(), 'en')
  assert.equal(statusBarCalls.at(-1)?.text, 'Today 100 tokens')
  assert.match(statusBarCalls.at(-1)?.tooltip ?? '', /Today's token total/)

  // Explicit zh-CN setting immediately updates the status bar without re-scanning
  settings.language = 'zh-CN'
  for (const fn of settingsListeners) fn({ key: 'language' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(core.getLanguage(), 'zh-CN')
  assert.equal(statusBarCalls.at(-1)?.text, '今日 100 tokens')
  assert.match(statusBarCalls.at(-1)?.tooltip ?? '', /今天的 Token 总数/)

  // Returning to auto falls back to ui.hostLocale (en-US)
  settings.language = 'auto'
  for (const fn of settingsListeners) fn({ key: 'language' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(core.getLanguage(), 'en')
  assert.equal(statusBarCalls.at(-1)?.text, 'Today 100 tokens')
})

test('resolveOpenPluginKeys and orcaCliCandidates resolve installed, forked, and local dev keys', async () => {
  const { resolveOpenPluginKeys, orcaCliCandidates } = await import('../src/worker.ts')

  // Installed from GitHub under Orca plugins dir
  const installedKeys = resolveOpenPluginKeys('file:///Users/demo/Library/Application%20Support/orca/plugins/eleanore2018.multi-model-usage/src/worker.ts')
  assert.equal(installedKeys[0], 'eleanore2018.multi-model-usage')
  assert.ok(installedKeys.includes('local.multi-model-usage'))

  // Installed from a third-party fork publisher
  const forkKeys = resolveOpenPluginKeys('file:///Users/demo/Library/Application%20Support/orca/plugins/acme-org.multi-model-usage/src/worker.ts')
  assert.equal(forkKeys[0], 'acme-org.multi-model-usage')
  assert.equal(forkKeys[1], 'eleanore2018.multi-model-usage')

  // Local development checkout falls back to known keys without duplicating
  const devKeys = resolveOpenPluginKeys('file:///Users/demo/work/orca-usage-dashboard/src/worker.ts')
  assert.deepEqual(devKeys, ['eleanore2018.multi-model-usage', 'local.multi-model-usage', 'multi-model-usage'])

  // CLI candidates prioritize ORCA_CLI_COMMAND and macOS app bundle path ahead of homebrew
  const macBins = orcaCliCandidates({ ORCA_CLI_COMMAND: '/custom/orca' }, 'darwin', '/usr/bin/node')
  assert.deepEqual(macBins, ['/custom/orca', '/Applications/Orca.app/Contents/Resources/bin/orca', '/opt/homebrew/bin/orca', 'orca'])
})

test('SemVer comparison parses valid versions and rejects prereleases or malformed tags', async () => {
  const { parseSemver, compareSemver, isNewerStableVersion } = await import('../src/worker.ts')

  assert.deepEqual(parseSemver('v0.2.5'), { major: 0, minor: 2, patch: 5, prerelease: null, normalized: '0.2.5' })
  assert.equal(parseSemver('latest'), null)
  assert.equal(parseSemver('0.2'), null)

  assert.equal(compareSemver('0.2.5', '0.2.4'), 1)
  assert.equal(compareSemver('0.10.0', '0.2.9'), 1)
  assert.equal(compareSemver('0.2.4', 'v0.2.4'), 0)
  assert.equal(compareSemver('0.2.3', '0.2.4'), -1)
  assert.equal(compareSemver('0.2.5', '0.2.5-rc.1'), 1)

  assert.equal(isNewerStableVersion('0.2.4', 'v0.2.5'), true)
  assert.equal(isNewerStableVersion('0.2.4', '0.2.4'), false)
  assert.equal(isNewerStableVersion('0.2.4', '0.2.3'), false)
  assert.equal(isNewerStableVersion('0.2.4', '0.2.5-beta.1'), false)
  assert.equal(isNewerStableVersion('0.2.4', 'not-a-semver'), false)
})

test('checkUpdates defaults to false with zero outbound requests and opt-in syncs status bar, throttle, and disable reset', async (t) => {
  let clock = NOW
  const settings: Record<string, unknown> = { language: 'en', checkUpdates: false }
  const settingsListeners: Array<(change: { key: string }) => void> = []
  const store = new Map<string, unknown>()
  const statusBarCalls: Array<{ text?: string; tooltip?: string }> = []
  const posts: Array<{ event: string; payload: unknown }> = []
  const fetchCalls: Array<{ url: string; headers: Record<string, string> }> = []
  let remoteTag = 'v0.2.5'
  let remoteUrl = 'https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.5'

  const fakeOrca = {
    storage: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: unknown) => { store.set(key, value) },
      delete: async (key: string) => { store.delete(key) },
      keys: async () => [...store.keys()]
    },
    settings: {
      get: async () => ({ ...settings }),
      onDidChange: (fn: (change: { key: string }) => void) => {
        settingsListeners.push(fn)
        return { dispose: () => { const i = settingsListeners.indexOf(fn); if (i >= 0) settingsListeners.splice(i, 1) } }
      }
    },
    panels: {
      post: (event: string, payload: unknown) => { posts.push({ event, payload }) }
    },
    host: {
      has: (m: string) => m === 'statusBar.update',
      call: async (_m: string, params: { text?: string; tooltip?: string }) => { statusBarCalls.push(params) }
    },
    log: () => {}
  } as unknown as OrcaWorkerApi

  const core = createDashboardWorker(fakeOrca, {
    scan: scanReturning([event100]),
    now: () => clock,
    pollIntervalMs: 0,
    currentVersion: '0.2.4',
    updateCheckIntervalMs: 6 * 60 * 60 * 1000,
    fetchRelease: async (url, init) => {
      fetchCalls.push({ url, headers: init.headers })
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: remoteTag,
          html_url: remoteUrl,
          published_at: '2026-12-26T00:00:00Z',
          draft: false,
          prerelease: false
        })
      }
    }
  })
  t.after(core.dispose)

  // 1) Disabled by default: refresh, insights, and explicit checkForUpdates trigger zero network calls
  await core.requestRefresh()
  assert.equal(fetchCalls.length, 0)
  assert.equal(core.getUpdateAvailable(), null)
  assert.equal(statusBarCalls.at(-1)?.text, 'Today 100 tokens')
  assert.equal(await core.checkForUpdates(true), null)
  assert.equal(fetchCalls.length, 0)
  const beforeInsights = await core.insights({ action: 'query' }, true)
  assert.equal(beforeInsights.updateAvailable, null)

  // 2) Opting in checks GitHub Latest Release anonymously and updates status bar + responses
  settings.checkUpdates = true
  for (const fn of settingsListeners) fn({ key: 'checkUpdates' })
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0].url, 'https://api.github.com/repos/Eleanore2018/orca-usage-dashboard/releases/latest')
  assert.equal(fetchCalls[0].headers['User-Agent'], 'multi-model-usage/0.2.4')
  assert.equal(core.getUpdateAvailable()?.latestVersion, '0.2.5')
  assert.equal(core.getUpdateAvailable()?.currentVersion, '0.2.4')
  assert.equal(core.getUpdateAvailable()?.releaseUrl, 'https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.5')
  assert.match(core.getUpdateAvailable()?.updateCommand ?? '', /^orca plugin update /)
  assert.equal(statusBarCalls.at(-1)?.text, 'Today 100 tokens · ↑')
  assert.match(statusBarCalls.at(-1)?.tooltip ?? '', /v0\.2\.5.*v0\.2\.4/)

  const afterInsights = await core.insights({ action: 'query' }, true)
  assert.equal(afterInsights.updateAvailable?.latestVersion, '0.2.5')
  const afterDashboard = await core.getDashboard(undefined, undefined, true)
  assert.equal(afterDashboard.updateAvailable?.latestVersion, '0.2.5')

  // Switching language updates localized status bar with update indicator
  settings.language = 'zh-CN'
  for (const fn of settingsListeners) fn({ key: 'language' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(statusBarCalls.at(-1)?.text, '今日 100 tokens · ↑')
  assert.match(statusBarCalls.at(-1)?.tooltip ?? '', /发现新版本 v0\.2\.5/)

  // 3) 6-hour throttle skips repeated checks until interval elapses
  await core.checkForUpdates(false)
  assert.equal(fetchCalls.length, 1)
  clock += 6 * 60 * 60 * 1000
  remoteTag = 'v0.2.6'
  remoteUrl = 'https://evil.example/hijack'
  await core.checkForUpdates(false)
  assert.equal(fetchCalls.length, 2)
  assert.equal(core.getUpdateAvailable()?.latestVersion, '0.2.6')
  // Untrusted html_url falls back to canonical GitHub release tag URL
  assert.equal(core.getUpdateAvailable()?.releaseUrl, 'https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.6')

  // 4) Turning checkUpdates back off immediately clears updateAvailable and status bar indicator
  const postsBeforeDisable = posts.length
  settings.checkUpdates = false
  for (const fn of settingsListeners) fn({ key: 'checkUpdates' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(core.getUpdateAvailable(), null)
  assert.equal(statusBarCalls.at(-1)?.text, '今日 100 tokens')
  assert.ok(posts.length > postsBeforeDisable)
})

test('update check silently ignores timeouts, HTTP errors, drafts, and prereleases without failing refreshes', async (t) => {
  const logs: string[] = []
  const store = new Map<string, unknown>()
  let mode: 'timeout' | 'http-error' | 'prerelease' = 'timeout'
  const fakeOrca = {
    storage: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: unknown) => { store.set(key, value) },
      delete: async (key: string) => { store.delete(key) },
      keys: async () => [...store.keys()]
    },
    settings: { get: async () => ({ checkUpdates: true }) },
    panels: { post: () => {} },
    host: { has: () => false, call: async () => {} },
    log: (msg: string) => { logs.push(msg) }
  } as unknown as OrcaWorkerApi

  const core = createDashboardWorker(fakeOrca, {
    scan: scanReturning([event100]),
    now: () => NOW,
    pollIntervalMs: 0,
    currentVersion: '0.2.4',
    updateCheckIntervalMs: 0,
    updateCheckTimeoutMs: 25,
    fetchRelease: async (_url, init) => {
      if (mode === 'timeout') {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      if (mode === 'http-error') {
        return { ok: false, status: 403, json: async () => ({ message: 'rate limit' }) }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ tag_name: 'v0.3.0-rc.1', prerelease: true, draft: false })
      }
    }
  })
  t.after(core.dispose)

  // Refresh still succeeds even while update check times out
  const answer = await core.requestRefresh()
  assert.equal(answer.refreshError, null)
  await core.checkForUpdates(true)
  assert.equal(core.getUpdateAvailable(), null)
  assert.ok(logs.some((line) => line.includes('update check failed silently')))

  mode = 'http-error'
  assert.equal(await core.checkForUpdates(true), null)
  assert.ok(logs.some((line) => line.includes('HTTP 403')))

  mode = 'prerelease'
  assert.equal(await core.checkForUpdates(true), null)
  assert.equal(core.getUpdateAvailable(), null)
})

test('runPluginUpdate executes official orca CLI update, deduplicates concurrent calls, and handles approval/dev/missing CLI gracefully', async (t) => {
  const store = new Map<string, unknown>()
  const cliCalls: Array<{ bin: string; args: string[] }> = []
  let listPayload: unknown = {
    ok: true,
    result: {
      plugins: [
        { pluginKey: 'eleanore2018.multi-model-usage', isDev: false, status: 'running', panels: [{ id: 'multi-model-usage' }] }
      ]
    }
  }
  let updateResult: { exitCode: number | null; stdout: string; stderr: string; notFound?: boolean } = {
    exitCode: 0,
    stdout: JSON.stringify({ ok: true, result: { version: '0.2.5' } }),
    stderr: ''
  }
  let cliNotFound = false

  const fakeOrca = {
    storage: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: unknown) => { store.set(key, value) },
      delete: async (key: string) => { store.delete(key) },
      keys: async () => [...store.keys()]
    },
    settings: { get: async () => ({ checkUpdates: true }) },
    panels: { post: () => {} },
    host: { has: () => false, call: async () => {} },
    log: () => {}
  } as unknown as OrcaWorkerApi

  const core = createDashboardWorker(fakeOrca, {
    scan: scanReturning([event100]),
    now: () => NOW,
    pollIntervalMs: 0,
    currentVersion: '0.2.4',
    updateCheckIntervalMs: 0,
    fetchRelease: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ tag_name: 'v0.2.5', draft: false, prerelease: false })
    }),
    cliCandidates: ['/mock/orca'],
    cliRunner: async (bin, args) => {
      cliCalls.push({ bin, args })
      if (cliNotFound) return { exitCode: null, stdout: '', stderr: 'ENOENT', notFound: true }
      if (args[1] === 'list') return { exitCode: 0, stdout: JSON.stringify(listPayload), stderr: '' }
      return updateResult
    }
  })
  t.after(core.dispose)

  await core.requestRefresh()
  await core.checkForUpdates(true)
  assert.equal(core.getUpdateAvailable()?.latestVersion, '0.2.5')

  // 1) Successful update clears updateAvailable and deduplicates concurrent clicks
  const [r1, r2] = await Promise.all([core.runPluginUpdate(), core.runPluginUpdate()])
  assert.equal(r1.status, 'updated')
  assert.equal(r1.updatedVersion, '0.2.5')
  assert.deepEqual(r1, r2)
  assert.equal(core.getUpdateAvailable(), null)
  assert.equal(cliCalls.filter((c) => c.args[1] === 'update').length, 1)
  assert.deepEqual(cliCalls.find((c) => c.args[1] === 'update')?.args, ['plugin', 'update', 'eleanore2018.multi-model-usage', '--json'])

  // 2) Exit code 3 / approval_required returns exact --approve command without bypassing approval
  updateResult = {
    exitCode: 3,
    stdout: JSON.stringify({
      ok: false,
      error: {
        code: 'approval_required',
        message: 'New capabilities require approval',
        data: { fingerprint: 'ap1-abc123' }
      }
    }),
    stderr: ''
  }
  const approval = await core.runPluginUpdate()
  assert.equal(approval.status, 'approval-required')
  assert.equal(approval.command, 'orca plugin update eleanore2018.multi-model-usage --approve ap1-abc123')

  // 3) Local dev load plugin returns dev-mode guidance instead of running update
  listPayload = {
    ok: true,
    result: {
      plugins: [
        { pluginKey: 'local.multi-model-usage', isDev: true, status: 'running', panels: [{ id: 'multi-model-usage' }] }
      ]
    }
  }
  const devRes = await core.runPluginUpdate()
  assert.equal(devRes.status, 'dev-mode')
  assert.equal(devRes.command, 'git pull && orca plugin dev reload .')

  // 4) Missing Orca CLI returns cli-not-found with fallback command
  cliNotFound = true
  const missingCli = await core.runPluginUpdate()
  assert.equal(missingCli.status, 'cli-not-found')
  assert.match(missingCli.command ?? '', /^orca plugin update /)
})
