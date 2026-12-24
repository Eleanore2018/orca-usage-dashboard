// 模型名规范化与内部价格表：价格按 USD / 1M Token 计。
// 约束：仅内置公开主流模型族参考价；私有/中转/自定义模型通过 ~/.config/multi-model-usage/pricing.json 覆盖；
// 无法匹配明确价格规则时返回 null（未计价），绝不虚构费用；价格调整只改本文件或本地 pricing.json，不动聚合代码。

export interface TokenBreakdown {
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export interface ModelPricePerM {
  input: number
  cached: number
  cacheWrite: number
  output: number
}

// 匹配顺序即优先级：先匹配更具体的公开细分型号，再落到家族兜底规则。
const MODEL_PRICING: Array<{ pattern: RegExp; price: ModelPricePerM }> = [
  { pattern: /claude[-_ ]?opus[-_ ]?4[-_ .]*[5-9]/i, price: { input: 5, cached: 0.5, cacheWrite: 6.25, output: 25 } },
  { pattern: /claude[-_ ]?opus[-_ ]?4/i, price: { input: 15, cached: 1.5, cacheWrite: 18.75, output: 75 } },
  { pattern: /claude[-_ ]?sonnet[-_ ]?4|claude[-_ ]?3[.-]7[-_ ]?sonnet|claude[-_ ]?3[.-]5[-_ ]?sonnet/i, price: { input: 3, cached: 0.3, cacheWrite: 3.75, output: 15 } },
  { pattern: /claude[-_ ]?haiku[-_ ]?4|claude[-_ ]?3[.-]5[-_ ]?haiku/i, price: { input: 0.8, cached: 0.08, cacheWrite: 1, output: 4 } },
  { pattern: /gpt[-_ ]?5[.-]?mini|o4[-_ ]?mini|o3[-_ ]?mini/i, price: { input: 0.25, cached: 0.025, cacheWrite: 0.25, output: 2 } },
  { pattern: /gpt[-_ ]?5|codex/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },
  { pattern: /gpt[-_ ]?4o[-_ ]?mini/i, price: { input: 0.15, cached: 0.075, cacheWrite: 0.15, output: 0.6 } },
  { pattern: /gpt[-_ ]?4o|gpt[-_ ]?4\.1/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /o3\b|o1\b/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /gemini[-_ ]?(2\.5|3)[-_ .]*(flash|lite)/i, price: { input: 0.3, cached: 0.03, cacheWrite: 0.3, output: 2.5 } },
  { pattern: /gemini[-_ ]?(2\.5|3)/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },
  { pattern: /deepseek[-_ ]*v?4[._-]1[-_ ]*flash/i, price: { input: 0.2, cached: 0.01, cacheWrite: 0.2, output: 0.5 } },
  { pattern: /deepseek[-_ ]*v?4/i, price: { input: 0.3, cached: 0.006, cacheWrite: 0.3, output: 1.2 } },
  { pattern: /deepseek/i, price: { input: 0.27, cached: 0.07, cacheWrite: 0.27, output: 1.1 } },
  { pattern: /qwen[-_ ]*4[-_ ]*max/i, price: { input: 1.5, cached: 0.01, cacheWrite: 1.5, output: 4.28 } },
  { pattern: /qwen/i, price: { input: 0.4, cached: 0.08, cacheWrite: 0.4, output: 1.6 } }
]

// 已知供应商/路由前缀白名单（小写比较）：只剥离名单内的前缀段，未知前缀保留在展示名中，避免误删用户命名空间。
const KNOWN_MODEL_PREFIXES = new Set([
  'openai',
  'anthropic',
  'google',
  'vertex',
  'azure',
  'bedrock',
  'deepseek',
  'qwen',
  'alibaba',
  'dashscope',
  'openrouter',
  'relay',
  'antigravity',
  'gemini',
  'xai',
  'groq',
  'mistral',
  'ollama',
  'lmstudio',
  'together',
  'fireworks',
  'moonshot',
  'zhipu'
])

// CC Switch 本地路由生成的动态前缀（如 ccs-p9e7646/gpt-5），本质为网关通道标识而非独立模型。
const CCS_ROUTE_PREFIX_RE = /^ccs-[a-z0-9_-]+$/i
const PLACEHOLDER_MODEL_RE = /^model_placeholder_[a-z0-9_]+$/i

/**
 * 展示用模型名规范化：只剥离白名单内的供应商/路由前缀与 CC Switch 路由前缀（大小写不敏感）、
 * :latest/:free/:beta 标签、@版本包装和日期后缀，避免把不同模型错误合并；未知路径前缀原样保留。
 * 原始名由调用方保留在事件 rawModel 中；空名与内部占位枚举统一归到 unknown 展示组。
 */
export function normalizeModelName(raw: string | null | undefined): string {
  let m = String(raw ?? '').trim()
  if (!m || m === '<synthetic>' || m === 'unknown' || PLACEHOLDER_MODEL_RE.test(m)) return 'unknown'
  m = m
    .replace(/\[\d+[km]\]$/i, '')
    .replace(/:(free|beta|latest)$/i, '')
    .replace(/@[a-z0-9-]+$/i, '')
  if (m.includes('/')) {
    const parts = m.split('/').filter(Boolean)
    let start = 0
    while (
      start < parts.length - 1 &&
      (KNOWN_MODEL_PREFIXES.has(parts[start].toLowerCase()) || CCS_ROUTE_PREFIX_RE.test(parts[start]))
    ) {
      start += 1
    }
    m = parts.slice(start).join('/')
  }
  m = m.replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-20\d{6}$/, '')
  return m || 'unknown'
}

/**
 * 按内部价格表估算费用（USD）。inputTokens 已含缓存读取部分，这里按未缓存输入计价避免重复计费；
 * 推理 Token 按输出价计费。无匹配规则或模型为空时返回 null，表示未计价。
 */
export function estimateCostUsd(model: string | null | undefined, tokens: TokenBreakdown): number | null {
  if (!model) return null
  const matched = MODEL_PRICING.find((p) => p.pattern.test(model))
  if (!matched) return null
  return costFromPrice(matched.price, tokens)
}

/** 本机价格和内置价格共用同一缓存与推理计费公式。 */
export function costFromPrice(price: ModelPricePerM, tokens: TokenBreakdown): number | null {
  const uncachedInput = Math.max(0, tokens.inputTokens - tokens.cachedInputTokens)
  const usd =
    (uncachedInput * price.input +
      Math.max(0, tokens.cachedInputTokens) * price.cached +
      Math.max(0, tokens.cacheWriteTokens) * price.cacheWrite +
      (Math.max(0, tokens.outputTokens) + Math.max(0, tokens.reasoningTokens)) * price.output) /
    1_000_000
  return Number.isFinite(usd) ? usd : null
}
