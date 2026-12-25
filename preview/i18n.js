// 侧栏中英文词典与语言解析（零依赖；默认跟随 Orca 宿主 locale，支持设置项与侧栏按钮切换）。
const LANG_STORAGE_KEY = "multi_model_usage_lang";
const HOST_LOCALE_STORAGE_KEY = "ui.hostLocale";
const LANGUAGE_SETTING_KEY = "language";

const I18N_MESSAGES = {
  "zh-CN": {
    pageTitle: "多模型用量看板",
    headerTitle: "用量洞察",
    connecting: "连接中…",
    notLoaded: "未加载",
    refresh: "刷新",
    refreshing: "刷新中",
    langToggleText: "EN",
    langToggleTitle: "切换到 English",
    langToggleAria: "切换界面语言为英文",
    updateBannerTitle: "发现新版本 v{latest}",
    updateBannerCurrent: "当前 v{current}",
    updateBannerUpdateNow: "立即更新",
    updateBannerUpdating: "更新中…",
    updateBannerUpdatedBtn: "已更新 ✓",
    updateBannerRetry: "重试更新",
    updateBannerCopy: "复制命令",
    updateBannerCopied: "已复制 ✓",
    updateBannerCopyFallback: "请手动复制下方命令",
    updateBannerNotes: "发行说明 ↗",
    updateBannerCloseAria: "忽略 v{latest} 更新提醒",
    updateFeedbackUpdated: "已更新至 v{version}，插件正在重新加载生效…",
    updateFeedbackReloading: "更新已启动，插件正在重启生效，请稍候片刻…",
    updateFeedbackApproval: "新版本需要确认新权限，请复制下方命令在终端执行：",
    updateFeedbackDevMode: "当前为本地开发模式，请在仓库目录拉取并重载：",
    updateFeedbackCliMissing: "未找到本机 Orca CLI，请复制下方命令手动更新：",
    updateFeedbackFailed: "自动更新未完成（{detail}），可复制下方命令手动更新：",
    whatsNewTitle: "多模型用量看板 v0.2.4 更新",
    whatsNewCloseAria: "关闭版本引导",
    whatsNewItem1: "<strong>可选更新提醒（默认关闭）</strong>：新增 <code>checkUpdates</code> 插件设置项，默认保持零外联；按需开启后由 Worker 每 6 小时静默检查 GitHub Latest Release（不上传任何本机数据）。",
    whatsNewItem2: "<strong>一键更新与状态栏联动</strong>：发现新版本时，底部状态栏柔和标注 <code>· ↑</code>，侧栏顶部展示可关闭更新条，支持一键立即更新（权限扩张时自动降级展示 <code>--approve</code> 命令复制）与直达发行说明。",
    whatsNewItem3: "<strong>按版本持久忽略</strong>：关闭更新条仅忽略当前新版（<code>ui.dismissedUpdateVersion</code>），后续再发新版自动恢复提醒；关闭设置开关即刻静音。",
    whatsNewNotes: "查看发行说明 ↗",
    whatsNewDismiss: "知道了",
    rangeGroupAria: "时间范围",
    rangeToday: "今天",
    rangeWeek: "本周",
    range7d: "近 7 天",
    range30d: "近 30 天",
    rangeAll: "全部",
    filter: "筛选",
    filtered: "已筛选",
    filterHint: " · 来源/场景/模型",
    filterBtnAria: "筛选：来源、场景、模型",
    filterBtnActiveAria: "筛选（已选 {count} 项）",
    filterGroupSource: "来源",
    filterGroupScope: "场景",
    filterGroupModel: "模型",
    activeFiltersAria: "已选筛选条件",
    removeFilterAria: "移除{label}筛选：{value}",
    clearFilters: "清空筛选",
    scopeGroupAria: "工作场景",
    scopeAll: "全部",
    scopeCoding: "研发仓库",
    scopeBot: "自动化 Bot",
    modelSearchPlaceholder: "过滤模型…",
    modelSearchAria: "搜索模型",
    sourceFilterAria: "来源筛选",
    openWeb: "完整洞察 ↗",
    reset: "重置",
    loadingLocalUsage: "正在读取本机用量…",
    notLoadedYet: "尚未加载用量数据",
    retry: "重试",
    scanSharedShort: "已同步 · {time}",
    scanSharedTitle: "本机已同步 · {stamp} · {count} 条",
    loadFailedPrefix: "用量洞察加载失败：",
    partialScanErrorPrefix: "部分扫描异常（保留上次缓存）：",
    errTooLarge: "数据量较大，请缩小筛选范围",
    errReadFailed: "暂时无法读取数据，请重试",
    srcReadFailed: "读取失败",
    srcAggregateOnly: "仅汇总",
    allSources: "全部来源",
    noDataSourcesTitle: "无可用记录：{names}",
    noDataSourcesCount: "· {count} 无数据",
    listSep: "、",
    openWebCancelled: "已取消打开网页",
    openWebFallback: "请在浏览器打开 {url}",
    catCoding: "仓库",
    catBot: "Bot",
    catGeneral: "通用",
    costReported: "实报",
    costEstimated: "参考估算",
    costUnpriced: "订阅/未计价",
    pulseAria: "核心用量指标",
    kpiTotalTokens: "总 Token",
    kpiReuseAndNew: "复用 {cached} · 新增 {net}",
    kpiCacheHitRate: "缓存命中率",
    kpiCacheHitSub: "命中 {cached} / {input}",
    kpiRequests: "请求回合数",
    kpiScopeSplit: "仓库 {coding}% · Bot {bot}%",
    kpiActiveModels: "当前场景共 {count} 个活跃模型",
    kpiRefCost: "费用参考",
    kpiUnpriced: "未计价",
    kpiCostCovered: "覆盖 {pct}% · {unpriced} 条未计价",
    kpiNoPricedRecords: "当前没有可计价记录",
    chartModeAria: "图表形态",
    chartLine: "折线",
    chartBar: "柱状",
    chartHeatmap: "热力",
    heatmapMetricAria: "热力图指标",
    heatmapMetricTokens: "Token",
    heatmapMetricRequests: "请求",
    heatmapMetricCost: "费用",
    heatmapViewAria: "热力图视角",
    heatmapViewCalendar: "按日日历",
    heatmapViewSchedule: "星期×24h",
    heatmapYearAria: "年份切换",
    heatmapRollingYear: "近一年",
    heatmapTodayTitle: "今日 24 小时热力图",
    heatmapWeekTitle: "本周每日 × 24h 热力图",
    heatmap7dTitle: "近 7 天每日 × 24h 热力图",
    heatmap30dTitle: "近 30 天用量热力图",
    heatmapAllTitle: "全历史用量热力图",
    heatmapScheduleTitle: "{range}作息热力图（星期 × 24h）",
    heatmapRange30d: "近 30 天",
    heatmapRangeAll: "全部历史",
    heatmapLegendLess: "少",
    heatmapLegendMore: "多",
    heatmapTodayHint: "绿框为当前时段，悬停查看详情",
    heatmapDailyHoursHint: "每天一行 × 00–23 点 · 点击日期行下钻单日分时",
    heatmapCalendarHint: "悬停看明细 · 点击任意日期下钻当天 24 小时分时",
    heatmapScheduleHint: "按当前筛选范围内的明细事件汇总作息分布",
    heatmapUnassignedNote: "另有 {tokens} 仅日汇总记录未计入小时分布",
    heatmapNoPricedData: "当前范围暂无已计价记录，可切回 Token/请求或在 pricing.json 补充单价",
    heatmapPartialCost: "含 {count} 条未计价",
    heatmapUnpricedLabel: "未计价",
    heatmapEmpty: "当前筛选下暂无热力数据。",
    heatmapFutureTip: "尚未到达该时段",
    heatmapMetricLabelTokens: "Token",
    heatmapMetricLabelRequests: "请求",
    heatmapMetricLabelCost: "费用参考",
    heatmapSummaryTotal: "合计 {val}",
    heatmapSummaryPeak: "峰值 {slot} ({val})",
    heatmapSummaryEmpty: "暂无记录",
    heatmapSummaryReqs: "{n} 次",
    weekdaysShort: "周一,周二,周三,周四,周五,周六,周日",
    weekdaysCompact: "一,二,三,四,五,六,日",
    monthsShort: "1月,2月,3月,4月,5月,6月,7月,8月,9月,10月,11月,12月",
    otherModel: "其他",
    tipClickFocused: "当前已聚焦 · 再次点击退出",
    tipClickFocus24h: "点击聚焦当日 24h 分时",
    tipCurrentHourHint: "当前时段进行中 · 实时累计至 {hour}:00",
    tipAriaTotal: "{title} 总计 {total}",
    trendLineAria: "趋势折线图",
    hourlyLineAria: "{date} 24 小时分时趋势折线图",
    dailyLineAria: "每日 Token 消耗趋势折线图",
    turnsCount: "{count} 回合",
    unassignedHourly: "另有 {tokens} Token 仅有汇总，未分配到小时",
    shareOfRange: "占当前周期 {pct}%",
    vsDailyAvg: "较日均 {pct}%",
    peakLabel: "峰值 {label} ({tokens})",
    liveHourTooltip: "当前进行中时段实时累计至右端点整点刻度",
    liveHourInline: "进行中 {label} ({tokens})",
    liveHourToday: "进行中 {label} → {tick}点 ({tokens})",
    futureHourTip: "{date} {label} · 尚未到达该时段",
    liveHourSuffix: "（进行中）",
    hourBarTip: "{date} {label}{suffix} · {total} ({count} 次)",
    hourlyTitle: "24 小时分时分布",
    exitDayFocus: "× 退出单日聚焦",
    legendHoverTitle: "悬浮高亮曲线 · 点击下钻查看 {model} 详情",
    legendTotalTitle: "淡蓝面积与虚线轮廓表示所有模型总消耗",
    legendTotal: "总计",
    todayHourlyTitle: "今日分时趋势",
    dailyTrendTitle: "每日趋势",
    dailyTrendWithDays: "每日趋势（{days} 天）",
    dailyTrendEmpty: "当前筛选下暂无按天趋势数据。",
    dailyBarTip: "{date} · 总计 {total} ({count} 次)",
    dailyTrendFocusedHint: "已聚焦选中日，可直接点选其他日期对比",
    dailyTrendDefaultHint: "悬浮看明细 · 点击任意日期展开当日 24 小时分时",
    colTime: "时间",
    colSource: "来源",
    colModel: "模型",
    colWorkspace: "工作区",
    colSession: "会话",
    colToken: "Token",
    colRefCost: "等价参考",
    colShare: "占比",
    colRequests: "请求",
    colRequestsCount: "请求数",
    colTurns: "回合",
    colTurnsCount: "回合数",
    colBranch: "分支",
    colTotalToken: "总 Token",
    colTotalTokenShare: "总 Token / 占比",
    colInputCache: "输入 / 缓存命中",
    colInputCacheShort: "输入 / 命中率",
    colOutputReasoning: "输出 / 推理",
    colLastActive: "最近活跃",
    colTokenShare: "Token / 占比",
    aggOnlySuffix: " · 仅汇总",
    inOutSub: "入 {input} · 出 {output}",
    backToModels: "← 返回模型排行",
    backToProjects: "← 返回工作区",
    back: "← 返回",
    noModelRecords: "当前筛选下无该模型记录。",
    mergedFrom: "合并自 {models}",
    lastActivePrefix: "最近活跃 {time}",
    detailTotalWithShare: "总计 <strong>{total}</strong>（{share}%）",
    detailTotalOnly: "总计 <strong>{total}</strong>",
    detailInputWithHit: "输入 {input}（命中 {hit}%）",
    detailOutputReasoning: "输出 {output} · 推理 {reasoning}",
    detailTurnsProjects: "{turns} 回合 · {projects} 工作区",
    detailRefCost: "等价参考 {cost}",
    bySourceTitle: "按来源分布",
    byWorkspaceBranchTitle: "按工作区与分支",
    modelRequestsTitle: "逐笔请求明细（共 {total} 条）",
    projectDetailTitle: "工作区详情",
    noProjectRecords: "当前筛选下无该工作区记录。",
    modelsAndBranchesCount: "{models} 模型 · {branches} 分支",
    projectModelsTitle: "该工作区模型消耗构成",
    clickModelDrill: "点击模型可继续下钻",
    noData: "无数据",
    gitBranchesTitle: "Git 分支消耗排行",
    noBranchData: "无分支数据",
    projectRequestsTitle: "该工作区请求明细（共 {total} 条）",
    emptyModels: "当前筛选下暂无模型用量。",
    hitSub: "命中 {pct}%",
    reasoningSub: "推理 {tokens}",
    workspaceCountSub: "{count} 工作区",
    emptyProjects: "当前筛选下暂无工作区记录。",
    etcSuffix: " 等",
    subviewAria: "用量明细维度",
    subviewModels: "按模型",
    subviewProjects: "按工作区",
    subviewRequests: "请求明细",
    subviewModelsHint: "点击表头排序 · 点击模型行下钻详情",
    subviewProjectsHint: "点击工作区行查看内部模型与分支构成",
    subviewRequestsHint: "按时间倒序",
    tipFutureBody: "尚未到达该时段",
    tipEmptyBody: "该时段无调用记录",
    tipFutureHead: "未到时段",
    tipTotalCalls: "{total} · {count} 次",
    pageLoadingInit: "正在读取明细…",
    pageLoading: "正在加载…",
    pageFirst: "首页",
    pagePrev: "上一页",
    pageNext: "下一页",
    pageLast: "末页",
    pageReload: "重新加载首页",
    pageNavTopAria: "明细翻页顶部",
    pageNavBottomAria: "明细翻页底部",
    pageSummary: "第 {page} / {last} 页 · 共 {total} 条",
    pageEmpty: "暂无请求记录",
    pageExpiredError: "明细已过期，请重新加载首页。",
    pageLoadError: "明细加载失败，请重试。",
    pageTextClipped: "部分文本过长，已缩短显示。数值和条数完整。",
  },
  en: {
    pageTitle: "Multi-Model Usage Dashboard",
    headerTitle: "Usage Insights",
    connecting: "Connecting…",
    notLoaded: "Not loaded",
    refresh: "Refresh",
    refreshing: "Refreshing",
    langToggleText: "中文",
    langToggleTitle: "Switch to 简体中文",
    langToggleAria: "Switch interface language to Chinese",
    updateBannerTitle: "Update available: v{latest}",
    updateBannerCurrent: "current v{current}",
    updateBannerUpdateNow: "Update now",
    updateBannerUpdating: "Updating…",
    updateBannerUpdatedBtn: "Updated ✓",
    updateBannerRetry: "Retry update",
    updateBannerCopy: "Copy command",
    updateBannerCopied: "Copied ✓",
    updateBannerCopyFallback: "Copy command below",
    updateBannerNotes: "Release Notes ↗",
    updateBannerCloseAria: "Dismiss v{latest} update notice",
    updateFeedbackUpdated: "Updated to v{version} — reloading plugin…",
    updateFeedbackReloading: "Update triggered — plugin is restarting to apply…",
    updateFeedbackApproval: "This release requires permission approval. Copy and run in terminal:",
    updateFeedbackDevMode: "Loaded in local dev mode — pull and reload in your repository:",
    updateFeedbackCliMissing: "Orca CLI was not found. Copy and run the command manually:",
    updateFeedbackFailed: "Automatic update did not finish ({detail}). Copy and run manually:",
    whatsNewTitle: "What's New in v0.2.4",
    whatsNewCloseAria: "Close release guide",
    whatsNewItem1: "<strong>Optional Update Checks (Off by Default)</strong>: adds a <code>checkUpdates</code> setting that stays off by default to preserve zero outbound traffic; when opted in, the worker checks GitHub Latest Release every 6h anonymously.",
    whatsNewItem2: "<strong>One-Click Update &amp; Status Bar Sync</strong>: adds a subtle <code>· ↑</code> status bar indicator plus a dismissible sidebar banner with one-click update (falling back to <code>--approve</code> command copy when permissions change) and Release Notes.",
    whatsNewItem3: "<strong>Per-Version Dismiss</strong>: dismissing stores <code>ui.dismissedUpdateVersion</code> so newer future releases still surface, and disabling the toggle hides notices immediately.",
    whatsNewNotes: "Release Notes ↗",
    whatsNewDismiss: "Got it",
    rangeGroupAria: "Time range",
    rangeToday: "Today",
    rangeWeek: "Week",
    range7d: "7D",
    range30d: "30D",
    rangeAll: "All",
    filter: "Filters",
    filtered: "Filtered",
    filterHint: " · Source/Scope/Model",
    filterBtnAria: "Filters: Source, Scope, Model",
    filterBtnActiveAria: "Filters ({count} active)",
    filterGroupSource: "Source",
    filterGroupScope: "Scope",
    filterGroupModel: "Model",
    activeFiltersAria: "Active filters",
    removeFilterAria: "Remove {label} filter: {value}",
    clearFilters: "Clear filters",
    scopeGroupAria: "Workspace scope",
    scopeAll: "All",
    scopeCoding: "Coding",
    scopeBot: "Bot",
    modelSearchPlaceholder: "Filter model…",
    modelSearchAria: "Filter models",
    sourceFilterAria: "Source filter",
    openWeb: "Full Insights ↗",
    reset: "Reset",
    loadingLocalUsage: "Loading local usage…",
    notLoadedYet: "Usage data not loaded yet",
    retry: "Retry",
    scanSharedShort: "Synced · {time}",
    scanSharedTitle: "Orca synced · {stamp} · {count} events",
    loadFailedPrefix: "Failed to load usage insights: ",
    partialScanErrorPrefix: "Partial scan error (showing cached data): ",
    errTooLarge: "Too much data for this range — narrow filters",
    errReadFailed: "Unable to load usage data right now. Please retry.",
    srcReadFailed: "Read failed",
    srcAggregateOnly: "Aggregate only",
    allSources: "All sources",
    noDataSourcesTitle: "No records: {names}",
    noDataSourcesCount: "· {count} empty",
    listSep: ", ",
    openWebCancelled: "Cancelled opening browser",
    openWebFallback: "Open in browser: {url}",
    catCoding: "Repo",
    catBot: "Bot",
    catGeneral: "General",
    costReported: "Reported",
    costEstimated: "Estimated",
    costUnpriced: "Unpriced",
    pulseAria: "Core usage metrics",
    kpiTotalTokens: "Total Tokens",
    kpiReuseAndNew: "Cached {cached} · New {net}",
    kpiCacheHitRate: "Cache Hit Rate",
    kpiCacheHitSub: "Hit {cached} / {input}",
    kpiRequests: "Turns",
    kpiScopeSplit: "Repo {coding}% · Bot {bot}%",
    kpiActiveModels: "{count} active models in scope",
    kpiRefCost: "Est. Cost",
    kpiUnpriced: "Unpriced",
    kpiCostCovered: "{pct}% priced · {unpriced} unpriced",
    kpiNoPricedRecords: "No priced records in range",
    chartModeAria: "Chart mode",
    chartLine: "Line",
    chartBar: "Bar",
    chartHeatmap: "Heatmap",
    heatmapMetricAria: "Heatmap metric",
    heatmapMetricTokens: "Tokens",
    heatmapMetricRequests: "Reqs",
    heatmapMetricCost: "Cost",
    heatmapViewAria: "Heatmap view",
    heatmapViewCalendar: "Calendar",
    heatmapViewSchedule: "Day × 24h",
    heatmapYearAria: "Select year",
    heatmapRollingYear: "Last Year",
    heatmapTodayTitle: "Today 24h Heatmap",
    heatmapWeekTitle: "This Week · Daily × 24h",
    heatmap7dTitle: "Last 7D · Daily × 24h",
    heatmap30dTitle: "Last 30D Usage Heatmap",
    heatmapAllTitle: "All-Time Usage Heatmap",
    heatmapScheduleTitle: "{range} Rhythm (Weekday × 24h)",
    heatmapRange30d: "Last 30D",
    heatmapRangeAll: "All-Time",
    heatmapLegendLess: "Less",
    heatmapLegendMore: "More",
    heatmapTodayHint: "Green border marks current hour · hover for details",
    heatmapDailyHoursHint: "One row per day × 00–23h · click a date label to drill down",
    heatmapCalendarHint: "Hover for details · click any day for 24h breakdown",
    heatmapScheduleHint: "Aggregated from detail events in current range",
    heatmapUnassignedNote: "+{tokens} day-aggregate tokens excluded from hourly grid",
    heatmapNoPricedData: "No priced events in range — switch to Tokens/Reqs or configure pricing.json",
    heatmapPartialCost: "{count} unpriced",
    heatmapUnpricedLabel: "Unpriced",
    heatmapEmpty: "No heatmap data for current filters.",
    heatmapFutureTip: "Upcoming time slot",
    heatmapMetricLabelTokens: "Tokens",
    heatmapMetricLabelRequests: "Requests",
    heatmapMetricLabelCost: "Est. Cost",
    heatmapSummaryTotal: "Total {val}",
    heatmapSummaryPeak: "Peak {slot} ({val})",
    heatmapSummaryEmpty: "No activity",
    heatmapSummaryReqs: "{n} reqs",
    weekdaysShort: "Mon,Tue,Wed,Thu,Fri,Sat,Sun",
    weekdaysCompact: "M,T,W,T,F,S,S",
    monthsShort: "Jan,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep,Oct,Nov,Dec",
    otherModel: "Other",
    tipClickFocused: "Focused · click again to exit",
    tipClickFocus24h: "Click to inspect 24h breakdown",
    tipCurrentHourHint: "In progress · live through {hour}:00",
    tipAriaTotal: "{title} total {total}",
    trendLineAria: "Trend line chart",
    hourlyLineAria: "{date} 24-hour trend chart",
    dailyLineAria: "Daily token usage trend chart",
    turnsCount: "{count} turns",
    unassignedHourly: "+{tokens} aggregate-only tokens without hourly timestamps",
    shareOfRange: "{pct}% of range",
    vsDailyAvg: "{pct}% vs avg",
    peakLabel: "Peak {label} ({tokens})",
    liveHourTooltip: "Current hour accumulating live toward the right tick",
    liveHourInline: "Live {label} ({tokens})",
    liveHourToday: "Live {label} → {tick}:00 ({tokens})",
    futureHourTip: "{date} {label} · Upcoming hour",
    liveHourSuffix: " (Live)",
    hourBarTip: "{date} {label}{suffix} · {total} ({count} reqs)",
    hourlyTitle: "24h Hourly Breakdown",
    exitDayFocus: "× Exit day focus",
    legendHoverTitle: "Hover to highlight · click to inspect {model}",
    legendTotalTitle: "Shaded area & dashed line show total across all models",
    legendTotal: "Total",
    todayHourlyTitle: "Today Hourly Trend",
    dailyTrendTitle: "Daily Trend",
    dailyTrendWithDays: "Daily Trend ({days}d)",
    dailyTrendEmpty: "No daily trend data for current filters.",
    dailyBarTip: "{date} · Total {total} ({count} reqs)",
    dailyTrendFocusedHint: "Day focused — click another day to compare",
    dailyTrendDefaultHint: "Hover for details · click any day for 24h view",
    colTime: "Time",
    colSource: "Source",
    colModel: "Model",
    colWorkspace: "Workspace",
    colSession: "Session",
    colToken: "Tokens",
    colRefCost: "Est. Cost",
    colShare: "Share",
    colRequests: "Reqs",
    colRequestsCount: "Requests",
    colTurns: "Turns",
    colTurnsCount: "Turns",
    colBranch: "Branch",
    colTotalToken: "Total Tokens",
    colTotalTokenShare: "Tokens / Share",
    colInputCache: "Input / Cache",
    colInputCacheShort: "Input / Hit",
    colOutputReasoning: "Output / Reason",
    colLastActive: "Last Active",
    colTokenShare: "Tokens / Share",
    aggOnlySuffix: " · Agg",
    inOutSub: "In {input} · Out {output}",
    backToModels: "← Back to Models",
    backToProjects: "← Back to Workspaces",
    back: "← Back",
    noModelRecords: "No records for this model under current filters.",
    mergedFrom: "Merged from {models}",
    lastActivePrefix: "Last active {time}",
    detailTotalWithShare: "Total <strong>{total}</strong> ({share}%)",
    detailTotalOnly: "Total <strong>{total}</strong>",
    detailInputWithHit: "Input {input} (hit {hit}%)",
    detailOutputReasoning: "Output {output} · Reasoning {reasoning}",
    detailTurnsProjects: "{turns} turns · {projects} workspaces",
    detailRefCost: "Est. Cost {cost}",
    bySourceTitle: "By Source",
    byWorkspaceBranchTitle: "By Workspace & Branch",
    modelRequestsTitle: "Request Details ({total} total)",
    projectDetailTitle: "Workspace Details",
    noProjectRecords: "No records for this workspace under current filters.",
    modelsAndBranchesCount: "{models} models · {branches} branches",
    projectModelsTitle: "Models in Workspace",
    clickModelDrill: "Click a model to drill in",
    noData: "No data",
    gitBranchesTitle: "Git Branches",
    noBranchData: "No branch data",
    projectRequestsTitle: "Workspace Requests ({total} total)",
    emptyModels: "No model usage for current filters.",
    hitSub: "Hit {pct}%",
    reasoningSub: "Reason {tokens}",
    workspaceCountSub: "{count} workspaces",
    emptyProjects: "No workspace usage for current filters.",
    etcSuffix: " etc.",
    subviewAria: "Usage detail views",
    subviewModels: "Models",
    subviewProjects: "Workspaces",
    subviewRequests: "Requests",
    subviewModelsHint: "Click headers to sort · click row for details",
    subviewProjectsHint: "Click workspace for models & Git branches",
    subviewRequestsHint: "Newest first",
    tipFutureBody: "Upcoming hour",
    tipEmptyBody: "No activity in this bucket",
    tipFutureHead: "Upcoming",
    tipTotalCalls: "{total} · {count} reqs",
    pageLoadingInit: "Loading requests…",
    pageLoading: "Loading…",
    pageFirst: "First",
    pagePrev: "Prev",
    pageNext: "Next",
    pageLast: "Last",
    pageReload: "Reload first page",
    pageNavTopAria: "Request pagination top",
    pageNavBottomAria: "Request pagination bottom",
    pageSummary: "Page {page} / {last} · {total} total",
    pageEmpty: "No request records",
    pageExpiredError: "Request snapshot expired. Reload first page.",
    pageLoadError: "Failed to load requests. Please retry.",
    pageTextClipped: "Some long text was shortened. Counts and token totals are exact.",
  },
};

function normalizeLangTag(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (!v || v === "auto") return null;
  if (v === "zh" || v.startsWith("zh-") || v.startsWith("zh_")) return "zh-CN";
  if (v === "en" || v.startsWith("en-") || v.startsWith("en_")) return "en";
  return "en";
}

function detectAutoLang() {
  const hostLocale = typeof window !== "undefined" && typeof window.orca?.locale === "string"
    ? window.orca.locale
    : "";
  const fromHost = normalizeLangTag(hostLocale);
  if (fromHost) return fromHost;
  const navLocale = typeof navigator !== "undefined" && typeof navigator.language === "string"
    ? navigator.language
    : "";
  const fromNav = normalizeLangTag(navLocale);
  if (fromNav) return fromNav;
  return "zh-CN";
}

function readLocalSavedLang() {
  try {
    return normalizeLangTag(window.localStorage?.getItem(LANG_STORAGE_KEY));
  } catch {
    return null;
  }
}

function saveLocalLang(lang) {
  try {
    if (lang) window.localStorage?.setItem(LANG_STORAGE_KEY, lang);
    else window.localStorage?.removeItem(LANG_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

let activeLang = readLocalSavedLang() || detectAutoLang();

function currentLang() {
  return activeLang;
}

function t(key, params) {
  const table = I18N_MESSAGES[activeLang] || I18N_MESSAGES["zh-CN"];
  let text = table[key] != null ? table[key] : (I18N_MESSAGES["zh-CN"][key] || key);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll("{" + k + "}", String(v == null ? "" : v));
    }
  }
  return text;
}

function applyStaticI18n() {
  if (document.documentElement && typeof document.documentElement.setAttribute === "function") {
    document.documentElement.setAttribute("lang", activeLang);
  }
  if (typeof document.title === "string") {
    document.title = t("pageTitle");
  }
  const setText = (id, key) => {
    const el = document.getElementById(id);
    if (el) el.textContent = t(key);
  };
  const setAttr = (id, attr, key) => {
    const el = document.getElementById(id);
    if (el) el.setAttribute(attr, t(key));
  };

  setText("usage-title-text", "headerTitle");
  setText("btn-usage-lang", "langToggleText");
  setAttr("btn-usage-lang", "title", "langToggleTitle");
  setAttr("btn-usage-lang", "aria-label", "langToggleAria");

  const meta = document.getElementById("usage-scan-meta");
  if (meta && !state.usage.data) {
    meta.textContent = state.usage.error ? t("notLoaded") : t("connecting");
  }

  const refreshBtn = document.getElementById("btn-usage-refresh");
  if (refreshBtn) {
    refreshBtn.textContent = typeof refreshing !== "undefined" && refreshing ? t("refreshing") : t("refresh");
  }

  setText("whats-new-title", "whatsNewTitle");
  setAttr("btn-whats-new-close", "aria-label", "whatsNewCloseAria");
  const wn1 = document.getElementById("whats-new-item-1");
  if (wn1) wn1.innerHTML = t("whatsNewItem1");
  const wn2 = document.getElementById("whats-new-item-2");
  if (wn2) wn2.innerHTML = t("whatsNewItem2");
  const wn3 = document.getElementById("whats-new-item-3");
  if (wn3) wn3.innerHTML = t("whatsNewItem3");
  setText("btn-whats-new-notes", "whatsNewNotes");
  setText("btn-whats-new-dismiss", "whatsNewDismiss");
  if (typeof renderUpdateBanner === "function") {
    renderUpdateBanner();
  }

  const rangeMap = {
    today: "rangeToday",
    week: "rangeWeek",
    "7d": "range7d",
    "30d": "range30d",
    all: "rangeAll",
  };
  document.querySelectorAll("[data-usage-range]").forEach((btn) => {
    const k = rangeMap[btn.getAttribute("data-usage-range")];
    if (k) btn.textContent = t(k);
  });

  const scopeMap = {
    all: "scopeAll",
    coding: "scopeCoding",
    bot: "scopeBot",
  };
  document.querySelectorAll("[data-usage-scope]").forEach((btn) => {
    const k = scopeMap[btn.getAttribute("data-usage-scope")];
    if (k) btn.textContent = t(k);
  });

  setAttr("usage-range-group", "aria-label", "rangeGroupAria");
  setAttr("usage-scope-group", "aria-label", "scopeGroupAria");
  setAttr("usage-model-search", "placeholder", "modelSearchPlaceholder");
  setAttr("usage-model-search", "aria-label", "modelSearchAria");
  setAttr("usage-source-pills", "aria-label", "sourceFilterAria");
  setText("filters-label-base", "filter");
  setText("filters-label-hint", "filterHint");
  setText("filter-label-source", "filterGroupSource");
  setText("filter-label-scope", "filterGroupScope");
  setText("filter-label-model", "filterGroupModel");
  setAttr("usage-active-filters", "aria-label", "activeFiltersAria");
  setText("open-web", "openWeb");
  setText("btn-usage-reset", "reset");
}

function setActiveLang(nextLang, redraw = true) {
  const resolved = normalizeLangTag(nextLang) || detectAutoLang();
  const changed = resolved !== activeLang;
  activeLang = resolved;
  applyStaticI18n();
  if (redraw && changed && typeof renderUsageBody === "function") {
    renderUsageBody();
  }
}
