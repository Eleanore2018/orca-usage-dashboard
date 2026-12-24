// 侧栏纯展示与交互渲染器（无网络请求，仅渲染 Worker 下发的聚合视图）。
  const DEFAULT_SOURCE_LABELS = {
    antigravity: "Antigravity",
    claude: "Claude Code",
    codex: "Codex",
    opencode: "OpenCode",
    gemini: "Gemini CLI",
    pi: "Pi",
  };
  function categoryMeta(cat) {
    if (cat === "coding") return { label: t("catCoding"), cls: "label-accent" };
    if (cat === "bot") return { label: t("catBot"), cls: "label-purple" };
    return { label: t("catGeneral"), cls: "" };
  }
  const MODEL_PALETTE = ["#0969da", "#8250df", "#1a7f37", "#bf8700"];
  const OTHER_MODEL_COLOR = "#8c959f";
  const CHART_MODE_STORAGE_KEY = "multi_model_usage_chart_mode";
  const HEATMAP_METRIC_STORAGE_KEY = "multi_model_usage_heatmap_metric";

  function readSavedChartMode() {
    try {
      const v = window.localStorage.getItem(CHART_MODE_STORAGE_KEY);
      return v === "bar" || v === "heatmap" ? v : "line";
    } catch (_err) {
      return "line";
    }
  }

  function saveChartMode(mode) {
    try {
      window.localStorage.setItem(CHART_MODE_STORAGE_KEY, mode);
    } catch (_err) {
      // ignore storage quota / privacy mode errors
    }
  }

  function readSavedHeatmapMetric() {
    try {
      const v = window.localStorage.getItem(HEATMAP_METRIC_STORAGE_KEY);
      return v === "requests" || v === "cost" ? v : "tokens";
    } catch (_err) {
      return "tokens";
    }
  }

  function saveHeatmapMetric(metric) {
    try {
      window.localStorage.setItem(HEATMAP_METRIC_STORAGE_KEY, metric);
    } catch (_err) {
      // ignore storage quota / privacy mode errors
    }
  }

  let chartTipRegistry = {};
  let heatmapTipRegistry = {};


  const state = {
    usage: {
      timer: null,
      loading: false,
      data: null,
      error: null,
      reqSeq: 0,
      range: "today",
      scope: "all",
      sources: [],
      modelQuery: "",
      selectedDate: null,
      detailModel: null,
      detailProject: null,
      subView: "models", // 'models' | 'projects' | 'requests'
      chartMode: readSavedChartMode(), // 'line' | 'bar' | 'heatmap'
      heatmapMetric: readSavedHeatmapMetric(), // 'tokens' | 'requests' | 'cost'
      heatmapSubMode: "calendar", // 'calendar' | 'schedule'
      heatmapYear: "rolling", // 'rolling' | 'YYYY'
      modelSort: { key: "totalTokens", dir: "desc" },
      projectSort: { key: "totalTokens", dir: "desc" },

      searchTimer: null,
    },
  };

  function esc(val) {
    return String(val == null ? "" : val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }


  function fmtTimeMs(ms, withSeconds) {
    if (!ms) return "—";
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return "—";
    const pad = (n) => String(n).padStart(2, "0");
    const base = pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
    return withSeconds ? base + ":" + pad(d.getSeconds()) : base;
  }


  function fmtTokens(n) {
    const num = Number(n || 0);
    if (num >= 1_000_000_000) return (num / 1_000_000_000).toFixed(2) + "B";
    if (num >= 1_000_000) return (num / 1_000_000).toFixed(1) + "M";
    if (num >= 1_000) return (num / 1_000).toFixed(1) + "K";
    return String(num);
  }

  function fmtRefCost(usd) {
    if (usd == null || Number.isNaN(Number(usd))) return "—";
    const n = Number(usd);
    if (n === 0) return "$0.00";
    if (n < 0.01) return "~$" + n.toFixed(4);
    return "~$" + n.toFixed(2);
  }


  function usageLabels() {
    const lbs = (state.usage.data && state.usage.data.labels) || {};
    return {
      sources: lbs.sources || DEFAULT_SOURCE_LABELS,
      costKinds: {
        reported: t("costReported"),
        estimated: t("costEstimated"),
        unpriced: t("costUnpriced"),
      },
    };
  }

  function buildTopModelColors(models) {
    const map = {};
    (models || []).slice(0, MODEL_PALETTE.length).forEach((m, idx) => {
      map[m.model] = MODEL_PALETTE[idx];
    });
    return map;
  }


  function renderUsageToolbar() {
    const u = state.usage;
    const labels = usageLabels();

    document.querySelectorAll("[data-usage-range]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-usage-range") === u.range);
    });
    document.querySelectorAll("[data-usage-scope]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-usage-scope") === u.scope);
    });

    const errBox = document.getElementById("usage-error-box");
    const pillsWrap = document.getElementById("usage-source-pills");

    if (u.error) {
      errBox.textContent = t("loadFailedPrefix") + u.error;
      errBox.classList.remove("hidden");
    } else if (u.data && u.data.refreshError) {
      errBox.textContent = t("partialScanErrorPrefix") + u.data.refreshError;
      errBox.classList.remove("hidden");
    } else {
      errBox.classList.add("hidden");
    }

    if (u.data && u.data.dashboard) {
      updateUsageTime(u.data);

      const statuses = u.data.dashboard.sourceStatuses || [];
      const activeSources = statuses.filter((s) => s.eventCount > 0).map((s) => s.source);
      const missingNames = statuses
        .filter((s) => s.eventCount === 0)
        .map((s) => labels.sources[s.source] || s.source);

      const allSelected = u.sources.length === 0;
      let pillsHtml =
        '<button type="button" class="source-pill' + (allSelected ? " active" : "") + '" data-usage-src-pill="all">' + esc(t("allSources")) + "</button>";
      activeSources.forEach((src) => {
        const active = !allSelected && u.sources.includes(src);
        pillsHtml +=
          '<button type="button" class="source-pill' + (active ? " active" : "") + '" data-usage-src-pill="' + esc(src) + '">' +
          esc(labels.sources[src] || src) + "</button>";
      });
      if (missingNames.length) {
        pillsHtml += '<span class="source-missing-hint muted" title="' + esc(t("noDataSourcesTitle", { names: missingNames.join(t("listSep")) })) + '">' + esc(t("noDataSourcesCount", { count: missingNames.length })) + "</span>";
      }
      pillsWrap.innerHTML = pillsHtml;
    }

    const hasCustom =
      u.range !== "today" ||
      u.scope !== "all" ||
      u.sources.length > 0 ||
      u.modelQuery.trim() !== "" ||
      u.selectedDate !== null ||
      u.detailModel !== null ||
      u.detailProject !== null;
    document.getElementById("btn-usage-reset").classList.toggle("hidden", !hasCustom);
  }

  function renderPulseStrip(summary, breakdown) {
    const netTokens = Math.max(0, Number(summary.totalTokens || 0) - Number(summary.cachedInputTokens || 0));
    const allTok = (breakdown && breakdown.all && breakdown.all.tokens) || 0;
    const codingPct = allTok > 0 ? Math.round(((breakdown.coding.tokens || 0) * 100) / allTok) : 0;
    const botPct = allTok > 0 ? Math.round(((breakdown.bot.tokens || 0) * 100) / allTok) : 0;
    const scopeSub = state.usage.scope === "all" && allTok > 0
      ? t("kpiScopeSplit", { coding: codingPct, bot: botPct })
      : t("kpiActiveModels", { count: summary.activeModelCount || 0 });

    const totalEv = (summary.pricedEventCount || 0) + (summary.unpricedEventCount || 0);
    const pct = totalEv > 0 ? ((summary.pricedEventCount || 0) * 100) / totalEv : 0;
    const pricedPct = pct > 99 && pct < 100 ? ">99" : pct > 0 && pct < 1 ? "<1" : Math.round(pct);
    const costDisplay = summary.costUsd != null ? fmtRefCost(summary.costUsd) : t("kpiUnpriced");
    const costSub = summary.costUsd != null
      ? t("kpiCostCovered", { pct: pricedPct, unpriced: summary.unpricedEventCount })
      : t("kpiNoPricedRecords");

    return (
      '<section class="gh-box pulse-grid" aria-label="' + esc(t("pulseAria")) + '">' +
        '<div class="pulse-cell">' +
          '<span class="pulse-label">' + esc(t("kpiTotalTokens")) + "</span>" +
          '<span class="pulse-value mono">' + esc(fmtTokens(summary.totalTokens)) + "</span>" +
          '<span class="pulse-sub mono">' + esc(t("kpiReuseAndNew", { cached: fmtTokens(summary.cachedInputTokens), net: fmtTokens(netTokens) })) + "</span>" +
        "</div>" +
        '<div class="pulse-cell">' +
          '<span class="pulse-label">' + esc(t("kpiCacheHitRate")) + "</span>" +
          '<span class="pulse-value mono">' + esc(summary.cacheHitPercent) + "%</span>" +
          '<span class="pulse-sub mono">' + esc(t("kpiCacheHitSub", { cached: fmtTokens(summary.cachedInputTokens), input: fmtTokens(summary.inputTokens) })) + "</span>" +
        "</div>" +
        '<div class="pulse-cell">' +
          '<span class="pulse-label">' + esc(t("kpiRequests")) + "</span>" +
          '<span class="pulse-value mono">' + esc(Number(summary.requestCount || 0).toLocaleString()) + "</span>" +
          '<span class="pulse-sub">' + esc(scopeSub) + "</span>" +
        "</div>" +
        '<div class="pulse-cell">' +
          '<span class="pulse-label">' + esc(t("kpiRefCost")) + "</span>" +
          '<span class="pulse-value is-muted mono">' + esc(costDisplay) + "</span>" +
          '<span class="pulse-sub">' + esc(costSub) + "</span>" +
        "</div>" +
      "</section>"
    );
  }

  function niceAxisMax(rawMax) {
    const v = Number(rawMax || 0);
    if (v <= 0) return 1;
    const exp = Math.pow(10, Math.floor(Math.log10(v)));
    const norm = v / exp;
    const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    const picked = steps.find((s) => s >= norm * 1.06) || 10;
    return picked * exp;
  }

  /**
   * Fritsch-Carlson 单调三次样条：平滑连接各数据点且严格保持区间单调，
   * 杜绝相邻 0 值（如凌晨空闲时段）出现向下穿过 Y=0 基线的过冲伪影。
   */
  function buildMonotonePath(pts, minY, maxY) {
    const n = pts.length;
    if (!n) return "";
    const clampY = (y) => Math.max(minY, Math.min(maxY, y));
    if (n === 1) return "M" + pts[0].x.toFixed(1) + " " + clampY(pts[0].y).toFixed(1);
    if (n === 2) {
      return "M" + pts[0].x.toFixed(1) + " " + clampY(pts[0].y).toFixed(1) +
        " L" + pts[1].x.toFixed(1) + " " + clampY(pts[1].y).toFixed(1);
    }

    const dx = new Array(n - 1);
    const d = new Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
      dx[i] = Math.max(1e-6, pts[i + 1].x - pts[i].x);
      d[i] = (pts[i + 1].y - pts[i].y) / dx[i];
    }

    const m = new Array(n);
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (d[i - 1] * d[i] <= 0) {
        m[i] = 0;
      } else {
        m[i] = (d[i - 1] + d[i]) / 2;
      }
    }

    for (let i = 0; i < n - 1; i++) {
      if (Math.abs(d[i]) < 1e-9) {
        m[i] = 0;
        m[i + 1] = 0;
      } else {
        const a = m[i] / d[i];
        const b = m[i + 1] / d[i];
        const sq = a * a + b * b;
        if (sq > 9) {
          const t = 3 / Math.sqrt(sq);
          m[i] = t * a * d[i];
          m[i + 1] = t * b * d[i];
        }
      }
    }

    let path = "M" + pts[0].x.toFixed(1) + " " + clampY(pts[0].y).toFixed(1);
    for (let i = 0; i < n - 1; i++) {
      const c1x = pts[i].x + dx[i] / 3;
      const c1y = clampY(pts[i].y + (m[i] * dx[i]) / 3);
      const c2x = pts[i + 1].x - dx[i] / 3;
      const c2y = clampY(pts[i + 1].y - (m[i + 1] * dx[i]) / 3);
      path +=
        " C" + c1x.toFixed(1) + " " + c1y.toFixed(1) +
        "," + c2x.toFixed(1) + " " + c2y.toFixed(1) +
        "," + pts[i + 1].x.toFixed(1) + " " + clampY(pts[i + 1].y).toFixed(1);
    }
    return path;
  }

  function buildAreaPath(pts, baseY, minY) {
    if (pts.length < 2) return "";
    const topPath = buildMonotonePath(pts, minY, baseY);
    const first = pts[0];
    const last = pts[pts.length - 1];
    return topPath + " L" + last.x.toFixed(1) + " " + baseY.toFixed(1) + " L" + first.x.toFixed(1) + " " + baseY.toFixed(1) + " Z";
  }

  function buildChartModeToggle() {
    const mode = state.usage.chartMode;
    return (
      '<div class="chart-mode-seg" role="group" aria-label="' + esc(t("chartModeAria")) + '">' +
        '<button type="button" class="chart-mode-btn' + (mode === "line" ? " active" : "") + '" data-chart-mode="line" aria-pressed="' + (mode === "line" ? "true" : "false") + '">' + esc(t("chartLine")) + "</button>" +
        '<button type="button" class="chart-mode-btn' + (mode === "bar" ? " active" : "") + '" data-chart-mode="bar" aria-pressed="' + (mode === "bar" ? "true" : "false") + '">' + esc(t("chartBar")) + "</button>" +
        '<button type="button" class="chart-mode-btn' + (mode === "heatmap" ? " active" : "") + '" data-chart-mode="heatmap" aria-pressed="' + (mode === "heatmap" ? "true" : "false") + '">' + esc(t("chartHeatmap")) + "</button>" +
      "</div>"
    );
  }

  // ==================== Heatmap Helpers & Renderer ====================

  function parseLocalDateKey(key) {
    const parts = String(key || "").split("-");
    if (parts.length !== 3) return null;
    const y = Number(parts[0]);
    const m = Number(parts[1]);
    const d = Number(parts[2]);
    if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
    return new Date(y, m - 1, d);
  }

  function formatLocalDateKey(d) {
    const pad = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  function addLocalDays(d, delta) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta);
  }

  function mondayOfWeek(d) {
    const dow = (d.getDay() + 6) % 7;
    return addLocalDays(d, -dow);
  }

  function diffLocalDays(startKey, endKey) {
    const a = parseLocalDateKey(startKey);
    const b = parseLocalDateKey(endKey);
    if (!a || !b) return 0;
    const utcA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
    const utcB = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
    return Math.round((utcB - utcA) / 86400000);
  }

  function heatmapCellMetric(cell, metric) {
    if (!cell) return 0;
    if (metric === "requests") return Number(cell.requestCount || 0);
    if (metric === "cost") return cell.costUsd != null ? Number(cell.costUsd) : 0;
    return Number(cell.totalTokens || 0);
  }

  function heatmapLevel(val, maxVal) {
    if (val <= 0 || maxVal <= 0) return 0;
    const r = val / maxVal;
    if (r < 0.18) return 1;
    if (r < 0.42) return 2;
    if (r < 0.72) return 3;
    return 4;
  }

  function fmtCompactCount(n) {
    const num = Number(n || 0);
    if (num <= 0) return "";
    if (num >= 1_000_000) return (num / 1_000_000).toFixed(1) + "M";
    if (num >= 1_000) return (num / 1_000).toFixed(1) + "K";
    return String(num);
  }

  function fmtCompactCost(usd) {
    if (usd == null || Number(usd) <= 0) return "";
    const n = Number(usd);
    if (n >= 100) return "$" + Math.round(n);
    if (n >= 1) return "$" + n.toFixed(1);
    return "$" + n.toFixed(2);
  }

  function fmtCompactTokens(n) {
    const num = Number(n || 0);
    if (num <= 0) return "";
    if (num >= 1_000_000_000) return (num / 1_000_000_000).toFixed(1) + "B";
    if (num >= 100_000_000) return Math.round(num / 1_000_000) + "M";
    if (num >= 1_000_000) return (num / 1_000_000).toFixed(1) + "M";
    if (num >= 100_000) return Math.round(num / 1_000) + "K";
    if (num >= 1_000) return (num / 1_000).toFixed(1) + "K";
    return String(num);
  }

  function fmtHeatmapTileVal(cell, metric) {
    if (!cell) return "";
    if (metric === "requests") return fmtCompactCount(cell.requestCount);
    if (metric === "cost") return fmtCompactCost(cell.costUsd);
    return fmtCompactTokens(cell.totalTokens);
  }

  function registerHeatmapTip(stageId, tipObj) {
    if (!heatmapTipRegistry[stageId]) heatmapTipRegistry[stageId] = [];
    const idx = heatmapTipRegistry[stageId].length;
    heatmapTipRegistry[stageId].push(tipObj);
    return idx;
  }

  function buildHeatmapTipData(title, cell, isFuture, hint) {
    if (isFuture) {
      return { title: title, isFuture: true, tokens: 0, requests: 0, costText: "—", partialNote: "", hint: "" };
    }
    const c = cell || { totalTokens: 0, requestCount: 0, costUsd: null, unpricedEventCount: 0 };
    const costText = c.costUsd != null ? fmtRefCost(c.costUsd) : (Number(c.totalTokens || 0) > 0 ? t("heatmapUnpricedLabel") : "—");
    const partialNote = c.costUsd != null && Number(c.unpricedEventCount || 0) > 0
      ? t("heatmapPartialCost", { count: c.unpricedEventCount })
      : "";
    return {
      title: title,
      isFuture: false,
      tokens: Number(c.totalTokens || 0),
      requests: Number(c.requestCount || 0),
      costText: costText,
      partialNote: partialNote,
      hint: hint || "",
    };
  }

  function fmtHeatmapMetricValue(val, metric, hasPriced) {
    if (metric === "requests") {
      return t("heatmapSummaryReqs", { n: Number(val || 0).toLocaleString() });
    }
    if (metric === "cost") {
      return hasPriced ? fmtRefCost(val) : t("heatmapUnpricedLabel");
    }
    return fmtTokens(val);
  }

  function renderHeatmapHourlyStrip(stageId, dateKey, hours, metric, currentHour, isToday) {
    const pad = (n) => String(n).padStart(2, "0");
    const weekdaysShort = t("weekdaysShort").split(",");
    const weekdaysCompact = t("weekdaysCompact").split(",");
    const dObj = parseLocalDateKey(dateKey);
    const dow = dObj ? (dObj.getDay() + 6) % 7 : 0;
    const shortDate = String(dateKey || "").slice(5);
    const dayLbl = shortDate + " " + (weekdaysCompact[dow] || "");

    const cells = Array.from({ length: 24 }, (_, h) => {
      const raw = (hours && hours[h]) || { totalTokens: 0, requestCount: 0, costUsd: null, unpricedEventCount: 0 };
      const isFuture = isToday && currentHour != null && h > currentHour;
      const isCurrent = isToday && currentHour != null && h === currentHour;
      return { hour: h, cell: raw, isFuture: isFuture, isCurrent: isCurrent };
    });

    let totalVal = 0;
    let peakVal = 0;
    let peakHour = -1;
    let anyPriced = false;
    cells.forEach((x) => {
      if (x.isFuture) return;
      if (x.cell.costUsd != null) anyPriced = true;
      const v = heatmapCellMetric(x.cell, metric);
      totalVal += v;
      if (v > peakVal) {
        peakVal = v;
        peakHour = x.hour;
      }
    });

    let gridHtml = '<div class="hm-matrix-corner"></div>';
    for (let h = 0; h < 24; h++) {
      const isCurTick = isToday && currentHour != null && h === currentHour;
      gridHtml += '<div class="hm-matrix-hr mono' + (isCurTick ? " is-current" : "") + '">' + (h % 3 === 0 ? pad(h) : "") + "</div>";
    }
    gridHtml += '<span class="hm-matrix-row-lbl mono' + (isToday ? " is-today" : "") + '">' + esc(dayLbl) + "</span>";

    cells.forEach((item) => {
      const h = item.hour;
      const lvl = item.isFuture ? 0 : heatmapLevel(heatmapCellMetric(item.cell, metric), peakVal);
      const label = pad(h) + ":00–" + pad(h + 1) + ":00";
      const tipTitle = dateKey + " (" + (weekdaysShort[dow] || "") + ") " + label + (item.isCurrent ? t("liveHourSuffix") : "");
      const tipIdx = registerHeatmapTip(stageId, buildHeatmapTipData(tipTitle, item.cell, item.isFuture, ""));
      const cls = "hm-cell hm-matrix-cell hm-today-cell hm-lvl-" + lvl + (item.isCurrent ? " is-current" : "") + (item.isFuture ? " is-future" : "");
      gridHtml += '<span class="' + cls + '" tabindex="0" data-hm-stage="' + esc(stageId) + '" data-hm-tip="' + tipIdx + '" aria-label="' + esc(tipTitle) + '"></span>';
    });

    return {
      html:
        '<div class="hm-stage" data-hm-stage-wrap="' + esc(stageId) + '">' +
          '<div class="hm-matrix-scroll"><div class="hm-matrix-grid hm-today-grid">' + gridHtml + "</div></div>" +
          '<div class="chart-tooltip hm-tooltip" data-hm-tooltip="' + esc(stageId) + '" role="tooltip"></div>' +
        "</div>",
      anyPriced: anyPriced,
      totalVal: totalVal,
      peakVal: peakVal,
      peakSlot: peakHour >= 0 ? pad(peakHour) + ":00" : "",
    };
  }

  function renderHeatmapBox(days, hourlyView, heatmap, topColors) {
    const u = state.usage;
    const metric = u.heatmapMetric || "tokens";
    const subMode = u.heatmapSubMode || "calendar";
    const weekdaysShort = t("weekdaysShort").split(",");
    const weekdaysCompact = t("weekdaysCompact").split(",");
    const monthsShort = t("monthsShort").split(",");
    const pad = (n) => String(n).padStart(2, "0");

    // 兼容历史测试桩中未带 heatmap 字段的响应：用 days / hourlyView 兜底构造
    const todayKey = (heatmap && heatmap.todayKey) || (hourlyView && hourlyView.date) || formatLocalDateKey(new Date());
    const currentHour = heatmap && heatmap.currentHour != null
      ? Number(heatmap.currentHour)
      : (hourlyView && hourlyView.currentHour != null ? Number(hourlyView.currentHour) : new Date().getHours());
    const hmDays = (heatmap && Array.isArray(heatmap.days))
      ? heatmap.days
      : (days || []).map((d) => ({ date: d.date, totalTokens: Number(d.totalTokens || 0), requestCount: Number(d.requestCount || 0), costUsd: null, unpricedEventCount: 0 }));

    const dayMap = new Map();
    hmDays.forEach((d) => dayMap.set(d.date, d));

    const isLongRange = u.range === "30d" || u.range === "all";
    const isShortMatrix = u.range === "week" || u.range === "7d";

    // 计算「全部」范围的跨度与可用年份（仅跨度 > 371 天才展示年份切换胶囊）
    const sortedDates = hmDays.map((d) => d.date).sort();
    const earliestDate = sortedDates.length ? sortedDates[0] : todayKey;
    const spanDays = Math.max(1, diffLocalDays(earliestDate, todayKey) + 1);
    const availableYears = [];
    if (u.range === "all" && spanDays > 371) {
      const yearSet = new Set();
      sortedDates.forEach((dk) => yearSet.add(dk.slice(0, 4)));
      yearSet.add(todayKey.slice(0, 4));
      [...yearSet].sort((a, b) => (a < b ? 1 : -1)).forEach((y) => availableYears.push(y));
    }
    const activeYear = availableYears.includes(u.heatmapYear) ? u.heatmapYear : "rolling";

    // 标题与底部提示文案
    let boxTitle = t("heatmapAllTitle");
    let footerHint = t("heatmapCalendarHint");
    let showUnassigned = false;
    if (u.range === "today") {
      boxTitle = t("heatmapTodayTitle");
      footerHint = t("heatmapTodayHint");
      showUnassigned = true;
    } else if (u.range === "week") {
      boxTitle = t("heatmapWeekTitle");
      footerHint = t("heatmapDailyHoursHint");
      showUnassigned = true;
    } else if (u.range === "7d") {
      boxTitle = t("heatmap7dTitle");
      footerHint = t("heatmapDailyHoursHint");
      showUnassigned = true;
    } else if (subMode === "schedule") {
      boxTitle = t("heatmapScheduleTitle", { range: u.range === "30d" ? t("heatmapRange30d") : t("heatmapRangeAll") });
      footerHint = t("heatmapScheduleHint");
      showUnassigned = true;
    } else if (u.range === "30d") {
      boxTitle = t("heatmap30dTitle");
    }

    // 二级工具条（左侧：视角或短周期摘要，右侧：Token | 请求 | 费用，年份独立成组以便窄屏不顶飞指标开关）
    const leftControls = [];
    let yearControlHtml = "";
    if (isLongRange) {
      leftControls.push(
        '<div class="chart-mode-seg hm-seg" role="group" aria-label="' + esc(t("heatmapViewAria")) + '">' +
          '<button type="button" class="chart-mode-btn' + (subMode === "calendar" ? " active" : "") + '" data-hm-sub="calendar" aria-pressed="' + (subMode === "calendar" ? "true" : "false") + '">' + esc(t("heatmapViewCalendar")) + "</button>" +
          '<button type="button" class="chart-mode-btn' + (subMode === "schedule" ? " active" : "") + '" data-hm-sub="schedule" aria-pressed="' + (subMode === "schedule" ? "true" : "false") + '">' + esc(t("heatmapViewSchedule")) + "</button>" +
        "</div>"
      );
    }
    if (u.range === "all" && subMode === "calendar" && availableYears.length > 0) {
      yearControlHtml =
        '<div class="hm-year-wrap">' +
          '<div class="chart-mode-seg hm-seg hm-year-seg" role="group" aria-label="' + esc(t("heatmapYearAria")) + '">' +
            '<button type="button" class="chart-mode-btn' + (activeYear === "rolling" ? " active" : "") + '" data-hm-year="rolling" aria-pressed="' + (activeYear === "rolling" ? "true" : "false") + '">' + esc(t("heatmapRollingYear")) + "</button>" +
            availableYears.map((yr) =>
              '<button type="button" class="chart-mode-btn mono' + (activeYear === yr ? " active" : "") + '" data-hm-year="' + esc(yr) + '" aria-pressed="' + (activeYear === yr ? "true" : "false") + '">' + esc(yr) + "</button>"
            ).join("") +
          "</div>" +
        "</div>";
    }
    const metricToggleHtml =
      '<div class="chart-mode-seg hm-seg" role="group" aria-label="' + esc(t("heatmapMetricAria")) + '">' +
        '<button type="button" class="chart-mode-btn' + (metric === "tokens" ? " active" : "") + '" data-hm-metric="tokens" aria-pressed="' + (metric === "tokens" ? "true" : "false") + '">' + esc(t("heatmapMetricTokens")) + "</button>" +
        '<button type="button" class="chart-mode-btn' + (metric === "requests" ? " active" : "") + '" data-hm-metric="requests" aria-pressed="' + (metric === "requests" ? "true" : "false") + '">' + esc(t("heatmapMetricRequests")) + "</button>" +
        '<button type="button" class="chart-mode-btn' + (metric === "cost" ? " active" : "") + '" data-hm-metric="cost" aria-pressed="' + (metric === "cost" ? "true" : "false") + '">' + esc(t("heatmapMetricCost")) + "</button>" +
      "</div>";

    let stageHtml = "";
    let anyPriced = false;
    let isTileScale = false;
    let shortSummaryHtml = "";
    const stageId = "hm-main";

    const buildShortSummaryHtml = (totalVal, peakVal, peakSlot, priced) => {
      if (metric === "cost" && !priced) {
        return '<div class="hm-summary"><span class="hm-summary-item">' + esc(t("heatmapUnpricedLabel")) + "</span></div>";
      }
      if (totalVal <= 0) {
        return '<div class="hm-summary"><span class="hm-summary-item">' + esc(t("heatmapSummaryEmpty")) + "</span></div>";
      }
      const totalStr = fmtHeatmapMetricValue(totalVal, metric, priced);
      const parts = [
        '<span class="hm-summary-item">' + esc(t("heatmapSummaryTotal", { val: totalStr })) + "</span>",
      ];
      if (peakVal > 0 && peakSlot) {
        const peakStr = fmtHeatmapMetricValue(peakVal, metric, priced);
        parts.push('<span class="hm-summary-sep" aria-hidden="true">·</span>');
        parts.push('<span class="hm-summary-item">' + esc(t("heatmapSummaryPeak", { slot: peakSlot, val: peakStr })) + "</span>");
      }
      return '<div class="hm-summary mono">' + parts.join("") + "</div>";
    };

    if (u.range === "today") {
      const todayRow = heatmap && heatmap.dailyHours && heatmap.dailyHours[0] ? heatmap.dailyHours[0].hours : (hourlyView && hourlyView.hours);
      const res = renderHeatmapHourlyStrip(stageId, todayKey, todayRow, metric, currentHour, true);
      stageHtml = res.html;
      anyPriced = res.anyPriced;
      shortSummaryHtml = buildShortSummaryHtml(res.totalVal, res.peakVal, res.peakSlot, res.anyPriced);
    } else if (isShortMatrix) {
      const rows = (heatmap && Array.isArray(heatmap.dailyHours) && heatmap.dailyHours.length)
        ? heatmap.dailyHours
        : [];
      let totalVal = 0;
      let maxVal = 0;
      let peakSlot = "";
      rows.forEach((row) => {
        const isFutureDay = row.date > todayKey;
        const isTodayRow = row.date === todayKey;
        for (let h = 0; h < 24; h++) {
          const isFuture = isFutureDay || (isTodayRow && h > currentHour);
          if (isFuture) continue;
          const cell = (row.hours && row.hours[h]) || null;
          if (cell && cell.costUsd != null) anyPriced = true;
          const v = heatmapCellMetric(cell, metric);
          totalVal += v;
          if (v > maxVal) {
            maxVal = v;
            peakSlot = row.date.slice(5) + " " + pad(h) + ":00";
          }
        }
      });
      shortSummaryHtml = buildShortSummaryHtml(totalVal, maxVal, peakSlot, anyPriced);

      let gridHtml = '<div class="hm-matrix-corner"></div>';
      for (let h = 0; h < 24; h++) {
        gridHtml += '<div class="hm-matrix-hr mono">' + (h % 3 === 0 ? pad(h) : "") + "</div>";
      }
      rows.forEach((row) => {
        const dObj = parseLocalDateKey(row.date);
        const dow = dObj ? (dObj.getDay() + 6) % 7 : 0;
        const shortDate = row.date.slice(5);
        const isTodayRow = row.date === todayKey;
        const isSelectedRow = u.selectedDate === row.date;
        const dayLbl = shortDate + " " + (weekdaysCompact[dow] || "");
        const isFutureDay = row.date > todayKey;
        gridHtml += isFutureDay
          ? '<span class="hm-matrix-row-lbl mono is-future">' + esc(dayLbl) + "</span>"
          : '<button type="button" class="hm-matrix-row-btn mono' + (isTodayRow ? " is-today" : "") + (isSelectedRow ? " selected" : "") + '" data-usage-date="' + esc(row.date) + '" aria-pressed="' + (isSelectedRow ? "true" : "false") + '">' + esc(dayLbl) + "</button>";
        for (let h = 0; h < 24; h++) {
          const cell = (row.hours && row.hours[h]) || null;
          const isFuture = isFutureDay || (isTodayRow && h > currentHour);
          const isCur = isTodayRow && h === currentHour;
          const lvl = isFuture ? 0 : heatmapLevel(heatmapCellMetric(cell, metric), maxVal);
          const tipTitle = row.date + " (" + (weekdaysShort[dow] || "") + ") " + pad(h) + ":00–" + pad(h + 1) + ":00" + (isCur ? t("liveHourSuffix") : "");
          const tipIdx = registerHeatmapTip(stageId, buildHeatmapTipData(tipTitle, cell, isFuture, ""));
          const cls = "hm-cell hm-matrix-cell hm-lvl-" + lvl + (isCur ? " is-current" : "") + (isFuture ? " is-future" : "");
          gridHtml += '<span class="' + cls + '" tabindex="0" data-hm-stage="' + stageId + '" data-hm-tip="' + tipIdx + '" aria-label="' + esc(tipTitle) + '"></span>';
        }
      });
      stageHtml =
        '<div class="hm-stage" data-hm-stage-wrap="' + stageId + '">' +
          '<div class="hm-matrix-scroll"><div class="hm-matrix-grid">' + gridHtml + "</div></div>" +
          '<div class="chart-tooltip hm-tooltip" data-hm-tooltip="' + stageId + '" role="tooltip"></div>' +
        "</div>";
    } else if (subMode === "schedule") {
      const matrix = (heatmap && Array.isArray(heatmap.weekdayHours) && heatmap.weekdayHours.length === 7)
        ? heatmap.weekdayHours
        : Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ totalTokens: 0, requestCount: 0, costUsd: null, unpricedEventCount: 0 })));
      const maxVal = Math.max(0, ...matrix.flat().map((c) => heatmapCellMetric(c, metric)));
      anyPriced = matrix.some((row) => row.some((c) => c && c.costUsd != null));

      let gridHtml = '<div class="hm-matrix-corner"></div>';
      for (let h = 0; h < 24; h++) {
        gridHtml += '<div class="hm-matrix-hr mono">' + (h % 3 === 0 ? pad(h) : "") + "</div>";
      }
      for (let dow = 0; dow < 7; dow++) {
        gridHtml += '<span class="hm-matrix-row-lbl">' + esc(weekdaysShort[dow] || "") + "</span>";
        for (let h = 0; h < 24; h++) {
          const cell = matrix[dow][h];
          const lvl = heatmapLevel(heatmapCellMetric(cell, metric), maxVal);
          const tipTitle = (weekdaysShort[dow] || "") + " " + pad(h) + ":00–" + pad(h + 1) + ":00";
          const tipIdx = registerHeatmapTip(stageId, buildHeatmapTipData(tipTitle, cell, false, ""));
          gridHtml += '<span class="hm-cell hm-matrix-cell hm-lvl-' + lvl + '" tabindex="0" data-hm-stage="' + stageId + '" data-hm-tip="' + tipIdx + '" aria-label="' + esc(tipTitle) + '"></span>';
        }
      }
      stageHtml =
        '<div class="hm-stage" data-hm-stage-wrap="' + stageId + '">' +
          '<div class="hm-matrix-scroll"><div class="hm-matrix-grid hm-matrix-grid-weekday">' + gridHtml + "</div></div>" +
          '<div class="chart-tooltip hm-tooltip" data-hm-tooltip="' + stageId + '" role="tooltip"></div>' +
        "</div>";
    } else {
      // 长周期按日日历：
      // - 30d 或 all(spanDays <= 42) -> 7 列全宽月历（100% 撑满，无缩角留白）
      // - all(43..180 天) -> 26 周（近半年）全宽 GitHub 周列墙
      // - all(181..371 天 / >1 年选定年份) -> 53 周全宽 GitHub 周列墙
      const todayDate = parseLocalDateKey(todayKey) || new Date();
      const useMonthTiles = u.range === "30d" || (u.range === "all" && spanDays <= 42);

      if (useMonthTiles) {
        isTileScale = true;
        const rangeStartDate = u.range === "30d"
          ? addLocalDays(todayDate, -29)
          : (diffLocalDays(earliestDate, formatLocalDateKey(addLocalDays(todayDate, -27))) < 0
            ? (parseLocalDateKey(earliestDate) || addLocalDays(todayDate, -27))
            : addLocalDays(todayDate, -27));
        const rangeStartKey = formatLocalDateKey(rangeStartDate);
        const gridStart = mondayOfWeek(rangeStartDate);
        const gridEnd = addLocalDays(mondayOfWeek(todayDate), 6);
        const totalSlots = diffLocalDays(formatLocalDateKey(gridStart), formatLocalDateKey(gridEnd)) + 1;

        const slots = [];
        for (let i = 0; i < totalSlots; i++) {
          const d = addLocalDays(gridStart, i);
          const dk = formatLocalDateKey(d);
          const inRange = dk >= rangeStartKey && dk <= todayKey;
          const cell = inRange ? (dayMap.get(dk) || null) : null;
          slots.push({ date: d, key: dk, dow: i % 7, inRange: inRange, isToday: dk === todayKey, cell: cell });
        }
        const maxVal = Math.max(0, ...slots.filter((s) => s.inRange).map((s) => heatmapCellMetric(s.cell, metric)));
        anyPriced = slots.some((s) => s.inRange && s.cell && s.cell.costUsd != null);

        const headHtml = '<div class="hm-month-head">' +
          weekdaysShort.map((w, idx) => '<span><span class="hm-wd-full">' + esc(w) + '</span><span class="hm-wd-short">' + esc(weekdaysCompact[idx] || w) + "</span></span>").join("") +
          "</div>";

        const tilesHtml = slots.map((s, idx) => {
          const dayNum = (s.date.getDate() === 1 || idx === 0) ? (s.date.getMonth() + 1) + "/" + s.date.getDate() : String(s.date.getDate());
          if (!s.inRange) {
            return '<div class="hm-day-tile hm-lvl-0 is-out"><div class="hm-tile-top"><span class="hm-tile-date mono">' + esc(dayNum) + "</span></div></div>";
          }
          const lvl = heatmapLevel(heatmapCellMetric(s.cell, metric), maxVal);
          const isSel = u.selectedDate === s.key;
          const valStr = fmtHeatmapTileVal(s.cell, metric);
          const tipTitle = s.key + " (" + (weekdaysShort[s.dow] || "") + ")";
          const hint = isSel ? t("tipClickFocused") : t("tipClickFocus24h");
          const tipIdx = registerHeatmapTip(stageId, buildHeatmapTipData(tipTitle, s.cell, false, hint));
          const cls = "hm-cell hm-day-tile hm-lvl-" + lvl + (s.isToday ? " is-today" : "") + (isSel ? " selected" : "");
          return (
            '<button type="button" class="' + cls + '" data-usage-date="' + esc(s.key) + '" aria-pressed="' + (isSel ? "true" : "false") + '" data-hm-stage="' + stageId + '" data-hm-tip="' + tipIdx + '" aria-label="' + esc(tipTitle) + '">' +
              '<div class="hm-tile-top"><span class="hm-tile-date mono">' + esc(dayNum) + "</span>" + (s.isToday ? '<i class="hm-today-dot" aria-hidden="true"></i>' : "") + "</div>" +
              '<div class="hm-tile-val mono">' + esc(valStr) + "</div>" +
            "</button>"
          );
        }).join("");

        stageHtml =
          '<div class="hm-stage" data-hm-stage-wrap="' + stageId + '">' +
            headHtml +
            '<div class="hm-month-grid">' + tilesHtml + "</div>" +
            '<div class="chart-tooltip hm-tooltip" data-hm-tooltip="' + stageId + '" role="tooltip"></div>' +
          "</div>";
      } else {
        // GitHub 周列贡献墙（26 周半年墙 或 53 周年度墙）
        let gridStart;
        let gridEnd;
        let boundStartKey;
        let boundEndKey;
        if (activeYear !== "rolling") {
          const yr = Number(activeYear);
          const jan1 = new Date(yr, 0, 1);
          const dec31 = new Date(yr, 11, 31);
          gridStart = mondayOfWeek(jan1);
          gridEnd = addLocalDays(mondayOfWeek(dec31), 6);
          boundStartKey = activeYear + "-01-01";
          boundEndKey = activeYear + "-12-31" < todayKey ? activeYear + "-12-31" : todayKey;
        } else {
          const targetWeeks = spanDays <= 180 ? 26 : 53;
          const endSunday = addLocalDays(mondayOfWeek(todayDate), 6);
          gridStart = addLocalDays(mondayOfWeek(todayDate), -(targetWeeks - 1) * 7);
          gridEnd = endSunday;
          boundStartKey = formatLocalDateKey(gridStart);
          boundEndKey = todayKey;
        }

        const totalDays = diffLocalDays(formatLocalDateKey(gridStart), formatLocalDateKey(gridEnd)) + 1;
        const weeksCount = Math.ceil(totalDays / 7);
        const slots = [];
        for (let i = 0; i < weeksCount * 7; i++) {
          const d = addLocalDays(gridStart, i);
          const dk = formatLocalDateKey(d);
          const inBounds = dk >= boundStartKey && dk <= boundEndKey;
          const cell = inBounds ? (dayMap.get(dk) || null) : null;
          slots.push({ date: d, key: dk, dow: i % 7, inBounds: inBounds, isToday: dk === todayKey, cell: cell });
        }

        const maxVal = Math.max(0, ...slots.filter((s) => s.inBounds).map((s) => heatmapCellMetric(s.cell, metric)));
        anyPriced = slots.some((s) => s.inBounds && s.cell && s.cell.costUsd != null);

        let prevMonth = -1;
        let lastLabeledWeek = -4;
        let monthsHtml = "";
        for (let w = 0; w < weeksCount; w++) {
          const firstSlot = slots[w * 7];
          const m = firstSlot.date.getMonth();
          const skipLeadingTail = w === 0 && firstSlot.date.getDate() > 20;
          const showLbl = !skipLeadingTail && m !== prevMonth && (w - lastLabeledWeek >= 3);
          if (showLbl) lastLabeledWeek = w;
          prevMonth = m;
          monthsHtml += '<span class="hm-cal-month">' + (showLbl ? esc(monthsShort[m] || "") : "") + "</span>";
        }

        const cellsHtml = slots.map((s) => {
          if (!s.inBounds) {
            return '<span class="hm-cal-cell hm-lvl-0 is-out" aria-hidden="true"></span>';
          }
          const lvl = heatmapLevel(heatmapCellMetric(s.cell, metric), maxVal);
          const isSel = u.selectedDate === s.key;
          const tipTitle = s.key + " (" + (weekdaysShort[s.dow] || "") + ")";
          const hint = isSel ? t("tipClickFocused") : t("tipClickFocus24h");
          const tipIdx = registerHeatmapTip(stageId, buildHeatmapTipData(tipTitle, s.cell, false, hint));
          const cls = "hm-cell hm-cal-cell hm-lvl-" + lvl + (s.isToday ? " is-today" : "") + (isSel ? " selected" : "");
          return '<button type="button" class="' + cls + '" data-usage-date="' + esc(s.key) + '" aria-pressed="' + (isSel ? "true" : "false") + '" data-hm-stage="' + stageId + '" data-hm-tip="' + tipIdx + '" aria-label="' + esc(tipTitle) + '"></button>';
        }).join("");

        const denseCls = weeksCount > 30 ? " is-dense" : "";
        stageHtml =
          '<div class="hm-stage" data-hm-stage-wrap="' + stageId + '">' +
            '<div class="hm-cal-scroll" data-hm-scroll-end="1">' +
              '<div class="hm-cal-layout' + denseCls + '" style="--hm-weeks:' + weeksCount + '">' +
                '<div class="hm-cal-months mono">' + monthsHtml + "</div>" +
                '<div class="hm-cal-weekdays">' +
                  "<span>" + esc(weekdaysCompact[0] || "") + "</span><span></span>" +
                  "<span>" + esc(weekdaysCompact[2] || "") + "</span><span></span>" +
                  "<span>" + esc(weekdaysCompact[4] || "") + "</span><span></span>" +
                  "<span>" + esc(weekdaysCompact[6] || "") + "</span>" +
                "</div>" +
                '<div class="hm-cal-grid">' + cellsHtml + "</div>" +
              "</div>" +
            "</div>" +
            '<div class="chart-tooltip hm-tooltip" data-hm-tooltip="' + stageId + '" role="tooltip"></div>' +
          "</div>";
      }
    }

    const isSummaryBar = !leftControls.length && !!shortSummaryHtml;
    if (isSummaryBar) {
      leftControls.push(shortSummaryHtml);
    }

    const controlsBarHtml =
      '<div class="hm-controls-bar' + (isSummaryBar ? " is-summary-bar" : "") + '">' +
        '<div class="hm-controls-left">' + leftControls.join("") + "</div>" +
        yearControlHtml +
        '<div class="hm-controls-right">' + metricToggleHtml + "</div>" +
      "</div>";

    const noPricedHtml = metric === "cost" && !anyPriced
      ? '<div class="hm-notice">' + esc(t("heatmapNoPricedData")) + "</div>"
      : "";

    const unassignedTokens = heatmap ? Number(heatmap.unassignedHourlyTokens || 0) : 0;
    const unassignedNoteHtml = showUnassigned && unassignedTokens > 0
      ? '<span class="hm-unassigned">' + esc(t("heatmapUnassignedNote", { tokens: fmtTokens(unassignedTokens) })) + "</span>"
      : "";

    const legendHtml =
      '<span class="hm-legend' + (isTileScale ? " is-tile-scale" : "") + '">' +
        esc(t("heatmapLegendLess")) +
        '<i class="hm-legend-sq hm-lvl-0"></i>' +
        '<i class="hm-legend-sq hm-lvl-1"></i>' +
        '<i class="hm-legend-sq hm-lvl-2"></i>' +
        '<i class="hm-legend-sq hm-lvl-3"></i>' +
        '<i class="hm-legend-sq hm-lvl-4"></i>' +
        esc(t("heatmapLegendMore")) +
      "</span>";

    const hasSel = !!u.selectedDate;
    const legendEntries = Object.entries(topColors || {});
    const hourlyHtml = hasSel && hourlyView
      ? renderHourlyPanel(hourlyView, topColors, legendEntries, false)
      : "";

    return (
      '<section class="gh-box trend-box trend-box-heatmap">' +
        '<div class="gh-box-header">' +
          '<div class="box-head-left"><span class="box-title">' + esc(boxTitle) + "</span></div>" +
          '<div class="trend-head-right">' + buildChartModeToggle() + "</div>" +
        "</div>" +
        '<div class="hm-body">' +
          controlsBarHtml +
          noPricedHtml +
          stageHtml +
          '<div class="hm-footer">' +
            '<div class="hm-footer-left"><span>' + esc(footerHint) + "</span>" + unassignedNoteHtml + "</div>" +
            legendHtml +
          "</div>" +
        "</div>" +
        hourlyHtml +
      "</section>"
    );
  }

  /**
   * 渲染 GitHub Insights 风格原生 SVG 总量面积 + 同基线多模型折线图。
   * 每日趋势与 24 小时分时复用同一套几何与命中层逻辑：
   *   - 数据点横坐标按 (i + 0.5) / N 与 CSS Grid 命中列像素级对齐；
   *   - 所有模型曲线从同一 0 基线绘制，避免堆叠折线的斜率错觉。
   */
  function renderSvgLineChart(opts) {
    const items = opts.items || [];
    const n = items.length;
    if (!n) return "";

    const W = Math.max(290, document.documentElement.clientWidth - 40);
    const H = W < 520 ? 148 : opts.height || 176;
    const PAD_L = 50;
    const PAD_R = 14;
    const PAD_T = 14;
    const PAD_B = 26;
    const plotW = W - PAD_L - PAD_R;
    const plotH = H - PAD_T - PAD_B;
    const baseY = PAD_T + plotH;

    const rawMax = Math.max(0, ...items.map((it) => Number(it.totalTokens || 0)));
    const yMax = niceAxisMax(rawMax);
    const xAt = (i) => PAD_L + ((i + 0.5) * plotW) / n;
    const yAt = (val) => baseY - (Math.max(0, Number(val || 0)) / yMax) * plotH;

    const chartId = opts.chartId;
    const gradId = "grad-" + chartId;
    const legendEntries = opts.legendEntries || [];
    const topColors = opts.topColors || {};
    const selectedIdx = opts.selectedIdx != null ? opts.selectedIdx : -1;
    const peakIdx = opts.peakIdx != null ? opts.peakIdx : -1;
    const currentIdx = opts.currentIdx != null ? opts.currentIdx : -1;
    const activeEndIdx = (opts.activeEndIdx != null && opts.activeEndIdx >= 0) ? Math.min(n - 1, opts.activeEndIdx) : n - 1;

    // 1. 构建总量点集与各模型同基线点集（保留完整横轴坐标，今日图按 activeEndIdx 截断不向未来画假 0）
    const totalPts = items.map((it, i) => ({ x: xAt(i), y: yAt(it.totalTokens) }));
    const activeTotalPts = totalPts.slice(0, activeEndIdx + 1);
    const modelSeries = [];
    legendEntries.forEach(([modelName, color]) => {
      let hasData = false;
      const pts = items.map((it, i) => {
        const hit = (it.models || []).find((m) => m.model === modelName);
        const val = i <= activeEndIdx && hit ? Number(hit.totalTokens || 0) : 0;
        if (val > 0) hasData = true;
        return { x: xAt(i), y: yAt(val), val: val };
      });
      if (hasData) {
        modelSeries.push({ model: modelName, color: color, pts: pts });
      }
    });

    // 2. 注册每个列对应的 Tooltip 渲染数据，避免大段 JSON 塞进 DOM 属性
    chartTipRegistry[chartId] = items.map((it, i) => {
      if (it.isFuture) {
        return {
          title: it.tipTitle,
          totalTokens: 0,
          requestCount: 0,
          isFuture: true,
          rows: [],
          hint: "",
        };
      }
      const sortedModels = (it.models || []).slice().sort((a, b) => Number(b.totalTokens || 0) - Number(a.totalTokens || 0));
      const rows = sortedModels.slice(0, 4).map((m) => ({
        model: m.model,
        tokens: Number(m.totalTokens || 0),
        color: topColors[m.model] || OTHER_MODEL_COLOR,
      }));
      const restTok = sortedModels.slice(4).reduce((acc, m) => acc + Number(m.totalTokens || 0), 0);
      if (restTok > 0) {
        rows.push({ model: t("otherModel"), tokens: restTok, color: OTHER_MODEL_COLOR });
      }
      let hint = "";
      if (opts.clickable) {
        hint = i === selectedIdx ? t("tipClickFocused") : t("tipClickFocus24h");
      } else if (it.isCurrent) {
        hint = t("tipCurrentHourHint", { hour: it.xLabel });
      }
      return {
        title: it.tipTitle,
        totalTokens: Number(it.totalTokens || 0),
        requestCount: Number(it.requestCount || 0),
        isFuture: false,
        rows: rows,
        hint: hint,
      };
    });

    // 3. Y 轴网格线与标签（顶 / 中 / 0）
    const midY = PAD_T + plotH / 2;
    const gridSvg =
      '<line class="line-grid-line" x1="' + PAD_L + '" y1="' + PAD_T + '" x2="' + (W - PAD_R) + '" y2="' + PAD_T + '"></line>' +
      '<line class="line-grid-line" x1="' + PAD_L + '" y1="' + midY.toFixed(1) + '" x2="' + (W - PAD_R) + '" y2="' + midY.toFixed(1) + '"></line>' +
      '<line class="line-baseline" x1="' + PAD_L + '" y1="' + baseY + '" x2="' + (W - PAD_R) + '" y2="' + baseY + '"></line>' +
      '<text class="line-axis-text" x="' + (PAD_L - 8) + '" y="' + (PAD_T + 3) + '" text-anchor="end">' + esc(fmtTokens(yMax)) + "</text>" +
      '<text class="line-axis-text" x="' + (PAD_L - 8) + '" y="' + (midY + 3).toFixed(1) + '" text-anchor="end">' + esc(fmtTokens(yMax / 2)) + "</text>" +
      '<text class="line-axis-text" x="' + (PAD_L - 8) + '" y="' + (baseY + 3) + '" text-anchor="end">0</text>';

    // 4. 选中日聚焦列 / 峰值参考线 / 当前实时时段参考线
    let focusSvg = "";
    const colW = plotW / n;
    if (selectedIdx >= 0 && selectedIdx < n) {
      const fx = xAt(selectedIdx);
      const bandX = PAD_L + selectedIdx * colW;
      focusSvg +=
        '<rect class="line-focus-band" x="' + bandX.toFixed(1) + '" y="' + PAD_T + '" width="' + colW.toFixed(1) + '" height="' + plotH + '"></rect>' +
        '<line class="line-focus-guide" x1="' + fx.toFixed(1) + '" y1="' + PAD_T + '" x2="' + fx.toFixed(1) + '" y2="' + baseY + '"></line>';
    } else if (peakIdx >= 0 && peakIdx < n && rawMax > 0) {
      const px = xAt(peakIdx);
      focusSvg += '<line class="line-peak-guide" x1="' + px.toFixed(1) + '" y1="' + PAD_T + '" x2="' + px.toFixed(1) + '" y2="' + baseY + '"></line>';
    }
    if (currentIdx >= 0 && currentIdx < n && currentIdx !== peakIdx) {
      const cx = xAt(currentIdx);
      focusSvg += '<line class="line-live-guide" x1="' + cx.toFixed(1) + '" y1="' + PAD_T + '" x2="' + cx.toFixed(1) + '" y2="' + baseY + '"></line>';
    }

    // 5. 总量渐变面积与轮廓线（仅绘制至 activeEndIdx，未来未到时段留白）
    const areaD = buildAreaPath(activeTotalPts, baseY, PAD_T);
    const totalLineD = buildMonotonePath(activeTotalPts, PAD_T, baseY);
    const totalSvg =
      (areaD ? '<path class="line-total-area" d="' + areaD + '" fill="url(#' + gradId + ')"></path>' : "") +
      (activeTotalPts.length >= 2 ? '<path class="line-total-stroke" d="' + totalLineD + '"></path>' : "");

    // 6. Top 4 模型同基线曲线与节点（当前进行中整点无论数值大小均强制展示节点）
    const dense = n > 14;
    const modelsSvg = modelSeries.map((ser) => {
      const activePts = ser.pts.slice(0, activeEndIdx + 1);
      const pathD = activePts.length >= 2 ? buildMonotonePath(activePts, PAD_T, baseY) : "";
      const dots = activePts.map((pt, i) => {
        if (pt.val <= 0) return "";
        const isFocus = i === selectedIdx || (selectedIdx < 0 && i === peakIdx);
        const isLive = i === currentIdx;
        if (dense && !isFocus && !isLive && pt.val < rawMax * 0.08) return "";
        const r = isFocus ? 4.2 : (isLive ? 3.2 : (dense ? 2.2 : 2.8));
        return (
          '<circle class="line-model-dot" data-model-line="' + esc(ser.model) + '"' +
            ' cx="' + pt.x.toFixed(1) + '" cy="' + pt.y.toFixed(1) + '" r="' + r + '" fill="' + ser.color + '"></circle>'
        );
      }).join("");
      return (
        (pathD ? '<path class="line-model-path" data-model-line="' + esc(ser.model) + '" d="' + pathD + '" stroke="' + ser.color + '"></path>' : "") +
        dots
      );
    }).join("");

    // 若选中、峰值或当前实时整点，在总量线上补清晰锚点
    let totalAnchorSvg = "";
    const anchorIdx = selectedIdx >= 0 ? selectedIdx : (activeTotalPts.length === 1 ? 0 : peakIdx);
    if (anchorIdx >= 0 && anchorIdx <= activeEndIdx && Number(items[anchorIdx].totalTokens || 0) > 0) {
      const ap = totalPts[anchorIdx];
      totalAnchorSvg += '<circle cx="' + ap.x.toFixed(1) + '" cy="' + ap.y.toFixed(1) + '" r="3.2" fill="#0969da" stroke="#ffffff" stroke-width="1.4"></circle>';
    }
    if (currentIdx >= 0 && currentIdx <= activeEndIdx) {
      const lp = totalPts[currentIdx];
      totalAnchorSvg +=
        '<circle class="line-live-halo" cx="' + lp.x.toFixed(1) + '" cy="' + lp.y.toFixed(1) + '" r="6.5"></circle>' +
        '<circle cx="' + lp.x.toFixed(1) + '" cy="' + lp.y.toFixed(1) + '" r="3.2" fill="#1a7f37" stroke="#ffffff" stroke-width="1.4"></circle>';
    }

    // 7. X 轴刻度标签（自动避让不重叠）
    const xStep = n <= 10 ? 1 : (n <= 18 ? 2 : Math.ceil(n / 8));
    const xLabelsSvg = items.map((it, i) => {
      let show = false;
      if (opts.labelFilter) {
        show = opts.labelFilter(it, i, n);
      } else if (n <= 10) {
        show = true;
      } else {
        show = i === 0 || i === n - 1 || i === selectedIdx || (i % xStep === 0 && (selectedIdx < 0 || Math.abs(i - selectedIdx) >= 2));
      }
      if (!show || !tickFits(i, n, plotW, selectedIdx, currentIdx, peakIdx, !!it.date)) return "";
      const isSel = i === selectedIdx || (selectedIdx < 0 && i === peakIdx && !!opts.highlightPeakLabel);
      const isLiveLbl = i === currentIdx && !isSel;
      return (
        '<text class="line-axis-text' + (isSel ? " is-selected" : "") + (isLiveLbl ? " is-current" : "") + '"' +
          ' x="' + xAt(i).toFixed(1) + '" y="' + (H - 7) + '" text-anchor="middle">' +
          esc(it.xLabel) + "</text>"
      );
    }).join("");

    // 8. 像素级对齐的 HTML 命中列（原生 button 支持点击、悬浮十字准线与键盘聚焦）
    const leftPct = ((PAD_L / W) * 100).toFixed(4);
    const rightPct = ((PAD_R / W) * 100).toFixed(4);
    const topPct = ((PAD_T / H) * 100).toFixed(4);
    const bottomPct = ((PAD_B / H) * 100).toFixed(4);

    const hitColsHtml = items.map((it, i) => {
      const isSel = i === selectedIdx;
      const dateAttr = it.date ? ' data-usage-date="' + esc(it.date) + '" aria-pressed="' + (isSel ? "true" : "false") + '"' : "";
      const roCls = it.date ? "" : " is-readonly";
      return (
        '<button type="button" class="line-hit-col' + roCls + (isSel ? " selected" : "") + '"' +
          dateAttr +
          ' data-chart-id="' + esc(chartId) + '" data-tip-idx="' + i + '" data-tip-count="' + n + '"' +
          ' aria-label="' + esc(t("tipAriaTotal", { title: it.tipTitle, total: fmtTokens(it.totalTokens) })) + '"></button>'
      );
    }).join("");

    return (
      '<div class="line-chart-scroll">' +
        '<div class="line-stage" data-line-stage="' + esc(chartId) + '">' +
          '<svg class="line-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(opts.ariaLabel || t("trendLineAria")) + '">' +
            "<defs>" +
              '<linearGradient id="' + gradId + '" x1="0" y1="0" x2="0" y2="1">' +
                '<stop offset="0%" stop-color="#0969da" stop-opacity="0.16"></stop>' +
                '<stop offset="100%" stop-color="#0969da" stop-opacity="0.01"></stop>' +
              "</linearGradient>" +
            "</defs>" +
            gridSvg +
            focusSvg +
            totalSvg +
            modelsSvg +
            totalAnchorSvg +
            xLabelsSvg +
          "</svg>" +
          '<div class="line-hit-layer" style="left:' + leftPct + "%;right:" + rightPct + "%;top:" + topPct + "%;bottom:" + bottomPct + "%;grid-template-columns:repeat(" + n + ',1fr);">' +
            hitColsHtml +
          "</div>" +
          '<div class="chart-tooltip" data-chart-tooltip="' + esc(chartId) + '" role="tooltip"></div>' +
        "</div>" +
      "</div>"
    );
  }

  function buildStackedSegments(modelsArr, total, legendEntries, topColors) {
    const buckets = {};
    let otherTok = 0;
    (modelsArr || []).forEach((item) => {
      if (topColors[item.model]) {
        buckets[item.model] = (buckets[item.model] || 0) + Number(item.totalTokens || 0);
      } else {
        otherTok += Number(item.totalTokens || 0);
      }
    });
    const segs = [];
    legendEntries.forEach(([m, col]) => {
      if (buckets[m] > 0 && total > 0) {
        segs.push('<span class="trend-seg" style="height:' + ((buckets[m] / total) * 100).toFixed(2) + "%;background:" + col + '"></span>');
      }
    });
    if (otherTok > 0 && total > 0) {
      segs.push('<span class="trend-seg" style="height:' + ((otherTok / total) * 100).toFixed(2) + "%;background:" + OTHER_MODEL_COLOR + '"></span>');
    }
    if (!segs.length && total > 0) {
      segs.push('<span class="trend-seg" style="height:100%;background:var(--accent)"></span>');
    }
    return segs.join("");
  }

  function renderHourlyPanel(hourlyView, topColors, legendEntries, standalone) {
    if (!hourlyView || !hourlyView.hours) return "";
    const hours = hourlyView.hours;
    const maxTok = Math.max(1, ...hours.map((h) => Number(h.totalTokens || 0)));
    const peakH = hourlyView.peakHour ? hourlyView.peakHour.hour : -1;
    const currentIdx = hourlyView.isToday && hourlyView.currentHour != null ? Number(hourlyView.currentHour) : -1;
    const currentBucket = currentIdx >= 0 && currentIdx < hours.length ? hours[currentIdx] : null;

    const metaChips = [
      '<span class="label label-accent mono">' + esc(hourlyView.date) + "</span>",
      '<span class="mono"><strong>' + esc(fmtTokens(hourlyView.totalTokens)) + "</strong> (" + esc(t("turnsCount", { count: hourlyView.requestCount })) + ")</span>",
    ];
    if (hourlyView.unassignedTokens > 0) {
      metaChips.push('<span class="muted">' + esc(t("unassignedHourly", { tokens: fmtTokens(hourlyView.unassignedTokens) })) + "</span>");
    }
    if (hourlyView.shareOfRangePercent != null) {
      metaChips.push('<span class="muted">' + esc(t("shareOfRange", { pct: hourlyView.shareOfRangePercent })) + "</span>");
    }
    if (hourlyView.vsDailyAvgPercent != null) {
      const sign = hourlyView.vsDailyAvgPercent >= 0 ? "+" : "";
      const cls = hourlyView.vsDailyAvgPercent >= 0 ? "label-ok" : "";
      metaChips.push('<span class="label ' + cls + ' mono">' + esc(t("vsDailyAvg", { pct: sign + hourlyView.vsDailyAvgPercent })) + "</span>");
    }
    if (hourlyView.peakHour) {
      metaChips.push('<span class="muted mono">' + esc(t("peakLabel", { label: hourlyView.peakHour.label, tokens: fmtTokens(hourlyView.peakHour.totalTokens) })) + "</span>");
    }
    if (currentBucket) {
      metaChips.push(
        '<span class="label label-ok mono" title="' + esc(t("liveHourTooltip")) + '">' +
          esc(t("liveHourInline", { label: currentBucket.label, tokens: fmtTokens(currentBucket.totalTokens) })) + "</span>"
      );
    }

    let bodyHtml = "";
    if (state.usage.chartMode === "heatmap") {
      bodyHtml = renderHeatmapHourlyStrip(
        standalone ? "hm-hourly-standalone" : "hm-hourly-inline",
        hourlyView.date,
        hours,
        state.usage.heatmapMetric || "tokens",
        hourlyView.isToday ? currentIdx : null,
        !!hourlyView.isToday
      ).html;
    } else if (state.usage.chartMode === "line") {
      const hourItems = hours.map((h) => {
        const endHour = h.endHour != null ? Number(h.endHour) : (Number(h.hour || 0) + 1);
        const tickLabel = h.tickLabel || String(endHour).padStart(2, "0");
        return {
          xLabel: tickLabel,
          tipTitle: hourlyView.date + " " + h.label,
          totalTokens: Number(h.totalTokens || 0),
          requestCount: Number(h.requestCount || 0),
          models: h.models || [],
          hour: h.hour,
          endHour: endHour,
          isCurrent: !!h.isCurrent,
          isFuture: !!h.isFuture,
        };
      });
      bodyHtml = renderSvgLineChart({
        chartId: standalone ? "hourly-standalone" : "hourly-inline",
        width: 920,
        height: standalone ? 164 : 124,
        items: hourItems,
        legendEntries: legendEntries,
        topColors: topColors,
        selectedIdx: -1,
        peakIdx: peakH,
        currentIdx: currentIdx,
        activeEndIdx: currentIdx >= 0 ? currentIdx : 23,
        clickable: false,
        highlightPeakLabel: true,
        ariaLabel: t("hourlyLineAria", { date: hourlyView.date }),
        labelFilter: (it) => {
          if (it.isCurrent) return true;
          if (it.hour === peakH && it.totalTokens > 0) return true;
          if (it.endHour % 3 === 0) {
            const nearPeak = peakH >= 0 && Math.abs(it.hour - peakH) <= 1;
            const nearCur = currentIdx >= 0 && Math.abs(it.hour - currentIdx) <= 1;
            return !nearPeak && !nearCur;
          }
          return false;
        },
      });
    } else {
      const colsHtml = hours.map((h) => {
        const total = Number(h.totalTokens || 0);
        const endHour = h.endHour != null ? Number(h.endHour) : (Number(h.hour || 0) + 1);
        const tickLabel = h.tickLabel || String(endHour).padStart(2, "0");
        const pct = total > 0 ? Math.max(4, Math.round((total / maxTok) * 100)) : 0;
        const isPeak = h.hour === peakH && total > 0;
        const isCur = !!h.isCurrent;
        const isFut = !!h.isFuture;
        const segsHtml = total > 0 ? buildStackedSegments(h.models, total, legendEntries, topColors) : "";
        const topDetail = (h.models || []).slice(0, 3).map((x) => x.model + " " + fmtTokens(x.totalTokens)).join(" · ");
        const tip = isFut
          ? t("futureHourTip", { date: hourlyView.date, label: h.label })
          : t("hourBarTip", { date: hourlyView.date, label: h.label, suffix: isCur ? t("liveHourSuffix") : "", total: fmtTokens(total), count: h.requestCount }) + (topDetail ? "\n" + topDetail : "");
        const showLabel = endHour % 3 === 0 || isPeak || isCur;

        return (
          '<div class="hour-col' + (total === 0 ? " is-empty" : "") + (isPeak ? " is-peak" : "") + (isCur ? " is-current" : "") + (isFut ? " is-future" : "") + '" title="' + esc(tip) + '">' +
            '<div class="hour-track">' +
              (total > 0 && !isFut ? '<div class="trend-stack" style="height:' + pct + '%">' + segsHtml + "</div>" : "") +
            "</div>" +
            '<span class="hour-label mono">' + (showLabel ? tickLabel : "") + "</span>" +
          "</div>"
        );
      }).join("");
      bodyHtml = '<div class="hourly-scroll"><div class="hourly-grid">' + colsHtml + "</div></div>";
    }

    if (standalone) {
      return '<div class="hourly-panel standalone">' + bodyHtml + "</div>";
    }

    return (
      '<div class="hourly-panel">' +
        '<div class="hourly-head">' +
          '<div class="hourly-meta">' +
            "<strong>" + esc(t("hourlyTitle")) + "</strong>" +
            metaChips.join("") +
          "</div>" +
          '<button type="button" class="btn btn-default btn-xs" data-usage-clear-date="1">' + esc(t("exitDayFocus")) + "</button>" +
        "</div>" +
        bodyHtml +
      "</div>"
    );
  }

  function renderStackedTrendBox(days, hourlyView, topColors, heatmap) {
    if (state.usage.chartMode === "heatmap") {
      return renderHeatmapBox(days, hourlyView, heatmap, topColors);
    }
    const legendEntries = Object.entries(topColors);
    const isLine = state.usage.chartMode === "line";
    const swatchCls = isLine ? "legend-swatch legend-swatch-line" : "legend-swatch";
    const legendHtml =
      '<div class="trend-head-right">' +
        '<div class="trend-legend">' +
          legendEntries.map(([m, col]) =>
            '<button type="button" class="legend-item legend-btn mono" data-usage-open-model="' + esc(m) + '" title="' + esc(t("legendHoverTitle", { model: m })) + '">' +
              '<span class="' + swatchCls + '" style="background:' + col + '"></span>' + esc(m) +
            "</button>"
          ).join("") +
          (isLine
            ? '<span class="legend-item" title="' + esc(t("legendTotalTitle")) + '"><span class="legend-swatch legend-swatch-line" style="background:rgba(9,105,218,0.45)"></span>' + esc(t("legendTotal")) + "</span>"
            : '<span class="legend-item"><span class="legend-swatch" style="background:' + OTHER_MODEL_COLOR + '"></span>' + esc(t("otherModel")) + "</span>") +
        "</div>" +
        buildChartModeToggle() +
      "</div>";

    // “今天”视角直接渲染今日 24 小时分时分布，把增量结论合并进顶栏，消除双标题与重复报数行
    if (state.usage.range === "today" && hourlyView) {
      const hours = hourlyView.hours || [];
      const curIdx = hourlyView.isToday && hourlyView.currentHour != null ? Number(hourlyView.currentHour) : -1;
      const curBucket = curIdx >= 0 && curIdx < hours.length ? hours[curIdx] : null;
      const headSummary = [];
      if (hourlyView.peakHour) {
        headSummary.push(
          '<span class="muted mono">' + esc(t("peakLabel", { label: hourlyView.peakHour.label, tokens: fmtTokens(hourlyView.peakHour.totalTokens) })) + "</span>"
        );
      }
      if (curBucket) {
        const curTick = curBucket.tickLabel || String((curBucket.hour || 0) + 1).padStart(2, "0");
        headSummary.push(
          '<span class="label label-ok mono" title="' + esc(t("liveHourTooltip")) + '">' +
            esc(t("liveHourToday", { label: curBucket.label, tick: curTick, tokens: fmtTokens(curBucket.totalTokens) })) + "</span>"
        );
      }
      return (
        '<section class="gh-box trend-box">' +
          '<div class="gh-box-header">' +
            '<div class="box-head-left">' +
              '<span class="box-title">' + esc(t("todayHourlyTitle")) + "</span>" +
              headSummary.join("") +
            "</div>" +
            legendHtml +
          "</div>" +
          renderHourlyPanel(hourlyView, topColors, legendEntries, true) +
        "</section>"
      );
    }

    if (!days || !days.length) {
      return (
        '<section class="gh-box trend-box">' +
          '<div class="gh-box-header"><span class="box-title">' + esc(t("dailyTrendTitle")) + "</span>" + legendHtml + "</div>" +
          '<div class="empty-box">' + esc(t("dailyTrendEmpty")) + "</div>" +
        "</section>"
      );
    }

    const hasSel = !!state.usage.selectedDate;
    let mainChartHtml = "";
    if (isLine) {
      const selectedIdx = days.findIndex((d) => d.date === state.usage.selectedDate);
      const dayItems = days.map((d) => ({
        date: d.date,
        xLabel: d.date.length >= 10 ? d.date.slice(5) : d.date,
        tipTitle: d.date,
        totalTokens: Number(d.totalTokens || 0),
        requestCount: Number(d.requestCount || 0),
        models: d.models || [],
      }));
      mainChartHtml =
        '<div class="trend-body trend-body-line">' +
          renderSvgLineChart({
            chartId: "daily-trend",
            width: 920,
            height: 176,
            items: dayItems,
            legendEntries: legendEntries,
            topColors: topColors,
            selectedIdx: selectedIdx,
            peakIdx: -1,
            clickable: true,
            ariaLabel: t("dailyLineAria"),
          }) +
        "</div>";
    } else {
      const maxTok = Math.max(1, ...days.map((d) => Number(d.totalTokens || 0)));
      const colsHtml = days.map((d) => {
        const total = Number(d.totalTokens || 0);
        const barPct = Math.max(3, Math.round((total / maxTok) * 100));
        const selected = state.usage.selectedDate === d.date;
        const shortDate = d.date.length >= 10 ? d.date.slice(5) : d.date;
        const segsHtml = buildStackedSegments(d.models, total, legendEntries, topColors);
        const topDetail = (d.models || []).slice(0, 3).map((x) => x.model + " " + fmtTokens(x.totalTokens)).join(" · ");
        const tip = t("dailyBarTip", { date: d.date, total: fmtTokens(total), count: d.requestCount }) + (topDetail ? "\n" + topDetail : "");

        return (
          '<button type="button" class="trend-col' + (selected ? " selected" : "") + '"' +
            ' data-usage-date="' + esc(d.date) + '" aria-pressed="' + (selected ? "true" : "false") + '" title="' + esc(tip) + '">' +
            '<span class="trend-top-val mono">' + esc(fmtTokens(total)) + "</span>" +
            '<span class="trend-track"><span class="trend-stack" style="height:' + barPct + '%">' + segsHtml + "</span></span>" +
            '<span class="trend-date mono">' + esc(shortDate) + "</span>" +
          "</button>"
        );
      }).join("");
      mainChartHtml = '<div class="trend-body"><div class="trend-bars' + (hasSel ? " has-selection" : "") + '">' + colsHtml + "</div></div>";
    }

    const hourlyHtml = hasSel && hourlyView
      ? renderHourlyPanel(hourlyView, topColors, legendEntries, false)
      : "";

    return (
      '<section class="gh-box trend-box">' +
        '<div class="gh-box-header">' +
          '<div class="box-head-left"><span class="box-title">' + esc(t("dailyTrendWithDays", { days: days.length })) + '</span><span class="muted">' +
            esc(hasSel ? t("dailyTrendFocusedHint") : t("dailyTrendDefaultHint")) +
          "</span></div>" +
          legendHtml +
        "</div>" +
        mainChartHtml +
        hourlyHtml +
      "</section>"
    );
  }

  function requestRows(visible) {
    const labels = usageLabels();
    const rows = visible.map((ev) => {
      const tot = Number(ev.inputTokens || 0) + Number(ev.cacheWriteTokens || 0) + Number(ev.outputTokens || 0) + Number(ev.reasoningTokens || 0);
      const proj = ev.projectName || "—";
      const br = ev.gitBranch ? '<span class="cell-sub mono">' + esc(ev.gitBranch) + "</span>" : "";
      return (
        "<tr>" +
          '<td data-label="' + esc(t("colTime")) + '" class="mono muted">' + esc(fmtTimeMs(ev.timestampMs, true)) + "</td>" +
          '<td data-label="' + esc(t("colSource")) + '"><span class="label">' + esc(labels.sources[ev.source] || ev.source) + "</span></td>" +
          '<td data-label="' + esc(t("colModel")) + '" class="mono">' + esc(ev.model || "unknown") + (ev.dataKind === "aggregate" ? esc(t("aggOnlySuffix")) : "") + "</td>" +
          '<td data-label="' + esc(t("colWorkspace")) + '">' + esc(proj) + br + "</td>" +
          '<td data-col="session" data-label="' + esc(t("colSession")) + '">' + esc(ev.sessionTitle || ev.sessionId || "—") + "</td>" +
          '<td data-label="' + esc(t("colToken")) + '" class="mono num">' + esc(tot.toLocaleString("en-US")) + '<span class="cell-sub">' + esc(t("inOutSub", { input: fmtTokens(ev.inputTokens), output: fmtTokens(ev.outputTokens) })) + "</span></td>" +
          '<td data-col="cost" data-label="' + esc(t("colRefCost")) + '" class="mono num muted">' + esc(fmtRefCost(ev.costUsd)) + "</td>" +
        "</tr>"
      );
    }).join("");

    return (
      '<div class="table-scroll"><table class="gh-table">' +
        "<thead><tr><th>" + esc(t("colTime")) + "</th><th>" + esc(t("colSource")) + "</th><th>" + esc(t("colModel")) + "</th><th>" + esc(t("colWorkspace")) + "</th><th>" + esc(t("colSession")) + '</th><th class="num">' + esc(t("colToken")) + '</th><th class="num">' + esc(t("colRefCost")) + "</th></tr></thead>" +
        "<tbody>" + rows + "</tbody>" +
      "</table></div>"
    );
  }

  function renderModelDetailBox(dash, detail) {
    const labels = usageLabels();
    const model = state.usage.detailModel;
    const row = (dash.models || []).find((m) => m.model === model);

    if (!row || !detail) {
      return (
        '<section class="gh-box">' +
          '<div class="gh-box-header">' +
            '<div class="box-head-left"><button type="button" class="btn btn-default btn-xs" data-usage-back="1">' + esc(t("backToModels")) + '</button><span class="box-title mono">' + esc(model) + "</span></div>" +
          "</div>" +
          '<div class="empty-box">' + esc(t("noModelRecords")) + "</div>" +
        "</section>"
      );
    }

    const srcRows = (detail.sources || []).map((sr) =>
      "<tr>" +
        '<td data-label="' + esc(t("colSource")) + '"><span class="label">' + esc(labels.sources[sr.source] || sr.source) + "</span></td>" +
        '<td data-label="' + esc(t("colToken")) + '" class="mono num">' + esc(fmtTokens(sr.totalTokens)) + "</td>" +
        '<td data-label="' + esc(t("colShare")) + '" class="mono num">' + esc(sr.sharePercent) + "%</td>" +
        '<td data-label="' + esc(t("colRequests")) + '" class="mono num">' + esc(sr.requestCount) + "</td>" +
      "</tr>"
    ).join("");

    const projRows = (detail.projects || []).map((pr) => {
      const cm = categoryMeta(pr.category);
      return (
        "<tr>" +
          '<td data-label="' + esc(t("colWorkspace")) + '"><div class="cell-main"><span class="label ' + cm.cls + '">' + esc(cm.label) + "</span><strong>" + esc(pr.projectName) + "</strong></div>" +
            (pr.gitBranches && pr.gitBranches.length ? '<span class="cell-sub mono">' + esc(pr.gitBranches.slice(0, 2).join(" · ")) + "</span>" : "") + "</td>" +
          '<td data-label="' + esc(t("colToken")) + '" class="mono num">' + esc(fmtTokens(pr.totalTokens)) + "</td>" +
          '<td data-label="' + esc(t("colRequests")) + '" class="mono num">' + esc(pr.requestCount) + "</td>" +
        "</tr>"
      );
    }).join("");

    return (
      '<section class="gh-box">' +
        '<div class="gh-box-header">' +
          '<div class="box-head-left">' +
            '<button type="button" class="btn btn-default btn-xs" data-usage-back="1">' + esc(t("back")) + "</button>" +
            '<span class="box-title mono">' + esc(row.model) + "</span>" +
            ((row.rawModels || []).length > 1 ? '<span class="muted mono">' + esc(t("mergedFrom", { models: row.rawModels.join(t("listSep")) })) + "</span>" : "") +
          "</div>" +
          '<span class="muted mono">' + esc(t("lastActivePrefix", { time: fmtTimeMs(row.lastUsedAt, false) })) + "</span>" +
        "</div>" +
        '<div class="detail-summary-strip mono">' +
          "<span>" + t("detailTotalWithShare", { total: esc(fmtTokens(row.totalTokens)), share: esc(row.sharePercent) }) + "</span>" +
          "<span>" + esc(t("detailInputWithHit", { input: fmtTokens(row.inputTokens), hit: row.cacheHitPercent })) + "</span>" +
          "<span>" + esc(t("detailOutputReasoning", { output: fmtTokens(row.outputTokens), reasoning: fmtTokens(row.reasoningTokens) })) + "</span>" +
          "<span>" + esc(t("detailTurnsProjects", { turns: row.requestCount, projects: row.projectCount })) + "</span>" +
          "<span>" + esc(t("detailRefCost", { cost: fmtRefCost(row.costUsd) })) + "</span>" +
        "</div>" +
        '<div style="padding:16px;" class="detail-split">' +
          '<div class="gh-box">' +
            '<div class="gh-box-header"><span class="box-title">' + esc(t("bySourceTitle")) + "</span></div>" +
            '<div class="table-scroll"><table class="gh-table"><thead><tr><th>' + esc(t("colSource")) + '</th><th class="num">' + esc(t("colToken")) + '</th><th class="num">' + esc(t("colShare")) + '</th><th class="num">' + esc(t("colRequests")) + "</th></tr></thead><tbody>" + srcRows + "</tbody></table></div>" +
          "</div>" +
          '<div class="gh-box">' +
            '<div class="gh-box-header"><span class="box-title">' + esc(t("byWorkspaceBranchTitle")) + "</span></div>" +
            '<div class="table-scroll"><table class="gh-table"><thead><tr><th>' + esc(t("colWorkspace")) + '</th><th class="num">' + esc(t("colToken")) + '</th><th class="num">' + esc(t("colRequests")) + "</th></tr></thead><tbody>" + projRows + "</tbody></table></div>" +
          "</div>" +
        "</div>" +
        '<div class="gh-box-header" style="border-top:1px solid var(--border);"><span class="box-title">' + esc(t("modelRequestsTitle", { total: pager?.data?.total ?? detail.requestsTotal })) + "</span></div>" +
        renderRequestPage() +
      "</section>"
    );
  }

  function renderProjectDetailBox(detail, topColors) {
    const labels = usageLabels();
    if (!detail) {
      return (
        '<section class="gh-box">' +
          '<div class="gh-box-header">' +
            '<div class="box-head-left"><button type="button" class="btn btn-default btn-xs" data-usage-back-project="1">' + esc(t("backToProjects")) + '</button><span class="box-title">' + esc(t("projectDetailTitle")) + "</span></div>" +
          "</div>" +
          '<div class="empty-box">' + esc(t("noProjectRecords")) + "</div>" +
        "</section>"
      );
    }

    const cm = categoryMeta(detail.category);
    const sum = detail.summary || {};

    const modelRows = (detail.models || []).map((row) => {
      const dotColor = topColors[row.model] || OTHER_MODEL_COLOR;
      const srcTxt = (row.sources || []).map((s) => labels.sources[s] || s).join(" · ");
      return (
        '<tr tabindex="0" class="clickable" data-usage-open-model="' + esc(row.model) + '">' +
          '<td data-label="' + esc(t("colModel")) + '"><div class="cell-main"><span class="legend-swatch" style="background:' + dotColor + '"></span><strong class="mono">' + esc(row.model) + "</strong></div>" +
            '<span class="cell-sub">' + esc(srcTxt) + "</span></td>" +
          '<td data-label="' + esc(t("colTokenShare")) + '" class="mono num">' + esc(fmtTokens(row.totalTokens)) + ' <span class="muted">' + esc(row.sharePercent) + "%</span></td>" +
          '<td data-label="' + esc(t("colTurns")) + '" class="mono num">' + esc(row.requestCount) + "</td>" +
        "</tr>"
      );
    }).join("");

    const branchRows = (detail.branches || []).map((br) =>
      "<tr>" +
        '<td data-label="' + esc(t("colBranch")) + '" class="mono">' + esc(br.branch) + "</td>" +
        '<td data-label="' + esc(t("colTokenShare")) + '" class="mono num">' + esc(fmtTokens(br.totalTokens)) + ' <span class="muted">' + esc(br.sharePercent) + "%</span></td>" +
        '<td data-label="' + esc(t("colTurns")) + '" class="mono num">' + esc(br.requestCount) + "</td>" +
      "</tr>"
    ).join("");

    return (
      '<section class="gh-box">' +
        '<div class="gh-box-header">' +
          '<div class="box-head-left">' +
            '<button type="button" class="btn btn-default btn-xs" data-usage-back-project="1">' + esc(t("back")) + "</button>" +
            '<span class="label ' + cm.cls + '">' + esc(cm.label) + "</span>" +
            '<span class="box-title">' + esc(detail.projectName) + "</span>" +
            (detail.projectPath ? '<span class="muted mono">' + esc(detail.projectPath) + "</span>" : "") +
          "</div>" +
          '<span class="muted mono">' + esc(t("modelsAndBranchesCount", { models: (detail.models || []).length, branches: (detail.branches || []).length })) + "</span>" +
        "</div>" +
        '<div class="detail-summary-strip mono">' +
          "<span>" + t("detailTotalOnly", { total: esc(fmtTokens(sum.totalTokens)) }) + "</span>" +
          "<span>" + esc(t("detailInputWithHit", { input: fmtTokens(sum.inputTokens), hit: sum.cacheHitPercent })) + "</span>" +
          "<span>" + esc(t("detailOutputReasoning", { output: fmtTokens(sum.outputTokens), reasoning: fmtTokens(sum.reasoningTokens) })) + "</span>" +
          "<span>" + esc(t("turnsCount", { count: sum.requestCount })) + "</span>" +
          "<span>" + esc(t("detailRefCost", { cost: fmtRefCost(sum.costUsd) })) + "</span>" +
        "</div>" +
        '<div style="padding:16px;" class="detail-split">' +
          '<div class="gh-box">' +
            '<div class="gh-box-header"><span class="box-title">' + esc(t("projectModelsTitle")) + '</span><span class="muted">' + esc(t("clickModelDrill")) + "</span></div>" +
            '<div class="table-scroll"><table class="gh-table"><thead><tr><th>' + esc(t("colModel")) + '</th><th class="num">' + esc(t("colTokenShare")) + '</th><th class="num">' + esc(t("colTurns")) + "</th></tr></thead><tbody>" +
              (modelRows || '<tr><td colspan="3" class="empty-box">' + esc(t("noData")) + "</td></tr>") +
            "</tbody></table></div>" +
          "</div>" +
          '<div class="gh-box">' +
            '<div class="gh-box-header"><span class="box-title">' + esc(t("gitBranchesTitle")) + "</span></div>" +
            '<div class="table-scroll"><table class="gh-table"><thead><tr><th>' + esc(t("colBranch")) + '</th><th class="num">' + esc(t("colTokenShare")) + '</th><th class="num">' + esc(t("colTurns")) + "</th></tr></thead><tbody>" +
              (branchRows || '<tr><td colspan="3" class="empty-box">' + esc(t("noBranchData")) + "</td></tr>") +
            "</tbody></table></div>" +
          "</div>" +
        "</div>" +
        '<div class="gh-box-header" style="border-top:1px solid var(--border);"><span class="box-title">' + esc(t("projectRequestsTitle", { total: pager?.data?.total ?? detail.requestsTotal })) + "</span></div>" +
        renderRequestPage() +
      "</section>"
    );
  }

  function sortRows(list, sortCfg, getter) {
    const dir = sortCfg.dir === "asc" ? 1 : -1;
    return list.slice().sort((a, b) => {
      const av = getter(a, sortCfg.key);
      const bv = getter(b, sortCfg.key);
      if (av === bv) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      return av < bv ? -dir : dir;
    });
  }

  function renderSortHeader(tableKind, key, label, sortCfg) {
    const active = sortCfg.key === key;
    const arrow = active ? (sortCfg.dir === "asc" ? "↑" : "↓") : "";
    return (
      '<button type="button" class="sort-btn' + (active ? " active" : "") + '" data-sort-table="' + esc(tableKind) + '" data-sort-key="' + esc(key) + '">' +
        esc(label) + (arrow ? "<span>" + arrow + "</span>" : "") +
      "</button>"
    );
  }

  function renderMainMultiViewBox(dash, topColors) {
    const labels = usageLabels();
    const u = state.usage;
    const models = dash.models || [];
    const projects = dash.projects || [];
    const sub = u.subView;

    let bodyHtml = "";
    if (sub === "models") {
      if (!models.length) {
        bodyHtml = '<div class="empty-box">' + esc(t("emptyModels")) + "</div>";
      } else {
        const sortedModels = sortRows(models, u.modelSort, (r, k) => {
          if (k === "genTokens") return Number(r.outputTokens || 0) + Number(r.reasoningTokens || 0);
          return r[k];
        });
        const rows = sortedModels.map((row) => {
          const dotColor = topColors[row.model] || OTHER_MODEL_COLOR;
          const srcTags = (row.sources || []).map((s) => '<span class="label">' + esc(labels.sources[s] || s) + "</span>").join(" ");
          return (
            '<tr tabindex="0" class="clickable" data-usage-open-model="' + esc(row.model) + '">' +
              '<td data-label="' + esc(t("colModel")) + '">' +
                '<div class="cell-main"><span class="legend-swatch" style="background:' + dotColor + '"></span><strong class="mono">' + esc(row.model) + "</strong> " + srcTags + "</div>" +
              "</td>" +
              '<td data-label="' + esc(t("colTotalToken")) + '" class="mono num">' +
                '<div class="share-box">' +
                  '<span><strong>' + esc(fmtTokens(row.totalTokens)) + '</strong> <span class="muted">' + esc(row.sharePercent) + "%</span></span>" +
                  '<span class="share-bar"><span class="share-bar-fill" style="width:' + Math.max(2, Math.min(100, Math.round(row.sharePercent || 0))) + "%;background:" + dotColor + '"></span></span>' +
                "</div>" +
              "</td>" +
              '<td data-label="' + esc(t("colInputCache")) + '" class="mono num">' + esc(fmtTokens(row.inputTokens)) + '<span class="cell-sub">' + esc(t("hitSub", { pct: row.cacheHitPercent })) + "</span></td>" +
              '<td data-label="' + esc(t("colOutputReasoning")) + '" class="mono num">' + esc(fmtTokens(row.outputTokens)) + (row.reasoningTokens ? '<span class="cell-sub">' + esc(t("reasoningSub", { tokens: fmtTokens(row.reasoningTokens) })) + "</span>" : "") + "</td>" +
              '<td data-col="requests" data-label="' + esc(t("colRequestsCount")) + '" class="mono num">' + esc(row.requestCount) + '<span class="cell-sub">' + esc(t("workspaceCountSub", { count: row.projectCount })) + "</span></td>" +
              '<td data-col="cost" data-label="' + esc(t("colRefCost")) + '" class="mono num muted">' + esc(fmtRefCost(row.costUsd)) + "</td>" +
              '<td data-label="' + esc(t("colLastActive")) + '" class="mono num muted">' + esc(fmtTimeMs(row.lastUsedAt, false)) + "</td>" +
            "</tr>"
          );
        }).join("");
        bodyHtml =
          '<div class="table-scroll"><table class="gh-table">' +
            "<thead><tr>" +
              "<th>" + esc(t("colModel")) + "</th>" +
              '<th class="num">' + renderSortHeader("models", "totalTokens", t("colTotalTokenShare"), u.modelSort) + "</th>" +
              '<th class="num">' + renderSortHeader("models", "inputTokens", t("colInputCacheShort"), u.modelSort) + "</th>" +
              '<th class="num">' + renderSortHeader("models", "genTokens", t("colOutputReasoning"), u.modelSort) + "</th>" +
              '<th class="num">' + renderSortHeader("models", "requestCount", t("colTurnsCount"), u.modelSort) + "</th>" +
              '<th class="num">' + renderSortHeader("models", "costUsd", t("colRefCost"), u.modelSort) + "</th>" +
              '<th class="num">' + renderSortHeader("models", "lastUsedAt", t("colLastActive"), u.modelSort) + "</th>" +
            "</tr></thead>" +
            "<tbody>" + rows + "</tbody>" +
          "</table></div>";
      }
    } else if (sub === "projects") {
      if (!projects.length) {
        bodyHtml = '<div class="empty-box">' + esc(t("emptyProjects")) + "</div>";
      } else {
        const totalTok = Math.max(1, Number((dash.summary && dash.summary.totalTokens) || 1));
        const sortedProjs = sortRows(projects, u.projectSort, (r, k) => r[k]);
        const rows = sortedProjs.map((pr) => {
          const cm = categoryMeta(pr.category);
          const share = Math.round(((pr.totalTokens || 0) * 1000) / totalTok) / 10;
          const srcTxt = (pr.sources || []).map((s) => labels.sources[s] || s).join(" · ");
          const brTxt = (pr.gitBranches || []).slice(0, 2).join(t("listSep")) + ((pr.gitBranches || []).length > 2 ? t("etcSuffix") : "");
          const pkey = pr.key || pr.projectPath || pr.projectName || "unknown";
          return (
            '<tr tabindex="0" class="clickable" data-usage-open-project="' + esc(pkey) + '">' +
              '<td data-label="' + esc(t("colWorkspace")) + '">' +
                '<div class="cell-main"><span class="label ' + cm.cls + '">' + esc(cm.label) + "</span><strong>" + esc(pr.projectName) + "</strong></div>" +
                (pr.projectPath ? '<span class="cell-sub mono">' + esc(pr.projectPath) + "</span>" : "") +
              "</td>" +
              '<td data-label="' + esc(t("colBranch")) + '" class="mono muted">' + esc(brTxt || "—") + "</td>" +
              '<td data-label="' + esc(t("colSource")) + '" class="muted">' + esc(srcTxt || "—") + "</td>" +
              '<td data-label="' + esc(t("colTotalToken")) + '" class="mono num">' +
                '<div class="share-box">' +
                  '<span><strong>' + esc(fmtTokens(pr.totalTokens)) + '</strong> <span class="muted">' + esc(share) + "%</span></span>" +
                  '<span class="share-bar"><span class="share-bar-fill" style="width:' + Math.max(2, Math.min(100, Math.round(share))) + '%"></span></span>' +
                "</div>" +
              "</td>" +
              '<td data-col="requests" data-label="' + esc(t("colTurnsCount")) + '" class="mono num">' + esc(pr.requestCount) + "</td>" +
              '<td data-label="' + esc(t("colLastActive")) + '" class="mono num muted">' + esc(fmtTimeMs(pr.lastUsedAt, false)) + "</td>" +
            "</tr>"
          );
        }).join("");
        bodyHtml =
          '<div class="table-scroll"><table class="gh-table">' +
            "<thead><tr>" +
              "<th>" + esc(t("colWorkspace")) + "</th><th>" + esc(t("colBranch")) + "</th><th>" + esc(t("colSource")) + "</th>" +
              '<th class="num">' + renderSortHeader("projects", "totalTokens", t("colTotalTokenShare"), u.projectSort) + "</th>" +
              '<th class="num">' + renderSortHeader("projects", "requestCount", t("colTurnsCount"), u.projectSort) + "</th>" +
              '<th class="num">' + renderSortHeader("projects", "lastUsedAt", t("colLastActive"), u.projectSort) + "</th>" +
            "</tr></thead>" +
            "<tbody>" + rows + "</tbody>" +
          "</table></div>";
      }
    } else {
      bodyHtml = renderRequestPage();
    }

    return (
      '<section class="gh-box">' +
        '<div class="gh-box-header">' +
          '<div class="subtab-bar" role="tablist" aria-label="' + esc(t("subviewAria")) + '">' +
            '<button type="button" class="subtab-btn' + (sub === "models" ? " active" : "") + '" data-usage-subview="models">' + esc(t("subviewModels")) + ' <span class="counter-pill mono">' + esc(models.length) + "</span></button>" +
            '<button type="button" class="subtab-btn' + (sub === "projects" ? " active" : "") + '" data-usage-subview="projects">' + esc(t("subviewProjects")) + ' <span class="counter-pill mono">' + esc(projects.length) + "</span></button>" +
            '<button type="button" class="subtab-btn' + (sub === "requests" ? " active" : "") + '" data-usage-subview="requests">' + esc(t("subviewRequests")) + ' <span class="counter-pill mono">' + esc(pager?.data?.total ?? dash.requestsTotal ?? 0) + "</span></button>" +
          "</div>" +
          '<span class="muted">' + esc(sub === "models" ? t("subviewModelsHint") : (sub === "projects" ? t("subviewProjectsHint") : t("subviewRequestsHint"))) + "</span>" +
        "</div>" +
        bodyHtml +
      "</section>"
    );
  }

  function drawWebView() {
    renderUsageToolbar();
    chartTipRegistry = {};
    heatmapTipRegistry = {};
    const body = document.getElementById("usage-body");
    const u = state.usage;

    if (u.loading && !u.data) {
      body.innerHTML = '<div class="gh-box skeleton-box">' + esc(t("loadingLocalUsage")) + "</div>";
      return;
    }

    if (!u.data || !u.data.dashboard) {
      body.innerHTML =
        '<div class="gh-box empty-box">' +
          esc(u.error || t("notLoadedYet")) +
          '<div style="margin-top:10px;"><button type="button" class="btn btn-default btn-sm" id="btn-usage-retry">' + esc(t("retry")) + "</button></div>" +
        "</div>";
      const retryBtn = document.getElementById("btn-usage-retry");
      if (retryBtn) retryBtn.addEventListener("click", () => loadUsage(false));
      return;
    }

    const dash = u.data.dashboard;
    const topColors = buildTopModelColors(dash.models);
    const pulseHtml = renderPulseStrip(dash.summary, u.data.scopeBreakdown);

    if (u.detailModel) {
      body.innerHTML = pulseHtml + renderModelDetailBox(dash, u.data.modelDetail);
    } else if (u.detailProject) {
      body.innerHTML = pulseHtml + renderProjectDetailBox(u.data.projectDetail, topColors);
    } else {
      body.innerHTML =
        pulseHtml +
        renderStackedTrendBox(dash.days, u.data.hourlyView, topColors, u.data.heatmap) +
        renderMainMultiViewBox(dash, topColors);
      // 窄侧栏横向周列贡献墙默认滚到最右侧（最近一周）
      if (typeof body.querySelectorAll === "function") {
        body.querySelectorAll('[data-hm-scroll-end="1"]').forEach((el) => {
          if (el.scrollWidth > el.clientWidth) el.scrollLeft = el.scrollWidth;
        });
      }
    }
  }


  function bindUsage() {
    // Tab 2 静态工具栏事件
    document.getElementById("btn-usage-refresh").addEventListener("click", () => loadUsage(true));

    document.querySelectorAll("[data-usage-range]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const r = btn.getAttribute("data-usage-range") || "today";
        if (state.usage.range === r) return;
        state.usage.range = r;
        state.usage.selectedDate = null;
        state.usage.heatmapYear = "rolling";

        loadUsage(false);
      });
    });

    document.querySelectorAll("[data-usage-scope]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sc = btn.getAttribute("data-usage-scope") || "all";
        if (state.usage.scope === sc) return;
        state.usage.scope = sc;

        loadUsage(false);
      });
    });

    document.getElementById("usage-model-search").addEventListener("input", (ev) => {
      const val = ev.target.value || "";
      if (state.usage.searchTimer) clearTimeout(state.usage.searchTimer);
      state.usage.searchTimer = setTimeout(() => {
        state.usage.searchTimer = null;
        state.usage.modelQuery = val;

        loadUsage(false);
      }, 150);
    });

    document.getElementById("btn-usage-reset").addEventListener("click", () => {
      clearTimeout(state.usage.searchTimer);
      state.usage.searchTimer = null;
      state.usage.range = "today";
      state.usage.scope = "all";
      state.usage.sources = [];
      state.usage.modelQuery = "";
      state.usage.selectedDate = null;
      state.usage.heatmapYear = "rolling";
      state.usage.detailModel = null;
      state.usage.detailProject = null;

      document.getElementById("usage-model-search").value = "";
      loadUsage(false);
    });

    // 委托点击事件
    document.body.addEventListener("click", (ev) => {
      const openModelRow = ev.target.closest("[data-usage-open-model]");
      if (openModelRow) {
        const m = openModelRow.getAttribute("data-usage-open-model");
        if (m) {
          state.usage.detailModel = m;
          state.usage.detailProject = null;

          loadUsage(false);
        }
        return;
      }

      const openProjRow = ev.target.closest("[data-usage-open-project]");
      if (openProjRow) {
        const pk = openProjRow.getAttribute("data-usage-open-project");
        if (pk) {
          state.usage.detailProject = pk;
          state.usage.detailModel = null;

          loadUsage(false);
        }
        return;
      }

      const btn = ev.target.closest("button");
      if (!btn) return;


      if (btn.getAttribute("data-page-action")) { navigatePage(btn); return; }
      const chartMode = btn.getAttribute("data-chart-mode");
      if (chartMode === "line" || chartMode === "bar" || chartMode === "heatmap") {
        if (state.usage.chartMode !== chartMode) {
          state.usage.chartMode = chartMode;
          saveChartMode(chartMode);
          renderUsageBody();
        }
        return;
      }

      const hmMetric = btn.getAttribute("data-hm-metric");
      if (hmMetric === "tokens" || hmMetric === "requests" || hmMetric === "cost") {
        if (state.usage.heatmapMetric !== hmMetric) {
          state.usage.heatmapMetric = hmMetric;
          saveHeatmapMetric(hmMetric);
          renderUsageBody();
        }
        return;
      }

      const hmSub = btn.getAttribute("data-hm-sub");
      if (hmSub === "calendar" || hmSub === "schedule") {
        if (state.usage.heatmapSubMode !== hmSub) {
          state.usage.heatmapSubMode = hmSub;
          renderUsageBody();
        }
        return;
      }

      const hmYear = btn.getAttribute("data-hm-year");
      if (hmYear) {
        if (state.usage.heatmapYear !== hmYear) {
          state.usage.heatmapYear = hmYear;
          renderUsageBody();
        }
        return;
      }

      const sortTable = btn.getAttribute("data-sort-table");
      if (sortTable) {
        const key = btn.getAttribute("data-sort-key");
        const cfg = sortTable === "projects" ? state.usage.projectSort : state.usage.modelSort;
        if (cfg.key === key) {
          cfg.dir = cfg.dir === "desc" ? "asc" : "desc";
        } else {
          cfg.key = key;
          cfg.dir = "desc";
        }
        renderUsageBody();
        return;
      }

      if (btn.getAttribute("data-usage-clear-date")) {
        state.usage.selectedDate = null;

        loadUsage(false);
        return;
      }

      if (btn.getAttribute("data-usage-back-project")) {
        state.usage.detailProject = null;
        state.usage.subView = "projects";

        loadUsage(false);
        return;
      }

      const srcPill = btn.getAttribute("data-usage-src-pill");
      if (srcPill) {
        if (srcPill === "all") {
          state.usage.sources = [];
        } else {
          const cur = state.usage.sources.slice();
          if (cur.includes(srcPill)) {
            state.usage.sources = cur.filter((s) => s !== srcPill);
          } else {
            state.usage.sources = cur.concat([srcPill]);
          }
        }

        loadUsage(false);
        return;
      }

      const removeSrc = btn.getAttribute("data-usage-remove-source");
      if (removeSrc) {
        state.usage.sources = state.usage.sources.filter((s) => s !== removeSrc);
        loadUsage(false);
        return;
      }

      if (btn.getAttribute("data-usage-remove-scope")) {
        state.usage.scope = "all";
        loadUsage(false);
        return;
      }

      if (btn.getAttribute("data-usage-remove-model")) {
        clearTimeout(state.usage.searchTimer);
        state.usage.searchTimer = null;
        state.usage.modelQuery = "";
        const searchEl = document.getElementById("usage-model-search");
        if (searchEl) searchEl.value = "";
        loadUsage(false);
        return;
      }

      if (btn.getAttribute("data-usage-clear-filters")) {
        clearTimeout(state.usage.searchTimer);
        state.usage.searchTimer = null;
        state.usage.scope = "all";
        state.usage.sources = [];
        state.usage.modelQuery = "";
        const searchEl = document.getElementById("usage-model-search");
        if (searchEl) searchEl.value = "";
        loadUsage(false);
        return;
      }

      const subView = btn.getAttribute("data-usage-subview");
      if (subView) {
        state.usage.subView = subView;

        renderUsageBody();
        return;
      }

      const usageDate = btn.getAttribute("data-usage-date");
      if (usageDate) {
        state.usage.selectedDate = state.usage.selectedDate === usageDate ? null : usageDate;

        loadUsage(false);
        return;
      }

      if (btn.getAttribute("data-usage-back")) {
        state.usage.detailModel = null;

        loadUsage(false);
        return;
      }


    });
    function showLineTooltip(hitCol) {
      const chartId = hitCol.getAttribute("data-chart-id");
      const idx = Number(hitCol.getAttribute("data-tip-idx"));
      const count = Math.max(1, Number(hitCol.getAttribute("data-tip-count") || "1"));
      const stage = hitCol.closest(".line-stage");
      if (!stage || !chartId || Number.isNaN(idx)) return;
      const tipEl = stage.querySelector('[data-chart-tooltip="' + chartId + '"]');
      const dataList = chartTipRegistry[chartId];
      if (!tipEl || !dataList || !dataList[idx]) return;

      const item = dataList[idx];
      const rowsHtml = item.isFuture
        ? '<div class="muted">' + esc(t("tipFutureBody")) + "</div>"
        : (item.rows.length
          ? item.rows.map((r) =>
              '<div class="chart-tip-row">' +
                '<span class="chart-tip-name mono"><span class="legend-swatch" style="background:' + r.color + '"></span>' + esc(r.model) + "</span>" +
                '<span class="chart-tip-val mono">' + esc(fmtTokens(r.tokens)) + "</span>" +
              "</div>"
            ).join("")
          : '<div class="muted">' + esc(t("tipEmptyBody")) + "</div>");

      tipEl.innerHTML =
        '<div class="chart-tip-head">' +
          '<span class="chart-tip-title mono">' + esc(item.title) + "</span>" +
          '<span class="chart-tip-total mono">' + (item.isFuture ? esc(t("tipFutureHead")) : esc(t("tipTotalCalls", { total: fmtTokens(item.totalTokens), count: item.requestCount }))) + "</span>" +
        "</div>" +
        '<div class="chart-tip-rows">' + rowsHtml + "</div>" +
        (item.hint ? '<div class="chart-tip-hint">' + esc(item.hint) + "</div>" : "");

      const stageRect = stage.getBoundingClientRect();
      const colRect = hitCol.getBoundingClientRect();
      const centerX = colRect.left - stageRect.left + colRect.width / 2;
      const flipLeft = idx >= count * 0.5;
      if (flipLeft) {
        tipEl.style.left = "auto";
        tipEl.style.right = Math.max(8, Math.round(stageRect.width - centerX + 12)) + "px";
      } else {
        tipEl.style.right = "auto";
        tipEl.style.left = Math.max(8, Math.round(centerX + 12)) + "px";
      }
      if (stageRect.width < 550) { tipEl.style.left = "0"; tipEl.style.right = "auto"; }
      tipEl.classList.add("visible");
    }

    function hideLineTooltip(stage) {
      if (!stage) return;
      const tipEl = stage.querySelector(".chart-tooltip");
      if (tipEl) tipEl.classList.remove("visible");
    }

    function setTrendHoverModel(trendBox, modelName) {
      if (!trendBox) return;
      if (!modelName) {
        trendBox.classList.remove("has-hover-model");
        trendBox.querySelectorAll(".is-hovered").forEach((el) => el.classList.remove("is-hovered"));
        return;
      }
      trendBox.classList.add("has-hover-model");
      trendBox.querySelectorAll("[data-model-line]").forEach((el) => {
        el.classList.toggle("is-hovered", el.getAttribute("data-model-line") === modelName);
      });
      trendBox.querySelectorAll(".legend-btn[data-usage-open-model]").forEach((el) => {
        el.classList.toggle("is-hovered", el.getAttribute("data-usage-open-model") === modelName);
      });
    }

    function showHeatmapTooltip(cellEl) {
      const stageId = cellEl.getAttribute("data-hm-stage");
      const idx = Number(cellEl.getAttribute("data-hm-tip"));
      const stage = cellEl.closest(".hm-stage");
      if (!stage || !stageId || Number.isNaN(idx)) return;
      const tipEl = stage.querySelector('[data-hm-tooltip="' + stageId + '"]');
      const list = heatmapTipRegistry[stageId];
      const item = list && list[idx];
      if (!tipEl || !item) return;

      const bodyHtml = item.isFuture
        ? '<div class="muted">' + esc(t("heatmapFutureTip")) + "</div>"
        : '<div class="chart-tip-rows">' +
            '<div class="chart-tip-row"><span class="chart-tip-name">' + esc(t("heatmapMetricLabelTokens")) + '</span><span class="chart-tip-val mono">' + esc(fmtTokens(item.tokens)) + "</span></div>" +
            '<div class="chart-tip-row"><span class="chart-tip-name">' + esc(t("heatmapMetricLabelRequests")) + '</span><span class="chart-tip-val mono">' + esc(Number(item.requests || 0).toLocaleString()) + "</span></div>" +
            '<div class="chart-tip-row"><span class="chart-tip-name">' + esc(t("heatmapMetricLabelCost")) + '</span><span class="chart-tip-val mono">' + esc(item.costText) + (item.partialNote ? ' <span class="muted">(' + esc(item.partialNote) + ")</span>" : "") + "</span></div>" +
          "</div>";

      tipEl.innerHTML =
        '<div class="chart-tip-head"><span class="chart-tip-title mono">' + esc(item.title) + "</span></div>" +
        bodyHtml +
        (item.hint ? '<div class="chart-tip-hint">' + esc(item.hint) + "</div>" : "");

      const stageRect = stage.getBoundingClientRect();
      const cellRect = cellEl.getBoundingClientRect();
      const relX = cellRect.left - stageRect.left + cellRect.width / 2;
      const relY = cellRect.top - stageRect.top;
      if (relX > stageRect.width * 0.55) {
        tipEl.style.left = "auto";
        tipEl.style.right = Math.max(4, Math.round(stageRect.width - relX + 8)) + "px";
      } else {
        tipEl.style.right = "auto";
        tipEl.style.left = Math.max(4, Math.round(relX + 8)) + "px";
      }
      tipEl.style.top = Math.max(0, Math.round(relY - 6)) + "px";
      if (stageRect.width < 420) {
        tipEl.style.left = "0";
        tipEl.style.right = "auto";
      }
      tipEl.classList.add("visible");
    }

    function hideHeatmapTooltip(stage) {
      if (!stage) return;
      const tipEl = stage.querySelector(".hm-tooltip");
      if (tipEl) tipEl.classList.remove("visible");
    }

    const usageBodyEl = document.getElementById("usage-body");
    usageBodyEl.addEventListener("mouseover", (ev) => {
      const hitCol = ev.target.closest(".line-hit-col");
      if (hitCol) {
        showLineTooltip(hitCol);
        return;
      }
      const hmCell = ev.target.closest("[data-hm-tip]");
      if (hmCell) {
        showHeatmapTooltip(hmCell);
        return;
      }
      const legBtn = ev.target.closest(".legend-btn[data-usage-open-model]");
      if (legBtn) {
        const box = legBtn.closest(".trend-box");
        setTrendHoverModel(box, legBtn.getAttribute("data-usage-open-model"));
      }
    });

    usageBodyEl.addEventListener("mouseout", (ev) => {
      const fromStage = ev.target.closest(".line-stage");
      if (fromStage && (!ev.relatedTarget || !fromStage.contains(ev.relatedTarget))) {
        hideLineTooltip(fromStage);
      }
      const fromHmStage = ev.target.closest(".hm-stage");
      if (fromHmStage && (!ev.relatedTarget || !fromHmStage.contains(ev.relatedTarget))) {
        hideHeatmapTooltip(fromHmStage);
      }
      const fromLeg = ev.target.closest(".legend-btn[data-usage-open-model]");
      if (fromLeg && (!ev.relatedTarget || !fromLeg.contains(ev.relatedTarget))) {
        const nextLeg = ev.relatedTarget && ev.relatedTarget.closest && ev.relatedTarget.closest(".legend-btn[data-usage-open-model]");
        if (!nextLeg) {
          setTrendHoverModel(fromLeg.closest(".trend-box"), null);
        }
      }
    });

    usageBodyEl.addEventListener("focusin", (ev) => {
      const hitCol = ev.target.closest(".line-hit-col");
      if (hitCol) { showLineTooltip(hitCol); return; }
      const hmCell = ev.target.closest("[data-hm-tip]");
      if (hmCell) showHeatmapTooltip(hmCell);
    });

    usageBodyEl.addEventListener("focusout", (ev) => {
      const fromStage = ev.target.closest(".line-stage");
      if (fromStage && (!ev.relatedTarget || !fromStage.contains(ev.relatedTarget))) {
        hideLineTooltip(fromStage);
      }
      const fromHmStage = ev.target.closest(".hm-stage");
      if (fromHmStage && (!ev.relatedTarget || !fromHmStage.contains(ev.relatedTarget))) {
        hideHeatmapTooltip(fromHmStage);
      }
    });


  }
