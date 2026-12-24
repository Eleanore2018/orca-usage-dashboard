// 通过打包后的 HTML 侧栏入口验证跨时段更新，不访问本机来源。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { buildInsights, type InsightsRequest, type UsageBatch } from '../src/insights.ts'
import type { RequestPageInput } from '../src/protocol.ts'

const bundle = readFileSync(new URL('../preview/usage.js', import.meta.url), 'utf8')
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

/** 用浏览器事件和 Worker 边界驱动真实渲染器，仅记录显示内容和请求。 */
async function mountPreview(
  initial: string,
  pageHandler?: (input: RequestPageInput) => Promise<unknown>,
  delayUpdate = false,
  externalDashboardUrl: string | null = null,
  storageMap?: Map<string, unknown>,
  i18nOptions?: { locale?: string; settingsMap?: Map<string, unknown> }
) {
  let now = new Date(initial).getTime()
  const clock = class extends Date {
    static now() { return now }
  }
  const calls: InsightsRequest[] = []
  let releaseRefresh!: () => void
  const refresh = new Promise<void>(resolve => { releaseRefresh = resolve })
  const batch: UsageBatch = {
    revision: 'same', statuses: [], lastRefreshMs: now, scanMs: 0,
    events: [{
      id: 'test', dedupeKey: 'test', timestampMs: new Date('2026-12-07T12:00:00').getTime(),
      model: 'example', rawModel: 'example', source: 'codex', dataKind: 'detail', confidence: 'high',
      sessionId: 's', sessionTitle: null, projectName: null, projectPath: null, gitBranch: null,
      inputTokens: 417, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0,
      requestCount: 1, status: 'success', costKind: 'unpriced', costUsd: null
    }]
  }
  const timers = new Map<number, () => void>()
  const listeners = new Map<string, () => void>()
  function element(id: string) {
    return {
      innerHTML: '', textContent: '', hidden: id === 'open-web' || id === 'whats-new-card', classList: { add() {}, remove() {}, toggle() {} },
      getAttribute: () => id, setAttribute() {}, removeAttribute() {}, querySelector: () => null,
      addEventListener: (name: string, fn: () => void) => listeners.set(id + name, fn)
    }
  }
  const nodes = new Map<string, ReturnType<typeof element>>()
  function node(id: string) {
    if (!nodes.has(id)) nodes.set(id, element(id))
    return nodes.get(id)!
  }
  const document = {
    ...node('doc'), title: '', body: node('body'), documentElement: { clientWidth: 370, setAttribute() {} }, getElementById: node,
    querySelectorAll: (selector: string) => selector === '[data-usage-range]' ? [node('7d')] : []
  }
  const openedUrls: string[] = []
  const plugin = {
    on: (name: string, fn: () => void) => { listeners.set(name, fn); return { dispose: () => listeners.delete(name) } },
    async request(_name: string, input: InsightsRequest & { summaryOnly?: boolean }) {
      if (_name === 'getRequestPage') return pageHandler?.(input as RequestPageInput)
      calls.push(input)
      if (input.action === 'refresh' || (delayUpdate && calls.length > 1)) await refresh
      return { ...buildInsights(batch, input, '', now, null, input.summaryOnly), externalDashboardUrl }
    }
  }
  const shell = {
    async openExternal(url: string) {
      openedUrls.push(url)
      return { opened: true }
    }
  }
  const storage = storageMap
    ? {
        async get(key: string) { return storageMap.has(key) ? storageMap.get(key) : null },
        async set(key: string, value: unknown) { storageMap.set(key, value) }
      }
    : undefined
  const settingsListeners: Array<(change: { key: string }) => void> = []
  const settingsMap = i18nOptions?.settingsMap
  const settings = settingsMap
    ? {
        async get(key?: string) {
          if (key != null) return settingsMap.has(key) ? settingsMap.get(key) : undefined
          return Object.fromEntries(settingsMap)
        },
        async set(key: string, value: unknown) {
          settingsMap.set(key, value)
          for (const fn of settingsListeners) fn({ key })
        },
        onDidChange(fn: (change: { key: string }) => void) {
          settingsListeners.push(fn)
          return { dispose: () => { const i = settingsListeners.indexOf(fn); if (i >= 0) settingsListeners.splice(i, 1) } }
        }
      }
    : undefined
  runInNewContext(bundle, {
    document, window: { ...node('win'), orca: { locale: i18nOptions?.locale, plugin, shell, storage, settings } }, Date: clock,
    setTimeout(fn: () => void, ms: number) { timers.set(now + ms, fn); return now + ms },
    clearTimeout(id: number) { timers.delete(id) }
  })
  await settle()
  return {
    html: () => node('usage-body').innerHTML, button: node('btn-usage-refresh'), langButton: node('btn-usage-lang'), titleNode: node('usage-title-text'), openWebButton: node('open-web'), whatsNewCard: node('whats-new-card'), whatsNewTitle: node('whats-new-title'), openedUrls, releaseRefresh, calls, timers, settings,
    emit: (event: string) => listeners.get(event)!(),
    click(attr: string, value: string) {
      const target = {
        closest: (selector: string) => selector === 'button' || selector === '[' + attr + ']' ? target : null,
        getAttribute: (name: string) => name === attr ? value : null
      }
      const click = listeners.get('bodyclick') as (event: unknown) => void
      click({ target })
    },
    advance(time: string) {
      now = new Date(time).getTime()
      for (const [at, fn] of [...timers]) if (at <= now) { timers.delete(at); fn() }
    }
  }
}

test('preview redraws a rolling range at local midnight with the same revision', async () => {
  const view = await mountPreview('2026-12-13T23:59:59')
  view.emit('7dclick')
  await settle()
  assert.ok(view.html().includes('>417</span>'))
  view.advance('2026-12-14T00:00:00')
  view.emit('dashboard.updated')
  await settle()
  assert.ok(!view.html().includes('>417</span>'))
  assert.ok(view.html().includes('总 Token'))
})

test('idle preview advances the hour using a query and removes the timer on close', async () => {
  const view = await mountPreview('2026-12-13T10:59:59')
  assert.ok(view.html().includes('进行中 10:00'))
  view.advance('2026-12-13T11:00:00')
  await settle()
  assert.ok(view.html().includes('进行中 11:00'))
  assert.deepEqual(view.calls.map(c => c.action), ['query', 'query'])
  assert.equal(view.timers.size, 1)
  view.emit('winpagehide')
  assert.equal(view.timers.size, 0)
})

test('changing range cannot re-enable refresh before its scan settles', async () => {
  const view = await mountPreview('2026-12-13T10:59:59')
  view.emit('btn-usage-refreshclick')
  view.emit('7dclick')
  await settle()
  assert.equal(view.button.textContent, '刷新中')
  view.emit('btn-usage-refreshclick')
  assert.equal(view.calls.filter(c => c.action === 'refresh').length, 1)
  view.releaseRefresh()
  await settle()
  assert.equal(view.button.textContent, '刷新')
  assert.ok(!view.html().includes('进行中 10:00'))
})

test('HTML request tab pins pages, prevents double clicks, and recovers from expiry', async () => {
  const pages: RequestPageInput[] = []
  const view = await mountPreview('2026-12-07T13:00:00', async input => {
    pages.push(input)
    if (pages.length === 3) throw new Error('明细已过期，请重新加载首页')
    return { snapshotId: 'pinned', page: input.page, total: 101, requests: [{ sessionTitle: 'row-' + input.page }] }
  })
  assert.equal(pages.length, 0)
  view.click('data-usage-subview', 'requests')
  await settle()
  assert.equal(pages.length, 1)
  assert.ok(view.html().includes('row-1'))
  view.click('data-page-action', 'last')
  view.click('data-page-action', 'last')
  await settle()
  assert.deepEqual(pages.map(p => p.page), [1, 3])
  assert.equal(pages[1].snapshotId, 'pinned')
  assert.ok(view.html().includes('row-3'))
  view.emit('dashboard.updated')
  await settle()
  assert.equal(pages.length, 2)
  view.click('data-page-action', 'prev')
  await settle()
  assert.ok(view.html().includes('已过期'))
  view.click('data-page-action', 'reload')
  await settle()
  assert.equal(pages[3].snapshotId, undefined)
  assert.ok(view.html().includes('row-1'))
})

test('one HTML panel keeps the original command target and provides a request page', () => {
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const panels = manifest.contributes.panels
  assert.equal(panels.length, 1)
  assert.equal(panels[0].id, 'multi-model-usage')
  assert.equal(panels[0].ui, 'html')
  assert.equal(panels[0].entry, 'preview/index.html')
})

test('model and project use separate pages and pass their own keys to the worker', async () => {
  const pages: RequestPageInput[] = []
  const view = await mountPreview('2026-12-07T13:00:00', async input => {
    pages.push(input)
    return { snapshotId: 'id', page: 1, total: 1, textClipped: true, requests: [{ sessionTitle: 'sample' }] }
  })
  view.click('data-usage-open-model', 'example')
  await settle()
  assert.equal(pages[0].detailModel, 'example')
  assert.ok(view.html().includes('已缩短'))
  view.click('data-usage-back', '1')
  await settle()
  view.click('data-usage-open-project', 'unknown')
  await settle()
  assert.equal(pages[1].detailProject, 'unknown')
  assert.equal(pages[1].detailModel, undefined)
  assert.ok(view.html().includes('sample'))
})

test('opening requests during an unchanged background update still starts pagination', async () => {
  const view = await mountPreview('2026-12-07T13:00:00', async () => ({
    page: 1, snapshotId: 'page', total: 1, requests: [{ sessionTitle: 'loaded-after-update' }]
  }), true)
  view.emit('dashboard.updated')
  view.click('data-usage-subview', 'requests')
  view.releaseRefresh()
  await settle()
  assert.ok(view.html().includes('loaded-after-update'))
})

test('a stale page cannot replace the first page of a new filter', async () => {
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  const view = await mountPreview('2026-12-07T13:00:00', async input => {
    const range = input.filter?.range
    if (range === 'today') await delayed
    return { snapshotId: range, page: 1, total: 1, requests: [{ sessionTitle: 'result-' + range }] }
  })
  view.click('data-usage-subview', 'requests')
  view.emit('7dclick')
  await settle()
  release()
  await settle()
  assert.ok(view.html().includes('result-7d'))
  assert.ok(!view.html().includes('result-today'))
})

test('external dashboard button stays hidden by default and opens configured http/https URL only', async () => {
  const hiddenView = await mountPreview('2026-12-07T13:00:00')
  assert.equal(hiddenView.openWebButton.hidden, true)
  hiddenView.emit('open-webclick')
  await settle()
  assert.deepEqual(hiddenView.openedUrls, [])

  const blockedView = await mountPreview('2026-12-07T13:00:00', undefined, false, 'javascript:alert(1)')
  assert.equal(blockedView.openWebButton.hidden, true)

  const configuredView = await mountPreview('2026-12-07T13:00:00', undefined, false, 'http://127.0.0.1:9000/#usage')
  assert.equal(configuredView.openWebButton.hidden, false)
  configuredView.emit('open-webclick')
  await settle()
  assert.deepEqual(configuredView.openedUrls, ['http://127.0.0.1:9000/#usage'])
})

test('whats-new card shows once per version, opens release notes, and persists dismissal', async () => {
  const store = new Map<string, unknown>()
  const firstView = await mountPreview('2026-12-07T13:00:00', undefined, false, null, store)
  assert.equal(firstView.whatsNewCard.hidden, false)

  firstView.emit('btn-whats-new-notesclick')
  await settle()
  assert.deepEqual(firstView.openedUrls, ['https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.0'])

  firstView.emit('btn-whats-new-dismissclick')
  await settle()
  assert.equal(firstView.whatsNewCard.hidden, true)
  assert.equal(store.get('ui.whatsNewSeenVersion'), '0.2.0')

  const secondView = await mountPreview('2026-12-07T13:00:00', undefined, false, null, store)
  assert.equal(secondView.whatsNewCard.hidden, true)

  store.set('ui.whatsNewSeenVersion', '0.1.0')
  const upgradedView = await mountPreview('2026-12-07T13:00:00', undefined, false, null, store)
  assert.equal(upgradedView.whatsNewCard.hidden, false)
})

test('preview follows Orca host locale automatically and supports manual language toggle & settings sync', async () => {
  const store = new Map<string, unknown>()
  const settingsMap = new Map<string, unknown>([['language', 'auto']])
  const enView = await mountPreview('2026-12-13T10:30:00', undefined, false, null, store, {
    locale: 'en-US',
    settingsMap
  })
  assert.equal(enView.titleNode.textContent, 'Usage Insights')
  assert.equal(enView.langButton.textContent, '中文')
  assert.ok(enView.html().includes('Total Tokens'))
  assert.equal(store.get('ui.hostLocale'), 'en-US')

  // Clicking the header language button switches to Chinese and persists to plugin settings
  enView.emit('btn-usage-langclick')
  await settle()
  assert.equal(enView.titleNode.textContent, '用量洞察')
  assert.equal(enView.langButton.textContent, 'EN')
  assert.ok(enView.html().includes('总 Token'))
  assert.equal(settingsMap.get('language'), 'zh-CN')

  // Changing language back to auto in Settings restores English from window.orca.locale
  await enView.settings!.set('language', 'auto')
  await settle()
  assert.equal(enView.titleNode.textContent, 'Usage Insights')
  assert.ok(enView.html().includes('Total Tokens'))
})
