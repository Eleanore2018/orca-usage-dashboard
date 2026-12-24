// 由 preview/build.mjs 从 renderer.js、pagination.js 与 bridge.js 打包生成。
(() => {
  "use strict";
// 侧栏纯展示与交互渲染器（无网络请求，仅渲染 Worker 下发的聚合视图）。
  const DEFAULT_SOURCE_LABELS = {
    antigravity: "Antigravity",
    claude: "Claude Code",
    codex: "Codex",
    opencode: "OpenCode",
    gemini: "Gemini CLI",
    pi: "Pi",
  };
  const DEFAULT_COST_KIND_LABELS = {
    reported: "实报",
    estimated: "参考估算",
    unpriced: "订阅/未计价",
  };
  const CATEGORY_META = {
    coding: { label: "仓库", cls: "label-accent" },
    bot: { label: "Bot", cls: "label-purple" },
    general: { label: "通用", cls: "" },
  };
  const MODEL_PALETTE = ["#0969da", "#8250df", "#1a7f37", "#bf8700"];
  const OTHER_MODEL_COLOR = "#8c959f";
  const CHART_MODE_STORAGE_KEY = "multi_model_usage_chart_mode";

  function readSavedChartMode() {
    try {
      const v = window.localStorage.getItem(CHART_MODE_STORAGE_KEY);
      return v === "bar" ? "bar" : "line";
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

  let chartTipRegistry = {};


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
      chartMode: readSavedChartMode(), // 'line' | 'bar'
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
      costKinds: lbs.costKinds || DEFAULT_COST_KIND_LABELS,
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
      errBox.textContent = "用量洞察加载失败：" + u.error;
      errBox.classList.remove("hidden");
    } else if (u.data && u.data.refreshError) {
      errBox.textContent = "部分扫描异常（保留上次缓存）：" + u.data.refreshError;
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
        '<button type="button" class="source-pill' + (allSelected ? " active" : "") + '" data-usage-src-pill="all">全部来源</button>';
      activeSources.forEach((src) => {
        const active = !allSelected && u.sources.includes(src);
        pillsHtml +=
          '<button type="button" class="source-pill' + (active ? " active" : "") + '" data-usage-src-pill="' + esc(src) + '">' +
          esc(labels.sources[src] || src) + "</button>";
      });
      if (missingNames.length) {
        pillsHtml += '<span class="muted" title="无可用记录：' + esc(missingNames.join("、")) + '">· ' + missingNames.length + " 无数据</span>";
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
      ? "仓库 " + codingPct + "% · Bot " + botPct + "%"
      : "当前场景共 " + (summary.activeModelCount || 0) + " 个活跃模型";

    const totalEv = (summary.pricedEventCount || 0) + (summary.unpricedEventCount || 0);
    const pct = totalEv > 0 ? ((summary.pricedEventCount || 0) * 100) / totalEv : 0;
    const pricedPct = pct > 99 && pct < 100 ? ">99" : pct > 0 && pct < 1 ? "<1" : Math.round(pct);
    const costDisplay = summary.costUsd != null ? fmtRefCost(summary.costUsd) : "未计价";
    const costSub = summary.costUsd != null
      ? "覆盖 " + pricedPct + "% · " + summary.unpricedEventCount + " 条未计价"
      : "当前没有可计价记录";

    return (
      '<section class="gh-box pulse-grid" aria-label="核心用量指标">' +
        '<div class="pulse-cell">' +
          '<span class="pulse-label">总 Token</span>' +
          '<span class="pulse-value mono">' + esc(fmtTokens(summary.totalTokens)) + "</span>" +
          '<span class="pulse-sub mono">复用 ' + esc(fmtTokens(summary.cachedInputTokens)) + " · 新增 " + esc(fmtTokens(netTokens)) + "</span>" +
        "</div>" +
        '<div class="pulse-cell">' +
          '<span class="pulse-label">缓存命中率</span>' +
          '<span class="pulse-value mono">' + esc(summary.cacheHitPercent) + "%</span>" +
          '<span class="pulse-sub mono">命中 ' + esc(fmtTokens(summary.cachedInputTokens)) + " / " + esc(fmtTokens(summary.inputTokens)) + "</span>" +
        "</div>" +
        '<div class="pulse-cell">' +
          '<span class="pulse-label">请求回合数</span>' +
          '<span class="pulse-value mono">' + esc(Number(summary.requestCount || 0).toLocaleString()) + "</span>" +
          '<span class="pulse-sub">' + esc(scopeSub) + "</span>" +
        "</div>" +
        '<div class="pulse-cell">' +
          '<span class="pulse-label">费用参考</span>' +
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
      '<div class="chart-mode-seg" role="group" aria-label="图表形态">' +
        '<button type="button" class="chart-mode-btn' + (mode === "line" ? " active" : "") + '" data-chart-mode="line" aria-pressed="' + (mode === "line" ? "true" : "false") + '">折线</button>' +
        '<button type="button" class="chart-mode-btn' + (mode === "bar" ? " active" : "") + '" data-chart-mode="bar" aria-pressed="' + (mode === "bar" ? "true" : "false") + '">柱状</button>' +
      "</div>"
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
        rows.push({ model: "其他", tokens: restTok, color: OTHER_MODEL_COLOR });
      }
      let hint = "";
      if (opts.clickable) {
        hint = i === selectedIdx ? "当前已聚焦 · 再次点击退出" : "点击聚焦当日 24h 分时";
      } else if (it.isCurrent) {
        hint = "当前时段进行中 · 实时累计至 " + it.xLabel + ":00";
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
          ' aria-label="' + esc(it.tipTitle + " 总计 " + fmtTokens(it.totalTokens)) + '"></button>'
      );
    }).join("");

    return (
      '<div class="line-chart-scroll">' +
        '<div class="line-stage" data-line-stage="' + esc(chartId) + '">' +
          '<svg class="line-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(opts.ariaLabel || "趋势折线图") + '">' +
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
      '<span class="mono"><strong>' + esc(fmtTokens(hourlyView.totalTokens)) + "</strong> (" + esc(hourlyView.requestCount) + " 回合)</span>",
    ];
    if (hourlyView.unassignedTokens > 0) {
      metaChips.push('<span class="muted">另有 ' + esc(fmtTokens(hourlyView.unassignedTokens)) + ' Token 仅有汇总，未分配到小时</span>');
    }
    if (hourlyView.shareOfRangePercent != null) {
      metaChips.push('<span class="muted">占当前周期 ' + esc(hourlyView.shareOfRangePercent) + "%</span>");
    }
    if (hourlyView.vsDailyAvgPercent != null) {
      const sign = hourlyView.vsDailyAvgPercent >= 0 ? "+" : "";
      const cls = hourlyView.vsDailyAvgPercent >= 0 ? "label-ok" : "";
      metaChips.push('<span class="label ' + cls + ' mono">较日均 ' + esc(sign + hourlyView.vsDailyAvgPercent) + "%</span>");
    }
    if (hourlyView.peakHour) {
      metaChips.push('<span class="muted mono">峰值 ' + esc(hourlyView.peakHour.label) + " (" + esc(fmtTokens(hourlyView.peakHour.totalTokens)) + ")</span>");
    }
    if (currentBucket) {

      metaChips.push(
        '<span class="label label-ok mono" title="当前进行中时段实时累计至右端点整点刻度">进行中 ' +
          esc(currentBucket.label) + " (" + esc(fmtTokens(currentBucket.totalTokens)) + ")</span>"
      );
    }

    let bodyHtml = "";
    if (state.usage.chartMode === "line") {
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
        ariaLabel: hourlyView.date + " 24 小时分时趋势折线图",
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
          ? hourlyView.date + " " + h.label + " · 尚未到达该时段"
          : hourlyView.date + " " + h.label + (isCur ? "（进行中）" : "") + " · " + fmtTokens(total) + " (" + h.requestCount + " 次)" + (topDetail ? "\n" + topDetail : "");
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
            '<strong>24 小时分时分布</strong>' +
            metaChips.join("") +
          "</div>" +
          '<button type="button" class="btn btn-default btn-xs" data-usage-clear-date="1">× 退出单日聚焦</button>' +
        "</div>" +
        bodyHtml +
      "</div>"
    );
  }

  function renderStackedTrendBox(days, hourlyView, topColors) {
    const legendEntries = Object.entries(topColors);
    const isLine = state.usage.chartMode === "line";
    const swatchCls = isLine ? "legend-swatch legend-swatch-line" : "legend-swatch";
    const legendHtml =
      '<div class="trend-head-right">' +
        '<div class="trend-legend">' +
          legendEntries.map(([m, col]) =>
            '<button type="button" class="legend-item legend-btn mono" data-usage-open-model="' + esc(m) + '" title="悬浮高亮曲线 · 点击下钻查看 ' + esc(m) + ' 详情">' +
              '<span class="' + swatchCls + '" style="background:' + col + '"></span>' + esc(m) +
            "</button>"
          ).join("") +
          (isLine
            ? '<span class="legend-item" title="淡蓝面积与虚线轮廓表示所有模型总消耗"><span class="legend-swatch legend-swatch-line" style="background:rgba(9,105,218,0.45)"></span>总计</span>'
            : '<span class="legend-item"><span class="legend-swatch" style="background:' + OTHER_MODEL_COLOR + '"></span>其他</span>') +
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
          '<span class="muted mono">峰值 ' + esc(hourlyView.peakHour.label) + " (" + esc(fmtTokens(hourlyView.peakHour.totalTokens)) + ")</span>"
        );
      }
      if (curBucket) {
        const curTick = curBucket.tickLabel || String((curBucket.hour || 0) + 1).padStart(2, "0");
        headSummary.push(
          '<span class="label label-ok mono" title="当前进行中时段实时累计至右端点整点刻度">进行中 ' +
            esc(curBucket.label) + " → " + esc(curTick) + "点 (" + esc(fmtTokens(curBucket.totalTokens)) + ")</span>"
        );
      }
      return (
        '<section class="gh-box trend-box">' +
          '<div class="gh-box-header">' +
            '<div class="box-head-left">' +
              '<span class="box-title">今日分时趋势</span>' +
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
          '<div class="gh-box-header"><span class="box-title">每日趋势</span>' + legendHtml + "</div>" +
          '<div class="empty-box">当前筛选下暂无按天趋势数据。</div>' +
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
            ariaLabel: "每日 Token 消耗趋势折线图",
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
        const tip = d.date + " · 总计 " + fmtTokens(total) + " (" + d.requestCount + " 次)" + (topDetail ? "\n" + topDetail : "");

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
          '<div class="box-head-left"><span class="box-title">每日趋势（' + esc(days.length) + ' 天）</span><span class="muted">' +
            (hasSel ? "已聚焦选中日，可直接点选其他日期对比" : "悬浮看明细 · 点击任意日期展开当日 24 小时分时") +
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
          '<td data-label="时间" class="mono muted">' + esc(fmtTimeMs(ev.timestampMs, true)) + "</td>" +
          '<td data-label="来源"><span class="label">' + esc(labels.sources[ev.source] || ev.source) + "</span></td>" +
          '<td data-label="模型" class="mono">' + esc(ev.model || "unknown") + (ev.dataKind === "aggregate" ? " · 仅汇总" : "") + "</td>" +
          '<td data-label="工作区">' + esc(proj) + br + "</td>" +
          '<td data-label="会话">' + esc(ev.sessionTitle || ev.sessionId || "—") + "</td>" +
          '<td data-label="Token" class="mono num">' + esc(tot.toLocaleString("en-US")) + '<span class="cell-sub">入 ' + esc(fmtTokens(ev.inputTokens)) + " · 出 " + esc(fmtTokens(ev.outputTokens)) + "</span></td>" +
          '<td data-label="等价参考" class="mono num muted">' + esc(fmtRefCost(ev.costUsd)) + "</td>" +
        "</tr>"
      );
    }).join("");

    return (
      '<div class="table-scroll"><table class="gh-table">' +
        '<thead><tr><th>时间</th><th>来源</th><th>模型</th><th>工作区</th><th>会话</th><th class="num">Token</th><th class="num">等价参考</th></tr></thead>' +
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
            '<div class="box-head-left"><button type="button" class="btn btn-default btn-xs" data-usage-back="1">← 返回模型排行</button><span class="box-title mono">' + esc(model) + "</span></div>" +
          "</div>" +
          '<div class="empty-box">当前筛选下无该模型记录。</div>' +
        "</section>"
      );
    }

    const srcRows = (detail.sources || []).map((sr) =>
      "<tr>" +
        '<td data-label="来源"><span class="label">' + esc(labels.sources[sr.source] || sr.source) + "</span></td>" +
        '<td data-label="Token" class="mono num">' + esc(fmtTokens(sr.totalTokens)) + "</td>" +
        '<td data-label="占比" class="mono num">' + esc(sr.sharePercent) + "%</td>" +
        '<td data-label="请求" class="mono num">' + esc(sr.requestCount) + "</td>" +
      "</tr>"
    ).join("");

    const projRows = (detail.projects || []).map((pr) => {
      const cm = CATEGORY_META[pr.category] || CATEGORY_META.general;
      return (
        "<tr>" +
          '<td data-label="工作区"><div class="cell-main"><span class="label ' + cm.cls + '">' + esc(cm.label) + "</span><strong>" + esc(pr.projectName) + "</strong></div>" +
            (pr.gitBranches && pr.gitBranches.length ? '<span class="cell-sub mono">' + esc(pr.gitBranches.slice(0, 2).join(" · ")) + "</span>" : "") + "</td>" +
          '<td data-label="Token" class="mono num">' + esc(fmtTokens(pr.totalTokens)) + "</td>" +
          '<td data-label="请求" class="mono num">' + esc(pr.requestCount) + "</td>" +
        "</tr>"
      );
    }).join("");

    return (
      '<section class="gh-box">' +
        '<div class="gh-box-header">' +
          '<div class="box-head-left">' +
            '<button type="button" class="btn btn-default btn-xs" data-usage-back="1">← 返回</button>' +
            '<span class="box-title mono">' + esc(row.model) + "</span>" +
            ((row.rawModels || []).length > 1 ? '<span class="muted mono">合并自 ' + esc(row.rawModels.join("、")) + "</span>" : "") +
          "</div>" +
          '<span class="muted mono">最近活跃 ' + esc(fmtTimeMs(row.lastUsedAt, false)) + "</span>" +
        "</div>" +
        '<div class="detail-summary-strip mono">' +
          "<span>总计 <strong>" + esc(fmtTokens(row.totalTokens)) + "</strong>（" + esc(row.sharePercent) + "%）</span>" +
          "<span>输入 " + esc(fmtTokens(row.inputTokens)) + "（命中 " + esc(row.cacheHitPercent) + "%）</span>" +
          "<span>输出 " + esc(fmtTokens(row.outputTokens)) + " · 推理 " + esc(fmtTokens(row.reasoningTokens)) + "</span>" +
          "<span>" + esc(row.requestCount) + " 回合 · " + esc(row.projectCount) + " 工作区</span>" +
          "<span>等价参考 " + esc(fmtRefCost(row.costUsd)) + "</span>" +
        "</div>" +
        '<div style="padding:16px;" class="detail-split">' +
          '<div class="gh-box">' +
            '<div class="gh-box-header"><span class="box-title">按来源分布</span></div>' +
            '<div class="table-scroll"><table class="gh-table"><thead><tr><th>来源</th><th class="num">Token</th><th class="num">占比</th><th class="num">请求</th></tr></thead><tbody>' + srcRows + "</tbody></table></div>" +
          "</div>" +
          '<div class="gh-box">' +
            '<div class="gh-box-header"><span class="box-title">按工作区与分支</span></div>' +
            '<div class="table-scroll"><table class="gh-table"><thead><tr><th>工作区</th><th class="num">Token</th><th class="num">请求</th></tr></thead><tbody>' + projRows + "</tbody></table></div>" +
          "</div>" +
        "</div>" +
        '<div class="gh-box-header" style="border-top:1px solid var(--border);"><span class="box-title">逐笔请求明细（共 ' + esc(pager?.data?.total ?? detail.requestsTotal) + " 条）</span></div>" +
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
            '<div class="box-head-left"><button type="button" class="btn btn-default btn-xs" data-usage-back-project="1">← 返回工作区</button><span class="box-title">工作区详情</span></div>' +
          "</div>" +
          '<div class="empty-box">当前筛选下无该工作区记录。</div>' +
        "</section>"
      );
    }

    const cm = CATEGORY_META[detail.category] || CATEGORY_META.general;
    const sum = detail.summary || {};

    const modelRows = (detail.models || []).map((row) => {
      const dotColor = topColors[row.model] || OTHER_MODEL_COLOR;
      const srcTxt = (row.sources || []).map((s) => labels.sources[s] || s).join(" · ");
      return (
        '<tr tabindex="0" class="clickable" data-usage-open-model="' + esc(row.model) + '">' +
          '<td data-label="模型"><div class="cell-main"><span class="legend-swatch" style="background:' + dotColor + '"></span><strong class="mono">' + esc(row.model) + "</strong></div>" +
            '<span class="cell-sub">' + esc(srcTxt) + "</span></td>" +
          '<td data-label="Token / 占比" class="mono num">' + esc(fmtTokens(row.totalTokens)) + ' <span class="muted">' + esc(row.sharePercent) + "%</span></td>" +
          '<td data-label="回合" class="mono num">' + esc(row.requestCount) + "</td>" +
        "</tr>"
      );
    }).join("");

    const branchRows = (detail.branches || []).map((br) =>
      "<tr>" +
        '<td data-label="分支" class="mono">' + esc(br.branch) + "</td>" +
        '<td data-label="Token / 占比" class="mono num">' + esc(fmtTokens(br.totalTokens)) + ' <span class="muted">' + esc(br.sharePercent) + "%</span></td>" +
        '<td data-label="回合" class="mono num">' + esc(br.requestCount) + "</td>" +
      "</tr>"
    ).join("");

    return (
      '<section class="gh-box">' +
        '<div class="gh-box-header">' +
          '<div class="box-head-left">' +
            '<button type="button" class="btn btn-default btn-xs" data-usage-back-project="1">← 返回</button>' +
            '<span class="label ' + cm.cls + '">' + esc(cm.label) + "</span>" +
            '<span class="box-title">' + esc(detail.projectName) + "</span>" +
            (detail.projectPath ? '<span class="muted mono">' + esc(detail.projectPath) + "</span>" : "") +
          "</div>" +
          '<span class="muted mono">' + esc((detail.models || []).length) + " 模型 · " + esc((detail.branches || []).length) + " 分支</span>" +
        "</div>" +
        '<div class="detail-summary-strip mono">' +
          "<span>总计 <strong>" + esc(fmtTokens(sum.totalTokens)) + "</strong></span>" +
          "<span>输入 " + esc(fmtTokens(sum.inputTokens)) + "（命中 " + esc(sum.cacheHitPercent) + "%）</span>" +
          "<span>输出 " + esc(fmtTokens(sum.outputTokens)) + " · 推理 " + esc(fmtTokens(sum.reasoningTokens)) + "</span>" +
          "<span>" + esc(sum.requestCount) + " 回合</span>" +
          "<span>等价参考 " + esc(fmtRefCost(sum.costUsd)) + "</span>" +
        "</div>" +
        '<div style="padding:16px;" class="detail-split">' +
          '<div class="gh-box">' +
            '<div class="gh-box-header"><span class="box-title">该工作区模型消耗构成</span><span class="muted">点击模型可继续下钻</span></div>' +
            '<div class="table-scroll"><table class="gh-table"><thead><tr><th>模型</th><th class="num">Token / 占比</th><th class="num">回合</th></tr></thead><tbody>' +
              (modelRows || '<tr><td colspan="3" class="empty-box">无数据</td></tr>') +
            "</tbody></table></div>" +
          "</div>" +
          '<div class="gh-box">' +
            '<div class="gh-box-header"><span class="box-title">Git 分支消耗排行</span></div>' +
            '<div class="table-scroll"><table class="gh-table"><thead><tr><th>分支</th><th class="num">Token / 占比</th><th class="num">回合</th></tr></thead><tbody>' +
              (branchRows || '<tr><td colspan="3" class="empty-box">无分支数据</td></tr>') +
            "</tbody></table></div>" +
          "</div>" +
        "</div>" +
        '<div class="gh-box-header" style="border-top:1px solid var(--border);"><span class="box-title">该工作区请求明细（共 ' + esc(pager?.data?.total ?? detail.requestsTotal) + " 条）</span></div>" +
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
        bodyHtml = '<div class="empty-box">当前筛选下暂无模型用量。</div>';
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
              '<td data-label="模型">' +
                '<div class="cell-main"><span class="legend-swatch" style="background:' + dotColor + '"></span><strong class="mono">' + esc(row.model) + "</strong> " + srcTags + "</div>" +
              "</td>" +
              '<td data-label="总 Token" class="mono num">' +
                '<div class="share-box">' +
                  '<span><strong>' + esc(fmtTokens(row.totalTokens)) + '</strong> <span class="muted">' + esc(row.sharePercent) + "%</span></span>" +
                  '<span class="share-bar"><span class="share-bar-fill" style="width:' + Math.max(2, Math.min(100, Math.round(row.sharePercent || 0))) + "%;background:" + dotColor + '"></span></span>' +
                "</div>" +
              "</td>" +
              '<td data-label="输入 / 缓存命中" class="mono num">' + esc(fmtTokens(row.inputTokens)) + '<span class="cell-sub">命中 ' + esc(row.cacheHitPercent) + "%</span></td>" +
              '<td data-label="输出 / 推理" class="mono num">' + esc(fmtTokens(row.outputTokens)) + (row.reasoningTokens ? '<span class="cell-sub">推理 ' + esc(fmtTokens(row.reasoningTokens)) + "</span>" : "") + "</td>" +
              '<td data-label="请求数" class="mono num">' + esc(row.requestCount) + '<span class="cell-sub">' + esc(row.projectCount) + " 工作区</span></td>" +
              '<td data-label="等价参考" class="mono num muted">' + esc(fmtRefCost(row.costUsd)) + "</td>" +
              '<td data-label="最近活跃" class="mono num muted">' + esc(fmtTimeMs(row.lastUsedAt, false)) + "</td>" +
            "</tr>"
          );
        }).join("");
        bodyHtml =
          '<div class="table-scroll"><table class="gh-table">' +
            "<thead><tr>" +
              "<th>模型</th>" +
              '<th class="num">' + renderSortHeader("models", "totalTokens", "总 Token / 占比", u.modelSort) + "</th>" +
              '<th class="num">' + renderSortHeader("models", "inputTokens", "输入 / 命中率", u.modelSort) + "</th>" +
              '<th class="num">' + renderSortHeader("models", "genTokens", "输出 / 推理", u.modelSort) + "</th>" +
              '<th class="num">' + renderSortHeader("models", "requestCount", "回合数", u.modelSort) + "</th>" +
              '<th class="num">' + renderSortHeader("models", "costUsd", "等价参考", u.modelSort) + "</th>" +
              '<th class="num">' + renderSortHeader("models", "lastUsedAt", "最近活跃", u.modelSort) + "</th>" +
            "</tr></thead>" +
            "<tbody>" + rows + "</tbody>" +
          "</table></div>";
      }
    } else if (sub === "projects") {
      if (!projects.length) {
        bodyHtml = '<div class="empty-box">当前筛选下暂无工作区记录。</div>';
      } else {
        const totalTok = Math.max(1, Number((dash.summary && dash.summary.totalTokens) || 1));
        const sortedProjs = sortRows(projects, u.projectSort, (r, k) => r[k]);
        const rows = sortedProjs.map((pr) => {
          const cm = CATEGORY_META[pr.category] || CATEGORY_META.general;
          const share = Math.round(((pr.totalTokens || 0) * 1000) / totalTok) / 10;
          const srcTxt = (pr.sources || []).map((s) => labels.sources[s] || s).join(" · ");
          const brTxt = (pr.gitBranches || []).slice(0, 2).join("、") + ((pr.gitBranches || []).length > 2 ? " 等" : "");
          const pkey = pr.key || pr.projectPath || pr.projectName || "unknown";
          return (
            '<tr tabindex="0" class="clickable" data-usage-open-project="' + esc(pkey) + '">' +
              '<td data-label="工作区">' +
                '<div class="cell-main"><span class="label ' + cm.cls + '">' + esc(cm.label) + "</span><strong>" + esc(pr.projectName) + "</strong></div>" +
                (pr.projectPath ? '<span class="cell-sub mono">' + esc(pr.projectPath) + "</span>" : "") +
              "</td>" +
              '<td data-label="分支" class="mono muted">' + esc(brTxt || "—") + "</td>" +
              '<td data-label="来源" class="muted">' + esc(srcTxt || "—") + "</td>" +
              '<td data-label="总 Token" class="mono num">' +
                '<div class="share-box">' +
                  '<span><strong>' + esc(fmtTokens(pr.totalTokens)) + '</strong> <span class="muted">' + esc(share) + "%</span></span>" +
                  '<span class="share-bar"><span class="share-bar-fill" style="width:' + Math.max(2, Math.min(100, Math.round(share))) + '%"></span></span>' +
                "</div>" +
              "</td>" +
              '<td data-label="回合数" class="mono num">' + esc(pr.requestCount) + "</td>" +
              '<td data-label="最近活跃" class="mono num muted">' + esc(fmtTimeMs(pr.lastUsedAt, false)) + "</td>" +
            "</tr>"
          );
        }).join("");
        bodyHtml =
          '<div class="table-scroll"><table class="gh-table">' +
            "<thead><tr>" +
              "<th>工作区</th><th>分支</th><th>来源</th>" +
              '<th class="num">' + renderSortHeader("projects", "totalTokens", "总 Token / 占比", u.projectSort) + "</th>" +
              '<th class="num">' + renderSortHeader("projects", "requestCount", "回合数", u.projectSort) + "</th>" +
              '<th class="num">' + renderSortHeader("projects", "lastUsedAt", "最近活跃", u.projectSort) + "</th>" +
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
          '<div class="subtab-bar" role="tablist" aria-label="用量明细维度">' +
            '<button type="button" class="subtab-btn' + (sub === "models" ? " active" : "") + '" data-usage-subview="models">按模型 <span class="counter-pill mono">' + esc(models.length) + "</span></button>" +
            '<button type="button" class="subtab-btn' + (sub === "projects" ? " active" : "") + '" data-usage-subview="projects">按工作区 <span class="counter-pill mono">' + esc(projects.length) + "</span></button>" +
            '<button type="button" class="subtab-btn' + (sub === "requests" ? " active" : "") + '" data-usage-subview="requests">请求明细 <span class="counter-pill mono">' + esc(pager?.data?.total ?? dash.requestsTotal ?? 0) + "</span></button>" +
          "</div>" +
          '<span class="muted">' + (sub === "models" ? "点击表头排序 · 点击模型行下钻详情" : (sub === "projects" ? "点击工作区行查看内部模型与分支构成" : "按时间倒序")) + "</span>" +
        "</div>" +
        bodyHtml +
      "</section>"
    );
  }

  function drawWebView() {
    renderUsageToolbar();
    chartTipRegistry = {};
    const body = document.getElementById("usage-body");
    const u = state.usage;

    if (u.loading && !u.data) {
      body.innerHTML = '<div class="gh-box skeleton-box">正在读取本机用量…</div>';
      return;
    }

    if (!u.data || !u.data.dashboard) {
      body.innerHTML =
        '<div class="gh-box empty-box">' +
          esc(u.error || "尚未加载用量数据") +
          '<div style="margin-top:10px;"><button type="button" class="btn btn-default btn-sm" id="btn-usage-retry">重试</button></div>' +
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
        renderStackedTrendBox(dash.days, u.data.hourlyView, topColors) +
        renderMainMultiViewBox(dash, topColors);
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
      if (chartMode === "line" || chartMode === "bar") {
        if (state.usage.chartMode !== chartMode) {
          state.usage.chartMode = chartMode;
          saveChartMode(chartMode);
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
        ? '<div class="muted">尚未到达该时段</div>'
        : (item.rows.length
          ? item.rows.map((r) =>
              '<div class="chart-tip-row">' +
                '<span class="chart-tip-name mono"><span class="legend-swatch" style="background:' + r.color + '"></span>' + esc(r.model) + "</span>" +
                '<span class="chart-tip-val mono">' + esc(fmtTokens(r.tokens)) + "</span>" +
              "</div>"
            ).join("")
          : '<div class="muted">该时段无调用记录</div>');

      tipEl.innerHTML =
        '<div class="chart-tip-head">' +
          '<span class="chart-tip-title mono">' + esc(item.title) + "</span>" +
          '<span class="chart-tip-total mono">' + (item.isFuture ? "未到时段" : esc(fmtTokens(item.totalTokens)) + " · " + esc(item.requestCount) + " 次") + "</span>" +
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

    const usageBodyEl = document.getElementById("usage-body");
    usageBodyEl.addEventListener("mouseover", (ev) => {
      const hitCol = ev.target.closest(".line-hit-col");
      if (hitCol) {
        showLineTooltip(hitCol);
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
      if (hitCol) showLineTooltip(hitCol);
    });

    usageBodyEl.addEventListener("focusout", (ev) => {
      const fromStage = ev.target.closest(".line-stage");
      if (fromStage && (!ev.relatedTarget || !fromStage.contains(ev.relatedTarget))) {
        hideLineTooltip(fromStage);
      }
    });


  }


// 三种明细共用分页。每次更换上下文都丢弃旧对象，迟到的响应不能写入新视图。
let pager = null;

/** 以本轮实际提交的筛选构造独立请求，翻页时不再读取变化中的控件。 */
function pageInput() {
  const input = { filter: { range: u.range, scope: u.scope, sources: [...u.sources],
    modelQuery: u.modelQuery, selectedDate: u.selectedDate } };
  if (u.detailModel) input.detailModel = u.detailModel;
  if (u.detailProject) input.detailProject = u.detailProject;
  return input;
}

function showingRequests() {
  return u.detailModel || u.detailProject || u.subView === "requests";
}

/** 只有打开明细时才固定首页。来源开关、滚动时间窗口或筛选变化使旧页失效。 */
function syncPager() {
  if (!u.data || !showingRequests()) {
    pager = null;
    return;
  }
  const input = pageInput();
  const key = JSON.stringify([input, u.data.enabledSources, new Date(u.data.dashboard.generatedAt).toDateString()]);
  if (pager?.key === key) return;
  pager = null;
  if (u.loading) return;
  pager = { key, input, data: null, busy: false, error: "", expired: false };
  void fetchPage(pager, 1, true);
}

/** 失败保留上次成功页。过期时显式要求重新加载，不能悄悄把新记录插入旧顺序。 */
async function fetchPage(view, page, reload) {
  view.busy = true;
  view.error = "";
  try {
    const input = { ...view.input, page };
    if (!reload) input.snapshotId = view.data.snapshotId;
    const result = await window.orca.plugin.request("getRequestPage", input);
    if (pager !== view) return;
    view.data = result;
    view.expired = false;
  } catch (error) {
    if (pager !== view) return;
    view.expired ||= String(error?.message || error).includes("过期");
    view.error = view.expired ? "明细已过期，请重新加载首页。" : "明细加载失败，请重试。";
  } finally {
    view.busy = false;
    if (pager === view) renderUsageBody();
  }
}

/** 顶部和底部使用相同的目标页计算，边界按钮保持键盘焦点。 */
function pageTargets(view) {
  const current = view.data?.page || 1;
  const last = Math.max(1, Math.ceil((view.data?.total || 0) / 50));
  return { first: 1, prev: current - 1, next: current + 1, last, reload: 1 };
}

function canNavigate(view, action, targets) {
  if (view.busy) return false;
  if (action === "reload") return true;
  const page = targets[action];
  return view.data && !view.expired && page >= 1 && page <= targets.last && page !== view.data.page;
}

/** 从表尾翻页后回到新页首行，焦点跟随同名控件。 */
function navigatePage(button) {
  if (!pager) return;
  const action = button.getAttribute("data-page-action");
  const targets = pageTargets(pager);
  if (!canNavigate(pager, action, targets)) return;
  const bottom = button.getAttribute("data-position") === "bottom";
  void fetchPage(pager, targets[action], action === "reload");
  renderUsageBody();
  if (bottom) {
    const target = document.querySelector('[data-position="top"][data-page-action="' + action + '"]');
    target?.focus({ preventScroll: true });
    target?.closest("nav")?.scrollIntoView({ block: "start" });
  }
}

/** 显示快照的条数和页码，避免后台新增记录导致页码跳动。 */
function renderRequestPage() {
  const view = pager;
  if (!view) return '<div class="empty-box" role="status">正在读取明细…</div>';
  const data = view.data;
  const targets = pageTargets(view);
  const labels = { first: "首页", prev: "上一页", next: "下一页", last: "末页", reload: "重新加载首页" };
  const button = (action, pos) => '<button type="button" class="btn btn-default btn-sm" data-page-action="' +
    action + '" data-position="' + pos + '" aria-disabled="' + !canNavigate(view, action, targets) + '">' + labels[action] + '</button>';
  const nav = pos => '<nav class="page-nav" aria-label="明细翻页' + (pos === "top" ? '顶部' : '底部') + '">' +
    ["first", "prev", "next", "last"].map(action => button(action, pos)).join("") + '</nav>';
  const note = view.busy ? "正在加载…" : data?.total ? '第 ' + data.page + ' / ' + targets.last + ' 页 · 共 ' + data.total + ' 条' : '暂无请求记录';
  return '<div class="page-head"><span role="status">' + note + '</span>' + button("reload", "top") + '</div>' +
    (view.error ? '<div role="alert" class="page-warning">' + view.error + '</div>' : '') +
    (data?.textClipped ? '<div class="page-warning">部分文本过长，已缩短显示。数值和条数完整。</div>' : '') +
    (data?.total > 50 ? nav("top") : '') +
    (data?.requests.length ? requestRows(data.requests) : '') +
    (data?.total > 50 ? nav("bottom") : '');
}


// 侧栏适配层。与展示渲染器协作，只经插件 Worker 取数。
const filterButton = document.getElementById("filters");
const options = document.getElementById("options");
const refreshButton = document.getElementById("btn-usage-refresh");
const external = document.getElementById("open-web");
const whatsNewCard = document.getElementById("whats-new-card");
const whatsNewClose = document.getElementById("btn-whats-new-close");
const whatsNewDismiss = document.getElementById("btn-whats-new-dismiss");
const whatsNewNotes = document.getElementById("btn-whats-new-notes");
const WHATS_NEW_KEY = "ui.whatsNewSeenVersion";
const WHATS_NEW_VERSION = "0.1.0";
const WHATS_NEW_URL = "https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.1.0";
const u = state.usage;
let pending = false;
let refreshing = false;
let externalUrl = null;
let whatsNewDismissing = false;

function syncExternalButton(rawUrl) {
  const next = typeof rawUrl === "string" && /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : null;
  externalUrl = next;
  if (external) external.hidden = !next;
}

/** 日期图刻度稀疏排列。相邻峰值与当前小时过近时只显示峰值。 */
function tickFits(i, count, width, selected, current, peak, daily) {
  const gap = Math.ceil(count * (daily ? 38 : 19) / width);
  if (daily) {
    if (i === selected) return true;
    const step = count <= 10 ? 1 : count <= 18 ? 2 : Math.ceil(count / 8);
    return (selected < 0 || Math.abs(i - selected) >= gap) &&
      (i === count - 1 || (count - 1 - i >= gap && i % (step * Math.ceil(gap / step)) === 0));
  }
  return i === peak || peak < 0 || Math.abs(i - peak) >= gap;
}

/** 仅展示已提交批次时间，失败时沿用旧时间。 */
function updateUsageTime(data) {
  const stamp = fmtTimeMs(data.lastSuccessfulRefreshMs, true);
  const meta = document.getElementById("usage-scan-meta");
  meta.textContent = "共享 · " + stamp.slice(-8);
  meta.title = "Orca 共享 · " + stamp + " · " + fmtTokens(data.totalCachedEvents) + " 条";
}

/** 重绘时按数据键恢复键盘位置，避免后台刷新把焦点移出列表。 */
function renderUsageBody() {
  syncPager();
  const active = document.activeElement;
  const key = active?.matches("button, tr.clickable") ? JSON.stringify(active.dataset) : null;
  const body = document.getElementById("usage-body");
  const previous = body.querySelector("[data-usage-back],[data-usage-back-project]");
  drawWebView();
  const statuses = u.data?.dashboard.sourceStatuses || [];
  const status = document.getElementById("source-status");
  status.textContent = statuses.filter(s => s.state === "read-failed" || s.errorMessage || s.state === "aggregate-only")
    .map(s => (usageLabels().sources[s.source] || s.source) + " · " +
      (s.errorMessage || (s.state === "read-failed" ? "读取失败" : "仅汇总"))).join("　");
  status.hidden = !status.textContent;
  const filtered = u.scope !== "all" || u.sources.length || u.modelQuery;
  filterButton.textContent = filtered ? "已筛选" : "筛选";
  filterButton.classList.toggle("selected", !!filtered);
  document.querySelectorAll(".seg-item,.source-pill,.chart-mode-btn,.subtab-btn").forEach(btn => {
    btn.setAttribute("aria-pressed", String(btn.classList.contains("active")));
  });
  if (key && !active.isConnected) {
    const controls = [...document.querySelectorAll("button, tr.clickable")];
    const target = controls.find(el => JSON.stringify(el.dataset) === key) ||
      body.querySelector("[data-usage-back],[data-usage-back-project]") ||
      (previous && body.querySelector(".subtab-btn.active"));
    target?.focus({ preventScroll: true });
  }
}

/** 筛选可取代旧查询。刷新在途时合并更新通知，不回放手动刷新。 */
async function loadUsage(force, silent = false) {
  if (force && refreshing) return;
  if (silent && (u.loading || refreshing || u.searchTimer)) {
    pending = true;
    return;
  }
  const seq = ++u.reqSeq;
  u.loading = true;
  if (!force && !silent) pager = null;
  if (force) {
    refreshing = true;
    refreshButton.textContent = "刷新中";
    refreshButton.setAttribute("aria-disabled", "true");
  }
  if (!u.data) renderUsageBody();
  try {
    const data = await window.orca.plugin.request("getInsightsPreview", {
      action: force ? "refresh" : "query",
      ...pageInput(), summaryOnly: true,
    });
    if (seq !== u.reqSeq) return;
    // 批次版本只反映来源变化。即使没有新增记录，滚动范围也会在本地零点平移。
    const unchanged = silent && !u.error && u.data && data.revision === u.data.revision &&
      new Date(data.dashboard.generatedAt).toDateString() === new Date(u.data.dashboard.generatedAt).toDateString() &&
      data.refreshError === u.data.refreshError && data.hourlyView?.date === u.data.hourlyView?.date &&
      data.hourlyView?.currentHour === u.data.hourlyView?.currentHour;
    u.data = data;
    u.error = null;
    syncExternalButton(data.externalDashboardUrl);
    if (!data.modelDetail) u.detailModel = null;
    if (!data.projectDetail) u.detailProject = null;
    u.loading = false;
    // 更新在途时切到明细，syncPager 会等待查询落定；版本未变化也必须启动首页。
    if (unchanged && (pager || !showingRequests())) updateUsageTime(data);
    else renderUsageBody();
  } catch (error) {
    if (seq !== u.reqSeq) return;
    u.error = String(error?.message || "").includes("缩小") ? "数据量较大，请缩小筛选范围" : "暂时无法读取数据，请重试";
    // 新筛选请求失败时不把上一个筛选结果放在新标签下。
    if (!silent && !force) {
      u.data = null;
      const meta = document.getElementById("usage-scan-meta");
      meta.textContent = "未加载";
      meta.removeAttribute("title");
    }
    u.loading = false;
    renderUsageBody();
  } finally {
    if (seq === u.reqSeq) u.loading = false;
    if (force) {
      refreshing = false;
      refreshButton.textContent = "刷新";
      refreshButton.removeAttribute("aria-disabled");
    }
    if (pending && !u.loading && !refreshing && !u.searchTimer) {
      pending = false;
      void loadUsage(false, true);
    }
  }
}

bindUsage();
// 仅在配置了有效 http/https 外部控制台地址时显示按钮；点击不传递筛选或会话数据。
let opening = false;
async function openExternalUrl(url) {
  if (opening || !url) return;
  opening = true;
  const notice = document.getElementById("web-notice");
  notice.textContent = "";
  try {
    const result = await window.orca.shell.openExternal(url);
    if (!result.opened) notice.textContent = result.reason === "cancelled" ? "已取消打开网页" : "请在浏览器打开 " + url;
  } catch {
    notice.textContent = "请在浏览器打开 " + url;
  } finally {
    notice.hidden = !notice.textContent;
    opening = false;
  }
}
external?.addEventListener("click", () => { void openExternalUrl(externalUrl); });

/** 版本首次打开时展示一次轻量引导卡，关闭后写入插件自有存储（不新增权限）。 */
async function initWhatsNew() {
  if (!whatsNewCard || typeof window.orca?.storage?.get !== "function") return;
  try {
    const seen = await window.orca.storage.get(WHATS_NEW_KEY);
    if (seen !== WHATS_NEW_VERSION && !whatsNewDismissing) whatsNewCard.hidden = false;
  } catch {
    // 存储读取异常时静默跳过引导卡，不影响主用量看板。
  }
}
function dismissWhatsNew() {
  if (!whatsNewCard || whatsNewDismissing) return;
  whatsNewDismissing = true;
  whatsNewCard.hidden = true;
  if (typeof window.orca?.storage?.set === "function") {
    void Promise.resolve(window.orca.storage.set(WHATS_NEW_KEY, WHATS_NEW_VERSION)).catch(() => {});
  }
}
whatsNewClose?.addEventListener("click", dismissWhatsNew);
whatsNewDismiss?.addEventListener("click", dismissWhatsNew);
whatsNewNotes?.addEventListener("click", () => { void openExternalUrl(WHATS_NEW_URL); });
void initWhatsNew();
filterButton.addEventListener("click", () => {
  options.hidden = !options.hidden;
  filterButton.setAttribute("aria-expanded", String(!options.hidden));
});
document.addEventListener("keydown", event => {
  const row = event.target.closest("tr.clickable");
  if (row && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
    row.click();
  } else if (event.key === "Escape" && !options.hidden) {
    filterButton.click();
    filterButton.focus();
  }
});
// 外层宽度变化后必须在绘制前调整 SVG 坐标，直接缩放宽屏画布会让侧栏刻度无法阅读。
let lastWidth = document.documentElement.clientWidth;
window.addEventListener("resize", () => {
  const width = document.documentElement.clientWidth;
  if (lastWidth === width) return;
  lastWidth = width;
  if (u.data) renderUsageBody();
});
/** Worker 无新记录时不广播整点。按本地钟表重新对齐，只查当前分时视图，不发起扫描。 */
function scheduleHour() {
  const now = new Date(Date.now());
  const elapsed = (now.getMinutes() * 60 + now.getSeconds()) * 1000 + now.getMilliseconds();
  u.timer = setTimeout(() => {
    scheduleHour();
    if (u.data?.hourlyView?.isToday) void loadUsage(false, true);
  }, 3600000 - elapsed);
}

// 隐藏时 Orca 默认销毁 HTML 面板，重开会从同一 Worker 获取最新视图。
scheduleHour();
const subscription = window.orca?.plugin?.on("dashboard.updated", () => loadUsage(false, true));
window.addEventListener("pagehide", () => {
  pager = null;
  u.reqSeq++;
  pending = false;
  clearTimeout(u.timer);
  clearTimeout(u.searchTimer);
  subscription?.dispose();
}, { once: true });
void loadUsage(false);

})();
