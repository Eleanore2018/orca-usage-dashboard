// 来源扫描编排：按固定 AgentSource 顺序独立调用各适配器，单来源失败只影响自身状态；
// 事件按时间戳升序返回，状态按 SOURCE_LABELS 键序返回。Token 口径与去重优先级由适配器与聚合层保证。
import { SOURCE_LABELS, type AgentSource, type SourceStatus, type UsageEvent } from '../protocol.ts'
import { failedResult, type ScanOptions, type SourceScanResult } from './common.ts'
import { scan as scanAntigravity } from './antigravity.ts'
import { scan as scanClaude } from './claude.ts'
import { scan as scanCodex } from './codex.ts'
import { scan as scanOpencode } from './opencode.ts'
import { scan as scanGemini } from './gemini.ts'
import { scan as scanPi } from './pi.ts'

export type { ScanOptions, SourceScanResult } from './common.ts'

export interface SourceScanConfig extends ScanOptions {
  /** 缺省视为全部启用；显式 false 的来源不扫描，状态记为 missing。 */
  enabledSources?: Partial<Record<AgentSource, boolean>>
}

export interface AllSourcesResult {
  events: UsageEvent[]
  statuses: SourceStatus[]
}

const SCANNERS: Record<AgentSource, (homeDir: string, options: ScanOptions) => SourceScanResult> = {
  antigravity: scanAntigravity,
  claude: scanClaude,
  codex: scanCodex,
  opencode: scanOpencode,
  gemini: scanGemini,
  pi: scanPi
}

const SOURCE_ORDER = Object.keys(SOURCE_LABELS) as AgentSource[]

function disabledStatus(source: AgentSource): SourceStatus {
  return { source, state: 'missing', filesRead: 0, eventCount: 0, duplicateCount: 0, lastSuccessfulReadMs: null, errorMessage: null }
}

export function scanAllSources(homeDir: string, config: SourceScanConfig = {}): AllSourcesResult {
  const events: UsageEvent[] = []
  const statuses: SourceStatus[] = []
  for (const source of SOURCE_ORDER) {
    if (config.enabledSources?.[source] === false) {
      statuses.push(disabledStatus(source))
      continue
    }
    let result: SourceScanResult
    try {
      // 来源级失败会丢弃此前收集的事件，相应进度也不能推进。
      const checkpoints = config.checkpoints && new Map(config.checkpoints)
      result = SCANNERS[source](homeDir, { ...config, checkpoints })
      if (checkpoints && result.status.state !== 'read-failed') config.checkpoints = checkpoints
    } catch {
      // 适配器自身已封装边界，这里再兜底一次，保证任何异常都不中断整体扫描。
      result = failedResult(source, 'scan failed (unexpected error)')
    }
    // 大会话可能超过引擎的函数参数个数上限。
    for (const event of result.events) events.push(event)
    statuses.push(result.status)
  }
  events.sort((a, b) => a.timestampMs - b.timestampMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { events, statuses }
}
