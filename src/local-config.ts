// 可选本地配置加载器：从 ~/.config/multi-model-usage/config.json（或 ORCA_USAGE_CONFIG）
// 读取可选外部看板链接、自定义价格文件及 OpenCode 路由覆盖路径。
// 约束：只读、缺省静默返回空配置，不要求存在；外部链接仅接受 http/https 协议。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface LocalUsageConfig {
  externalDashboardUrl: string | null
  pricingFiles: string[]
  opencodeRoutingLogPath: string | null
  opencodeRoutingConfigPath: string | null
}

const EMPTY_CONFIG: LocalUsageConfig = {
  externalDashboardUrl: null,
  pricingFiles: [],
  opencodeRoutingLogPath: null,
  opencodeRoutingConfigPath: null
}

const MAX_CONFIG_BYTES = 256 * 1024

/** 仅允许 http/https 协议的外部链接，阻止 javascript:/file: 等非网页协议。 */
export function sanitizeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.href
  } catch {
    return null
  }
}

/** 展开路径前导 ~/（相对于指定 homeDir，保证测试隔离目录不越界读取真实主目录）。 */
export function expandHomePath(raw: unknown, homeDir: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2))
  }
  return trimmed
}

/**
 * 解析本地配置目录：当 homeDir 为当前用户真实主目录时尊重 XDG_CONFIG_HOME / APPDATA；
 * 测试或显式传入隔离 homeDir 时严格锚定在该 homeDir 下，避免误读宿主配置。
 */
export function localConfigDir(homeDir: string): string {
  const isRealHome = path.resolve(homeDir) === path.resolve(os.homedir())
  if (isRealHome) {
    const xdg = (process.env.XDG_CONFIG_HOME ?? '').trim()
    if (xdg) return path.join(xdg, 'multi-model-usage')
    if (process.platform === 'win32') {
      const appData = (process.env.APPDATA ?? '').trim() || path.join(homeDir, 'AppData', 'Roaming')
      return path.join(appData, 'multi-model-usage')
    }
  } else if (process.platform === 'win32') {
    return path.join(homeDir, 'AppData', 'Roaming', 'multi-model-usage')
  }
  return path.join(homeDir, '.config', 'multi-model-usage')
}

export function defaultConfigFile(homeDir: string): string {
  const isRealHome = path.resolve(homeDir) === path.resolve(os.homedir())
  if (isRealHome) {
    const override = (process.env.ORCA_USAGE_CONFIG ?? '').trim()
    if (override) return expandHomePath(override, homeDir) ?? override
  }
  return path.join(localConfigDir(homeDir), 'config.json')
}

export function defaultPricingFile(homeDir: string): string {
  return path.join(localConfigDir(homeDir), 'pricing.json')
}

/** 只读加载可选本地配置；文件缺失、超限或格式无效时静默返回空默认值。 */
export function loadLocalConfig(homeDir: string): LocalUsageConfig {
  const file = defaultConfigFile(homeDir)
  let rawText: string
  try {
    const st = fs.statSync(file)
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CONFIG_BYTES) return EMPTY_CONFIG
    rawText = fs.readFileSync(file, 'utf8')
  } catch {
    return EMPTY_CONFIG
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return EMPTY_CONFIG
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY_CONFIG
  const doc = parsed as Record<string, unknown>

  const pricingFiles: string[] = []
  if (Array.isArray(doc.pricingFiles)) {
    for (const item of doc.pricingFiles) {
      const resolved = expandHomePath(item, homeDir)
      if (resolved && !pricingFiles.includes(resolved)) pricingFiles.push(resolved)
    }
  } else if (typeof doc.pricingFile === 'string') {
    const resolved = expandHomePath(doc.pricingFile, homeDir)
    if (resolved) pricingFiles.push(resolved)
  }

  const oc = doc.opencode && typeof doc.opencode === 'object' && !Array.isArray(doc.opencode)
    ? (doc.opencode as Record<string, unknown>)
    : null

  return {
    externalDashboardUrl: sanitizeExternalUrl(doc.externalDashboardUrl),
    pricingFiles,
    opencodeRoutingLogPath: expandHomePath(oc?.routingLogPath, homeDir),
    opencodeRoutingConfigPath: expandHomePath(oc?.routingConfigPath, homeDir)
  }
}
