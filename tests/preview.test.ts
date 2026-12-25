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
  i18nOptions?: {
    locale?: string
    settingsMap?: Map<string, unknown>
    events?: UsageBatch['events']
    updateAvailable?: {
      currentVersion: string
      latestVersion: string
      releaseUrl: string
      updateCommand: string
      publishedAt: string | null
      checkedAtMs: number
    } | null
    clipboardWrites?: string[]
    runPluginUpdateHandler?: () => Promise<unknown>
  }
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
    events: i18nOptions?.events ?? [{
      id: 'test', dedupeKey: 'test', timestampMs: new Date('2026-12-07T12:00:00').getTime(),
      model: 'example', rawModel: 'example', source: 'codex', dataKind: 'detail', confidence: 'high',
      sessionId: 's', sessionTitle: null, projectName: null, projectPath: null, gitBranch: null,
      inputTokens: 417, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0,
      requestCount: 1, status: 'success', costKind: 'unpriced', costUsd: null
    }]
  }
  const timers = new Map<number, () => void>()
  const listeners = new Map<string, (ev?: unknown) => void>()
  const initialHiddenIds = new Set(['open-web', 'update-banner', 'update-banner-feedback', 'update-banner-cmd', 'whats-new-card', 'options', 'filters-count', 'usage-active-filters'])
  function element(id: string) {
    const classes = new Set<string>(id === 'btn-usage-reset' ? ['hidden'] : [])
    const attrs = new Map<string, string>()
    return {
      innerHTML: '',
      textContent: '',
      value: '',
      hidden: initialHiddenIds.has(id),
      classes,
      attrs,
      classList: {
        add(...names: string[]) { for (const n of names) classes.add(n) },
        remove(...names: string[]) { for (const n of names) classes.delete(n) },
        toggle(name: string, force?: boolean) {
          const next = force === undefined ? !classes.has(name) : Boolean(force)
          if (next) classes.add(name)
          else classes.delete(name)
          return next
        },
        contains(name: string) { return classes.has(name) }
      },
      getAttribute: (name: string) => attrs.has(name) ? attrs.get(name)! : id,
      setAttribute(name: string, value: string) { attrs.set(name, String(value)) },
      removeAttribute(name: string) { attrs.delete(name) },
      querySelector: () => null,
      addEventListener: (name: string, fn: (ev?: unknown) => void) => listeners.set(id + name, fn)
    }
  }
  const nodes = new Map<string, ReturnType<typeof element>>()
  function node(id: string) {
    if (!nodes.has(id)) nodes.set(id, element(id))
    return nodes.get(id)!
  }
  const document = {
    ...node('doc'), title: '', body: node('body'), documentElement: { clientWidth: 370, setAttribute() {} }, getElementById: node,
    querySelectorAll: (selector: string) => {
      if (selector === '[data-usage-range]') return [node('today'), node('week'), node('7d'), node('30d'), node('all')]
      if (selector === '[data-usage-scope]') return [node('coding')]
      return []
    }
  }
  const openedUrls: string[] = []
  let currentUpdateAvailable = i18nOptions?.updateAvailable ?? null
  const plugin = {
    on: (name: string, fn: () => void) => { listeners.set(name, fn); return { dispose: () => listeners.delete(name) } },
    async request(_name: string, input: InsightsRequest & { summaryOnly?: boolean }) {
      if (_name === 'getRequestPage') return pageHandler?.(input as RequestPageInput)
      if (_name === 'runPluginUpdate') return i18nOptions?.runPluginUpdateHandler?.()
      calls.push(input)
      if (input.action === 'refresh' || (delayUpdate && calls.length > 1)) await refresh
      return { ...buildInsights(batch, input, '', now, null, input.summaryOnly), externalDashboardUrl, updateAvailable: currentUpdateAvailable }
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
  const clipboardWrites = i18nOptions?.clipboardWrites
  const navigatorMock = clipboardWrites
    ? { clipboard: { writeText: async (text: string) => { clipboardWrites.push(text) } } }
    : undefined
  runInNewContext(bundle, {
    document,
    navigator: navigatorMock,
    window: { ...node('win'), orca: { locale: i18nOptions?.locale, plugin, shell, storage, settings } },
    Date: clock,
    setTimeout(fn: () => void, ms: number) { timers.set(now + ms, fn); return now + ms },
    clearTimeout(id: number) { timers.delete(id) }
  })
  await settle()
  return {
    html: () => node('usage-body').innerHTML,
    node,
    button: node('btn-usage-refresh'),
    langButton: node('btn-usage-lang'),
    titleNode: node('usage-title-text'),
    openWebButton: node('open-web'),
    updateBanner: node('update-banner'),
    whatsNewCard: node('whats-new-card'),
    whatsNewTitle: node('whats-new-title'),
    filterButton: node('filters'),
    filterCount: node('filters-count'),
    optionsDrawer: node('options'),
    activeFiltersBar: node('usage-active-filters'),
    resetButton: node('btn-usage-reset'),
    modelSearch: node('usage-model-search'),
    setUpdateAvailable(next: typeof currentUpdateAvailable) { currentUpdateAvailable = next },
    openedUrls, releaseRefresh, calls, timers, settings,
    emit: (event: string, payload?: unknown) => listeners.get(event)!(payload),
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
    },
    advanceMs(ms: number) {
      now += ms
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
  assert.deepEqual(firstView.openedUrls, ['https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.4'])

  firstView.emit('btn-whats-new-dismissclick')
  await settle()
  assert.equal(firstView.whatsNewCard.hidden, true)
  assert.equal(store.get('ui.whatsNewSeenVersion'), '0.2.4')

  const secondView = await mountPreview('2026-12-07T13:00:00', undefined, false, null, store)
  assert.equal(secondView.whatsNewCard.hidden, true)

  store.set('ui.whatsNewSeenVersion', '0.2.2')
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

test('filter toolbar keeps #open-web in header and organizes #options as a structured drawer', () => {
  const html = readFileSync(new URL('../preview/index.html', import.meta.url), 'utf8')
  const headerHtml = html.match(/<header>[\s\S]*?<\/header>/)?.[0] || ''
  const optionsHtml = html.match(/<div id="options"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/)?.[0] || ''
  assert.ok(headerHtml.includes('id="open-web"'), '#open-web should live in header')
  assert.ok(!optionsHtml.includes('id="open-web"'), '#open-web should not be mixed inside #options')
  assert.ok(html.includes('id="usage-active-filters"'))
  assert.ok(html.includes('id="filters-count"'))
  assert.ok(html.includes('id="filter-label-source"'))
  assert.ok(html.includes('id="filter-label-scope"'))
  assert.ok(html.includes('id="filter-label-model"'))
})

test('filter button badge, collapsed active chips bar, individual chip removal, clear-filters, and i18n work together', async () => {
  const view = await mountPreview('2026-12-07T13:00:00')
  assert.equal(view.optionsDrawer.hidden, true)
  assert.equal(view.filterCount.hidden, true)
  assert.equal(view.activeFiltersBar.hidden, true)
  assert.equal(view.filterButton.classList.contains('selected'), false)
  assert.equal(view.node('filters-label-base').textContent, '筛选')
  assert.equal(view.node('filters-label-hint').textContent, ' · 来源/场景/模型')

  // Switch range to 7d and expand filter drawer
  view.emit('7dclick')
  await settle()
  view.emit('filtersclick')
  assert.equal(view.optionsDrawer.hidden, false)
  assert.equal(view.filterButton.getAttribute('aria-expanded'), 'true')

  // Select source + scope + model query while drawer is expanded
  view.click('data-usage-src-pill', 'codex')
  await settle()
  view.emit('codingclick')
  await settle()
  view.modelSearch.value = 'claude'
  view.emit('usage-model-searchinput', { target: { value: 'claude' } })
  view.advanceMs(200)
  await settle()

  assert.equal(view.filterButton.classList.contains('selected'), true)
  assert.equal(view.filterCount.hidden, false)
  assert.equal(view.filterCount.textContent, '3')
  assert.equal(view.resetButton.classList.contains('hidden'), false)
  // Drawer is open, so collapsed active-chips bar stays hidden to avoid duplication
  assert.equal(view.activeFiltersBar.hidden, true)

  // Collapse drawer -> active chips strip appears with 3 removable chips + clear button
  view.emit('filtersclick')
  assert.equal(view.optionsDrawer.hidden, true)
  assert.equal(view.filterButton.getAttribute('aria-expanded'), 'false')
  assert.equal(view.activeFiltersBar.hidden, false)
  assert.ok(view.activeFiltersBar.innerHTML.includes('data-usage-remove-source="codex"'))
  assert.ok(view.activeFiltersBar.innerHTML.includes('data-usage-remove-scope="1"'))
  assert.ok(view.activeFiltersBar.innerHTML.includes('data-usage-remove-model="1"'))
  assert.ok(view.activeFiltersBar.innerHTML.includes('清空筛选'))

  // Language toggle re-renders drawer labels & active chips in English
  view.emit('btn-usage-langclick')
  await settle()
  assert.equal(view.node('filters-label-base').textContent, 'Filters')
  assert.equal(view.node('filters-label-hint').textContent, ' · Source/Scope/Model')
  assert.equal(view.node('filter-label-source').textContent, 'Source')
  assert.equal(view.node('filter-label-scope').textContent, 'Scope')
  assert.equal(view.node('filter-label-model').textContent, 'Model')
  assert.ok(view.activeFiltersBar.innerHTML.includes('Clear filters'))
  assert.ok(view.activeFiltersBar.innerHTML.includes('Coding'))

  // Remove model chip individually -> count drops to 2 and search input clears
  view.click('data-usage-remove-model', '1')
  await settle()
  assert.equal(view.modelSearch.value, '')
  assert.equal(view.filterCount.textContent, '2')
  assert.ok(!view.activeFiltersBar.innerHTML.includes('data-usage-remove-model'))

  // Click clear-filters -> clears source & scope while keeping 7d range
  view.click('data-usage-clear-filters', '1')
  await settle()
  assert.equal(view.filterCount.hidden, true)
  assert.equal(view.activeFiltersBar.hidden, true)
  assert.equal(view.filterButton.classList.contains('selected'), false)
  assert.equal(view.calls[view.calls.length - 1].filter?.range, '7d')
  assert.equal(view.calls[view.calls.length - 1].filter?.scope, 'all')
  assert.deepEqual([...(view.calls[view.calls.length - 1].filter?.sources || [])], [])
  assert.equal(view.resetButton.classList.contains('hidden'), false)

  // Full reset returns range to today and hides reset button
  view.emit('btn-usage-resetclick')
  await settle()
  assert.equal(view.calls[view.calls.length - 1].filter?.range, 'today')
  assert.equal(view.resetButton.classList.contains('hidden'), true)
})

test('status meta uses clear 已同步 wording instead of 共享 and heatmap adapts across all 5 ranges + multi-year', async () => {
  const mkEv = (id: string, iso: string, tokens: number, costUsd: number | null) => ({
    id, dedupeKey: id, timestampMs: new Date(iso).getTime(),
    model: 'gpt-5', rawModel: 'gpt-5', source: 'codex' as const, dataKind: 'detail' as const, confidence: 'high' as const,
    sessionId: 's1', sessionTitle: null, projectName: 'repo', projectPath: '/repo', gitBranch: 'main',
    inputTokens: tokens, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0,
    requestCount: 2, status: 'success' as const, costKind: (costUsd != null ? 'reported' : 'unpriced') as const, costUsd
  })

  // 1) Status label uses 已同步 (zh-CN) and Synced (en)
  const shortEvents = [
    mkEv('e1', '2026-12-24T10:00:00', 1200, 0.5),
    mkEv('e2', '2026-12-20T14:00:00', 800, 0.3),
    mkEv('e3', '2026-12-01T16:00:00', 500, 0.2)
  ]
  const view = await mountPreview('2026-12-24T19:30:00', undefined, false, null, undefined, { events: shortEvents })
  assert.ok(view.node('usage-scan-meta').textContent.startsWith('已同步 · '))
  assert.ok(!view.node('usage-scan-meta').textContent.includes('共享'))
  assert.ok(view.html().includes('data-chart-mode="heatmap"'))

  // 2) Switch to heatmap mode on today -> renders unified matrix-style 1x24 strip + summary
  view.click('data-chart-mode', 'heatmap')
  await settle()
  assert.ok(view.html().includes('hm-matrix-grid hm-today-grid'))
  assert.ok(view.html().includes('hm-matrix-row-lbl'))
  assert.ok(view.html().includes('hm-summary'))
  assert.ok(view.html().includes('合计 1.2K'))
  assert.ok(view.html().includes('峰值 10:00 (1.2K)'))
  assert.ok(view.html().includes('今日 24 小时热力图'))
  assert.ok(view.html().includes('data-hm-metric="cost"'))

  // Switch metric to cost -> summary switches to cost total & peak
  view.click('data-hm-metric', 'cost')
  await settle()
  assert.ok(view.html().includes('data-hm-metric="cost" aria-pressed="true"'))
  assert.ok(view.html().includes('合计 ~$0.50'))

  // 3) Switch range to 7d -> renders daily x 24h matrix + summary
  view.emit('7dclick')
  await settle()
  assert.ok(view.html().includes('hm-matrix-grid'))
  assert.ok(view.html().includes('hm-summary'))
  assert.ok(view.html().includes('近 7 天每日 × 24h 热力图'))

  // 4) Switch range to 30d -> renders 7-column full-width monthly calendar with soft tile legend
  view.emit('30dclick')
  await settle()
  assert.ok(view.html().includes('hm-month-grid'))
  assert.ok(view.html().includes('hm-legend is-tile-scale'))
  assert.ok(view.html().includes('data-hm-sub="schedule"'))

  // Click a calendar day -> opens inline 24h drill-down
  view.click('data-usage-date', '2026-12-24')
  await settle()
  assert.ok(view.html().includes('hourly-panel'))
  assert.ok(view.html().includes('hm-hourly-inline'))

  // Toggle to weekday x 24h schedule
  view.click('data-hm-sub', 'schedule')
  await settle()
  assert.ok(view.html().includes('hm-matrix-grid-weekday'))
  assert.ok(view.html().includes('作息热力图'))

  // Toggle back to calendar; short history (<=42d) on "all" still uses 7-column full-width calendar
  view.click('data-hm-sub', 'calendar')
  view.emit('allclick')
  await settle()
  assert.ok(view.html().includes('hm-month-grid'))

  // 5) Medium history (43..180d) on "all" renders 26-week contribution wall
  const medEvents = [
    mkEv('m1', '2026-09-15T10:00:00', 1000, 0.4),
    mkEv('m2', '2026-12-24T10:00:00', 2000, 0.8)
  ]
  const medView = await mountPreview('2026-12-24T19:30:00', undefined, false, null, undefined, { events: medEvents })
  medView.click('data-chart-mode', 'heatmap')
  medView.emit('allclick')
  await settle()
  assert.ok(medView.html().includes('--hm-weeks:26'))
  assert.ok(!medView.html().includes('data-hm-year='))

  // 6) Multi-year history (>371d) on "all" renders 53-week wall with year switcher
  const multiYearEvents = [
    mkEv('y1', '2025-06-10T10:00:00', 900, 0.3),
    mkEv('y2', '2026-12-24T10:00:00', 2500, 0.9)
  ]
  const multiView = await mountPreview('2026-12-24T19:30:00', undefined, false, null, undefined, { events: multiYearEvents })
  multiView.click('data-chart-mode', 'heatmap')
  multiView.emit('allclick')
  await settle()
  assert.ok(multiView.html().includes('--hm-weeks:53'))
  assert.ok(multiView.html().includes('data-hm-year="rolling"'))
  assert.ok(multiView.html().includes('data-hm-year="2025"'))
  assert.ok(multiView.html().includes('data-hm-year="2026"'))

  // Switch year to 2025
  multiView.click('data-hm-year', '2025')
  await settle()
  assert.ok(multiView.html().includes('data-hm-year="2025" aria-pressed="true"'))
  assert.ok(multiView.html().includes('data-usage-date="2025-06-10"'))
})

test('update banner stays hidden without updateAvailable, renders bilingual actions, copies command, and persists per-version dismissal', async () => {
  // 0) Zero outbound network calls in sidebar bundle
  assert.equal(/\bfetch\s*\(|\/api\//.test(bundle), false)

  // 1) Hidden when updateAvailable is null
  const store = new Map<string, unknown>()
  const hiddenView = await mountPreview('2026-12-25T10:00:00', undefined, false, null, store)
  assert.equal(hiddenView.updateBanner.hidden, true)

  // 2) Visible when updateAvailable is provided by worker
  const update025 = {
    currentVersion: '0.2.4',
    latestVersion: '0.2.5',
    releaseUrl: 'https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.5',
    updateCommand: 'orca plugin update eleanore2018.multi-model-usage',
    publishedAt: '2026-12-26T00:00:00Z',
    checkedAtMs: Date.now()
  }
  const clipboardWrites: string[] = []
  const view = await mountPreview('2026-12-25T10:00:00', undefined, false, null, store, {
    locale: 'zh-CN',
    updateAvailable: update025,
    clipboardWrites
  })
  assert.equal(view.updateBanner.hidden, false)
  assert.equal(view.node('update-banner-badge').textContent, '↑ v0.2.5')
  assert.equal(view.node('update-banner-title').textContent, '发现新版本 v0.2.5')
  assert.equal(view.node('update-banner-sub').textContent, '当前 v0.2.4')
  assert.equal(view.node('btn-update-now').textContent, '立即更新')
  assert.equal(view.node('btn-update-copy').textContent, '复制命令')
  assert.equal(view.node('btn-update-notes').textContent, '发行说明 ↗')
  assert.equal(view.node('update-banner-feedback').hidden, true)

  // Language toggle updates banner text to English
  view.emit('btn-usage-langclick')
  await settle()
  assert.equal(view.node('update-banner-title').textContent, 'Update available: v0.2.5')
  assert.equal(view.node('update-banner-sub').textContent, 'current v0.2.4')
  assert.equal(view.node('btn-update-now').textContent, 'Update now')
  assert.equal(view.node('btn-update-copy').textContent, 'Copy command')
  assert.equal(view.node('btn-update-notes').textContent, 'Release Notes ↗')

  // Copy command writes to clipboard and reverts after 2 seconds
  view.emit('btn-update-copyclick')
  await settle()
  assert.deepEqual(clipboardWrites, ['orca plugin update eleanore2018.multi-model-usage'])
  assert.equal(view.node('btn-update-copy').textContent, 'Copied ✓')
  assert.equal(view.node('btn-update-copy').classList.contains('is-copied'), true)
  view.advanceMs(2000)
  assert.equal(view.node('btn-update-copy').textContent, 'Copy command')
  assert.equal(view.node('btn-update-copy').classList.contains('is-copied'), false)

  // Release Notes opens validated external release URL
  view.emit('btn-update-notesclick')
  await settle()
  assert.deepEqual(view.openedUrls, ['https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.5'])

  // Turning checkUpdates off in worker hides banner on dashboard.updated
  view.setUpdateAvailable(null)
  view.emit('dashboard.updated')
  await settle()
  assert.equal(view.updateBanner.hidden, true)

  // Re-enabling shows banner again; dismissing persists ui.dismissedUpdateVersion
  view.setUpdateAvailable(update025)
  view.emit('dashboard.updated')
  await settle()
  assert.equal(view.updateBanner.hidden, false)
  view.emit('btn-update-closeclick')
  await settle()
  assert.equal(view.updateBanner.hidden, true)
  assert.equal(store.get('ui.dismissedUpdateVersion'), '0.2.5')

  // Remounting with same version stays dismissed; newer version re-surfaces
  const dismissedAgain = await mountPreview('2026-12-25T10:05:00', undefined, false, null, store, {
    locale: 'zh-CN',
    updateAvailable: update025
  })
  assert.equal(dismissedAgain.updateBanner.hidden, true)

  const newerView = await mountPreview('2026-12-25T10:10:00', undefined, false, null, store, {
    locale: 'zh-CN',
    updateAvailable: {
      ...update025,
      latestVersion: '0.2.6',
      releaseUrl: 'https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.6'
    }
  })
  assert.equal(newerView.updateBanner.hidden, false)
  assert.equal(newerView.node('update-banner-badge').textContent, '↑ v0.2.6')
})

test('one-click update button runs worker update and falls back to --approve command copy when approval is required', async () => {
  const update025 = {
    currentVersion: '0.2.4',
    latestVersion: '0.2.5',
    releaseUrl: 'https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.5',
    updateCommand: 'orca plugin update eleanore2018.multi-model-usage',
    publishedAt: '2026-12-26T00:00:00Z',
    checkedAtMs: Date.now()
  }

  // 1) Approval required -> expands feedback box with exact --approve command and Copy button copies it
  const clipboardWrites: string[] = []
  const approvalView = await mountPreview('2026-12-25T10:00:00', undefined, false, null, new Map(), {
    locale: 'zh-CN',
    updateAvailable: update025,
    clipboardWrites,
    runPluginUpdateHandler: async () => ({
      status: 'approval-required',
      command: 'orca plugin update eleanore2018.multi-model-usage --approve ap1-xyz',
      message: 'Approval required'
    })
  })
  approvalView.emit('btn-update-nowclick')
  await settle()
  assert.equal(approvalView.node('update-banner-feedback').hidden, false)
  assert.equal(approvalView.node('update-banner-cmd').hidden, false)
  assert.equal(approvalView.node('update-banner-cmd').textContent, 'orca plugin update eleanore2018.multi-model-usage --approve ap1-xyz')
  approvalView.emit('btn-update-copyclick')
  await settle()
  assert.deepEqual(clipboardWrites, ['orca plugin update eleanore2018.multi-model-usage --approve ap1-xyz'])

  // 2) Successful update -> marks button Updated and shows success status even if updateAvailable clears
  const okView = await mountPreview('2026-12-25T10:00:00', undefined, false, null, new Map(), {
    locale: 'en-US',
    updateAvailable: update025,
    runPluginUpdateHandler: async () => ({
      status: 'updated',
      updatedVersion: '0.2.5',
      message: 'Updated to v0.2.5.'
    })
  })
  okView.emit('btn-update-nowclick')
  await settle()
  assert.equal(okView.node('btn-update-now').textContent, 'Updated ✓')
  assert.equal(okView.node('update-banner-feedback').hidden, false)
  assert.ok(okView.node('update-banner-feedback-msg').textContent.includes('v0.2.5'))
  okView.setUpdateAvailable(null)
  okView.emit('dashboard.updated')
  await settle()
  assert.equal(okView.updateBanner.hidden, false)

  // 3) Worker disconnect during self-update restart -> treated gracefully as reloading
  const reloadView = await mountPreview('2026-12-25T10:00:00', undefined, false, null, new Map(), {
    locale: 'zh-CN',
    updateAvailable: update025,
    runPluginUpdateHandler: async () => {
      throw new Error('worker connection closed during restart')
    }
  })
  reloadView.emit('btn-update-nowclick')
  await settle()
  assert.equal(reloadView.node('btn-update-now').textContent, '已更新 ✓')
  assert.ok(reloadView.node('update-banner-feedback-msg').textContent.includes('重启生效'))
})
