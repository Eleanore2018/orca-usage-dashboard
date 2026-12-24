// 本机共享扫描预处理。保留来源费用，只读可选本地价格配置与 CC Switch 价格表，避免扫描端之间重复维护回填规则。
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { dedupeUsageEvents } from './aggregate.ts'
import type { SourceScanConfig, AllSourcesResult } from './sources/index.ts'
import { scanLedger } from './usage-ledger.ts'
import type { UsageEvent, AgentSource } from './protocol.ts'
import { costFromPrice, type ModelPricePerM as Price } from './pricing.ts'
import { defaultPricingFile, loadLocalConfig } from './local-config.ts'

// 通用别名映射到基准型号；额外私有/自定义别名可在 ~/.config/multi-model-usage/pricing.json 的 aliases 字段配置。
const DEFAULT_MODEL_ALIASES: Record<string, string> = {
  'codex-auto-review': 'gpt-5-codex'
}
const MODEL_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|max|tiered|preview|latest)$/i
const DATE_VERSION_SUFFIX_RE = /(?:-\d{4}-\d{2}-\d{2}|-\d{6,8}|-\d{4})$/
const VERSION_HYPHEN_RE = /(?<=\d)-(?=\d(?:-|$))/g

/** 归一化模型名用于覆盖价匹配：去日期/版本后缀并统一版本号连字符与小数点（如 v4-1 -> v4.1）。 */
function normalizeLookupKey(model: string): string {
  return model.trim().toLowerCase().replace(DATE_VERSION_SUFFIX_RE, '').replace(VERSION_HYPHEN_RE, '.')
}

/** 缺项和空文本均不代表免费。只接受明确提供的数值。 */
function readPrice(value: unknown): number {
  return value == null || String(value).trim() === '' ? NaN : Number(value)
}

/** 解析单条自定义报价对象（支持 USD/CNY 折算与 cache_read/cached、cache_write/cacheWrite 字段别名）。 */
function parseCustomPrice(pr: Record<string, unknown>): Price | null {
  const rawInput = readPrice(pr.input)
  const rawOutput = readPrice(pr.output)
  if (!Number.isFinite(rawInput) || !Number.isFinite(rawOutput) || rawInput < 0 || rawOutput < 0) return null
  const currency = String(pr.currency || 'USD').trim().toUpperCase()
  const rateRaw = readPrice(pr.usd_rate ?? pr.usdRate)
  const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : (currency === 'CNY' ? 7 : 1)
  const cachedRaw = readPrice(pr.cached ?? pr.cache_read ?? pr.cacheRead)
  const cacheWriteRaw = readPrice(pr.cacheWrite ?? pr.cache_write)
  return {
    input: rawInput / rate,
    output: rawOutput / rate,
    cached: (Number.isFinite(cachedRaw) && cachedRaw >= 0 ? cachedRaw : rawInput) / rate,
    cacheWrite: (Number.isFinite(cacheWriteRaw) && cacheWriteRaw >= 0 ? cacheWriteRaw : rawInput) / rate
  }
}

function recordPriceKeys(map: Map<string, Price>, candidates: unknown[], price: Price): void {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue
    const tail = candidate.includes('/') ? candidate.slice(candidate.lastIndexOf('/') + 1) : candidate
    const exact = tail.trim().toLowerCase()
    if (exact) map.set(exact, price)
    const norm = normalizeLookupKey(exact)
    if (norm) map.set(norm, price)
  }
}

/** 从单个自定义价格 JSON 文件加载覆盖价与可选别名：兼容直接字典 `{ "model": { input, output, ... } }`、
 * `{ "prices": { ... }, "aliases": { ... } }` 与注册表结构 `{ "models": { key: { model, catalog_id, pricing_per_m: { ... } } } }`。 */
function mergePricingFile(map: Map<string, Price>, aliases: Map<string, string>, filePath: string): void {
  if (!fs.existsSync(filePath)) return
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const doc = parsed as Record<string, unknown>
    if (doc.aliases && typeof doc.aliases === 'object' && !Array.isArray(doc.aliases)) {
      for (const [fromRaw, toRaw] of Object.entries(doc.aliases as Record<string, unknown>)) {
        if (typeof toRaw !== 'string') continue
        const from = fromRaw.trim().toLowerCase()
        const to = toRaw.trim().toLowerCase()
        if (from && to) aliases.set(from, to)
      }
    }
    const container =
      doc.models && typeof doc.models === 'object' && !Array.isArray(doc.models)
        ? (doc.models as Record<string, unknown>)
        : doc.prices && typeof doc.prices === 'object' && !Array.isArray(doc.prices)
          ? (doc.prices as Record<string, unknown>)
          : doc
    for (const [entryKey, rawSpec] of Object.entries(container)) {
      if (entryKey === 'aliases' || entryKey === 'models' || entryKey === 'prices') continue
      if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) continue
      const spec = rawSpec as Record<string, unknown>
      const nestedPricing =
        spec.pricing_per_m && typeof spec.pricing_per_m === 'object' && !Array.isArray(spec.pricing_per_m)
          ? (spec.pricing_per_m as Record<string, unknown>)
          : null
      const price = parseCustomPrice(nestedPricing ?? spec)
      if (!price) continue
      const candidates = nestedPricing
        ? [spec.catalog_id, spec.model]
        : [entryKey, spec.catalog_id, spec.model]
      recordPriceKeys(map, candidates, price)
    }
  } catch {
    // 单个自定义价格文件不可读或格式损坏时忽略，不影响其余价格源。
  }
}

/**
 * 读取本机可选自定义价格文件：默认 ~/.config/multi-model-usage/pricing.json，
 * 以及 ~/.config/multi-model-usage/config.json 中声明的额外 pricingFiles（支持 CNY 按 usd_rate 折算 USD）。
 * 优先级高于 CC Switch 默认表，使自定义中转或通道报价在全站 USD 汇总中保持同口径。
 */
function loadCustomPricingOverrides(homeDir: string): { prices: Map<string, Price>; aliases: Map<string, string> } {
  const prices = new Map<string, Price>()
  const aliases = new Map<string, string>(Object.entries(DEFAULT_MODEL_ALIASES))
  const cfg = loadLocalConfig(homeDir)
  const files = [defaultPricingFile(homeDir), ...cfg.pricingFiles]
  const seen = new Set<string>()
  for (const file of files) {
    const resolved = path.resolve(file)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    mergePricingFile(prices, aliases, resolved)
  }
  return { prices, aliases }
}

/**
 * 只读加载本机 CC Switch 的 model_pricing 表（USD / 1M Token），实现未来新模型单价免改代码自动同步。
 * 数据库不存在、缺表或遇锁时静默返回空 Map，自动退回 orca-usage-dashboard/src/pricing.ts 兜底规则。
 */
function loadCcSwitchPricingMap(homeDir: string): Map<string, Price> {
  const map = new Map<string, Price>()
  const dbPath = path.join(homeDir, '.cc-switch', 'cc-switch.db')
  if (!fs.existsSync(dbPath)) return map

  let db = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'model_pricing'").get()
    if (!tbl) return map
    const rows = db
      .prepare(
        'SELECT model_id, input_cost_per_million, output_cost_per_million, cache_read_cost_per_million, cache_creation_cost_per_million FROM model_pricing'
      )
      .all()
    for (const r of rows) {
      const id = String(r.model_id || '').trim().toLowerCase()
      if (!id) continue
      const input = readPrice(r.input_cost_per_million)
      const output = readPrice(r.output_cost_per_million)
      const cachedRaw = readPrice(r.cache_read_cost_per_million)
      const cacheWriteRaw = readPrice(r.cache_creation_cost_per_million)
      if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) continue
      const cached = Number.isFinite(cachedRaw) && cachedRaw >= 0 ? cachedRaw : input
      const cacheWrite = Number.isFinite(cacheWriteRaw) && cacheWriteRaw > 0 ? cacheWriteRaw : input
      map.set(id, { input, output, cached, cacheWrite })
    }
  } catch (_err) {
    return new Map()
  } finally {
    if (db) {
      try {
        db.close()
      } catch (_e) {}
    }
  }
  return map
}

/** 只对已知别名与推理档位尝试价格回退。 */
function lookupCustomPrice(pricingMap: Map<string, Price>, aliases: Map<string, string>, model: string | null) {
  if (!model || !pricingMap || pricingMap.size === 0) return null
  const lower = String(model).trim().toLowerCase()
  if (!lower || lower === 'unknown') return null

  const exact = pricingMap.get(lower)
  if (exact) return exact

  const normalized = normalizeLookupKey(lower)
  if (normalized && pricingMap.has(normalized)) return pricingMap.get(normalized)!

  const alias = aliases.get(lower) ?? (normalized ? aliases.get(normalized) : undefined)
  if (alias) {
    if (pricingMap.has(alias)) return pricingMap.get(alias)!
    const normAlias = normalizeLookupKey(alias)
    if (normAlias && pricingMap.has(normAlias)) return pricingMap.get(normAlias)!
  }

  // 循环剥离末尾推理强度 / 档位后缀（如 gemini-2.5-pro-high -> gemini-2.5-pro、claude-opus-4-5-high -> claude-opus-4-5）
  let cur = lower
  for (let i = 0; i < 4; i++) {
    const next = cur.replace(MODEL_SUFFIX_RE, '')
    if (next === cur || !next) break
    cur = next
    if (pricingMap.has(cur)) return pricingMap.get(cur)
    const normCur = normalizeLookupKey(cur)
    if (normCur && pricingMap.has(normCur)) return pricingMap.get(normCur)!
    const curAlias = aliases.get(cur) ?? (normCur ? aliases.get(normCur) : undefined)
    if (curAlias && pricingMap.has(curAlias)) return pricingMap.get(curAlias)!
  }
  return null
}

/**
 * 1) 对同会话内具有唯一明确模型的空占位回合自动回填模型名；
 * 2) 按「本地自定义价格 > CC Switch model_pricing」补齐未显式上报的等价参考费用（不覆盖上游 reported 费用）。
 */
function enrichUsageEvents(events: UsageEvent[], homeDir: string): UsageEvent[] {
  const pricingMap = loadCcSwitchPricingMap(homeDir)
  const custom = loadCustomPricingOverrides(homeDir)
  for (const [k, v] of custom.prices) {
    pricingMap.set(k, v)
  }

  // 统计每个 (source, sessionId) 下的已知具名模型集合
  const sessionModels = new Map<string, Set<string>>()
  for (const ev of events) {
    if (!ev.sessionId || !ev.model || ev.model === 'unknown') continue
    const key = ev.source + ':' + ev.sessionId
    let set = sessionModels.get(key)
    if (!set) {
      set = new Set<string>()
      sessionModels.set(key, set)
    }
    set.add(ev.model)
  }

  return events.map((ev) => {
    let nextEv = ev
    if ((!nextEv.model || nextEv.model === 'unknown') && nextEv.sessionId) {
      const known = sessionModels.get(nextEv.source + ':' + nextEv.sessionId)
      if (known && known.size === 1) {
        const inferred = known.values().next().value!
        nextEv = { ...nextEv, model: inferred, confidence: 'low' }
      }
    }
    if (nextEv.costUsd == null && pricingMap.size > 0) {
      const price = lookupCustomPrice(pricingMap, custom.aliases, nextEv.model)
      if (price) {
        const usd = costFromPrice(price, nextEv)
        if (usd != null) {
          nextEv = { ...nextEv, costUsd: usd, costKind: 'estimated' }
        }
      }
    }
    return nextEv
  })
}

/** 单次扫描同时确定来源计数、模型归属和费用。所有读者使用同一份去重后的事件。 */
export function scanUsage(homeDir: string, config: SourceScanConfig = {}): AllSourcesResult {
  const scanned = scanLedger(homeDir, config)
  const { events, duplicatesBySource } = dedupeUsageEvents(scanned.events)
  const counts = new Map<AgentSource, number>()
  for (const event of events) counts.set(event.source, (counts.get(event.source) ?? 0) + 1)
  const statuses = scanned.statuses.map(status => {
    const duplicateCount = Math.max(status.duplicateCount, duplicatesBySource[status.source] ?? 0)
    return { ...status, duplicateCount, eventCount: counts.get(status.source) ?? 0 }
  })
  return { events: events.length ? enrichUsageEvents(events, homeDir) : events, statuses }
}
