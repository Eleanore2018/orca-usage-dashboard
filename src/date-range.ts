// 本地自然日时间口径：所有范围边界都取机器本地日历字段，不做 UTC 换算，区间为 [startMs, endMs) 半开。
// 约束：endMs 恒为 nowMs 所在本地日的下一个本地零点；DST 切换日按日历加减天数，不按固定 86400000 毫秒平移。
import type { UsageRange } from './protocol.ts'

export interface RangeBounds {
  startMs: number
  endMs: number
}

/** 返回 ts 所在本地自然日的零点毫秒（用本地日历字段重建，跨 DST 仍落在零点）。 */
export function startOfLocalDayMs(ts: number): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** 本地日期键 YYYY-MM-DD，取本地年月日字段补零，供按天聚合与筛选。 */
export function toLocalDateKey(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function localDayShiftMs(ts: number, days: number): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime()
}

/**
 * 计算时间范围的半开区间：today 从本地零点起；week 从本地周一起；7d/30d 含当天再往前 6/29 个自然日；
 * all 从纪元 0 起（覆盖全部历史事件）。endMs 一律为下一个本地零点，保证"今天"含当前时刻。
 */
export function getRangeBounds(range: UsageRange, nowMs: number): RangeBounds {
  const endMs = localDayShiftMs(nowMs, 1)
  switch (range) {
    case 'today':
      return { startMs: startOfLocalDayMs(nowMs), endMs }
    case 'week': {
      const d = new Date(nowMs)
      const daysSinceMonday = (d.getDay() + 6) % 7
      return { startMs: localDayShiftMs(nowMs, -daysSinceMonday), endMs }
    }
    case '7d':
      return { startMs: localDayShiftMs(nowMs, -6), endMs }
    case '30d':
      return { startMs: localDayShiftMs(nowMs, -29), endMs }
    case 'all':
      return { startMs: 0, endMs }
  }
}