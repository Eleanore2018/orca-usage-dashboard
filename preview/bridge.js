// 侧栏适配层。与展示渲染器协作，只经插件 Worker 取数。
const filterButton = document.getElementById("filters");
const filterCountBadge = document.getElementById("filters-count");
const activeFiltersBar = document.getElementById("usage-active-filters");
const options = document.getElementById("options");
const langButton = document.getElementById("btn-usage-lang");
const refreshButton = document.getElementById("btn-usage-refresh");
const external = document.getElementById("open-web");
const whatsNewCard = document.getElementById("whats-new-card");
const whatsNewClose = document.getElementById("btn-whats-new-close");
const whatsNewDismiss = document.getElementById("btn-whats-new-dismiss");
const whatsNewNotes = document.getElementById("btn-whats-new-notes");
const updateBanner = document.getElementById("update-banner");
const updateBannerBadge = document.getElementById("update-banner-badge");
const updateBannerTitle = document.getElementById("update-banner-title");
const updateBannerSub = document.getElementById("update-banner-sub");
const updateBannerNow = document.getElementById("btn-update-now");
const updateBannerCopy = document.getElementById("btn-update-copy");
const updateBannerNotes = document.getElementById("btn-update-notes");
const updateBannerClose = document.getElementById("btn-update-close");
const updateBannerFeedback = document.getElementById("update-banner-feedback");
const updateBannerFeedbackMsg = document.getElementById("update-banner-feedback-msg");
const updateBannerCmd = document.getElementById("update-banner-cmd");
const WHATS_NEW_KEY = "ui.whatsNewSeenVersion";
const WHATS_NEW_VERSION = "0.2.4";
const WHATS_NEW_URL = "https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.4";
const DISMISSED_UPDATE_KEY = "ui.dismissedUpdateVersion";
const u = state.usage;
let pending = false;
let refreshing = false;
let externalUrl = null;
let whatsNewDismissing = false;
let currentUpdate = null;
let dismissedUpdateVersion = null;
let dismissedUpdateReady = false;
let copyFeedbackTimer = null;
let copyFeedbackState = "idle";
/** phase: idle | updating | updated | reloading | approval-required | dev-mode | cli-not-found | failed */
let updateAction = { phase: "idle", command: null, detail: "", updatedVersion: "" };

function activeUpdateCommand() {
  return updateAction.command || currentUpdate?.updateCommand || "";
}

function updateFeedbackText() {
  const version = updateAction.updatedVersion || currentUpdate?.latestVersion || "";
  if (updateAction.phase === "updated") return t("updateFeedbackUpdated", { version });
  if (updateAction.phase === "reloading") return t("updateFeedbackReloading");
  if (updateAction.phase === "approval-required") return t("updateFeedbackApproval");
  if (updateAction.phase === "dev-mode") return t("updateFeedbackDevMode");
  if (updateAction.phase === "cli-not-found") return t("updateFeedbackCliMissing");
  if (updateAction.phase === "failed") return t("updateFeedbackFailed", { detail: updateAction.detail || "error" });
  return "";
}

function renderUpdateBanner() {
  if (!updateBanner) return;
  const info = currentUpdate;
  const keepSuccessVisible = updateAction.phase === "updated" || updateAction.phase === "reloading";
  const shouldShow =
    keepSuccessVisible ||
    (Boolean(info && info.latestVersion) &&
      dismissedUpdateReady &&
      dismissedUpdateVersion !== info.latestVersion);
  updateBanner.hidden = !shouldShow;
  if (!shouldShow) return;
  const displayLatest = info?.latestVersion || updateAction.updatedVersion || "";
  const displayCurrent = info?.currentVersion || WHATS_NEW_VERSION;
  if (updateBannerBadge) updateBannerBadge.textContent = "↑ v" + displayLatest;
  if (updateBannerTitle) updateBannerTitle.textContent = t("updateBannerTitle", { latest: displayLatest });
  if (updateBannerSub) updateBannerSub.textContent = t("updateBannerCurrent", { current: displayCurrent });
  if (updateBannerNow) {
    const busy = updateAction.phase === "updating";
    const done = keepSuccessVisible;
    const isFailed = updateAction.phase === "failed";
    updateBannerNow.textContent = busy
      ? t("updateBannerUpdating")
      : done
        ? t("updateBannerUpdatedBtn")
        : isFailed
          ? t("updateBannerRetry")
          : t("updateBannerUpdateNow");
    updateBannerNow.disabled = busy || done;
    if (busy || done) updateBannerNow.setAttribute("aria-disabled", "true");
    else updateBannerNow.removeAttribute("aria-disabled");
  }
  const cmd = activeUpdateCommand();
  if (updateBannerCopy) {
    updateBannerCopy.textContent =
      copyFeedbackState === "copied"
        ? t("updateBannerCopied")
        : copyFeedbackState === "fallback"
          ? t("updateBannerCopyFallback")
          : t("updateBannerCopy");
    updateBannerCopy.title = cmd;
    updateBannerCopy.classList.toggle("is-copied", copyFeedbackState === "copied");
    updateBannerCopy.hidden = keepSuccessVisible || !cmd;
  }
  if (updateBannerNotes) {
    updateBannerNotes.textContent = t("updateBannerNotes");
    updateBannerNotes.hidden = !info?.releaseUrl;
  }
  if (updateBannerClose) {
    updateBannerClose.setAttribute("aria-label", t("updateBannerCloseAria", { latest: displayLatest }));
    updateBannerClose.disabled = updateAction.phase === "updating";
  }
  if (updateBannerFeedback) {
    const msg = updateFeedbackText();
    const showCmd =
      Boolean(cmd) &&
      (copyFeedbackState === "fallback" ||
        updateAction.phase === "approval-required" ||
        updateAction.phase === "dev-mode" ||
        updateAction.phase === "cli-not-found" ||
        updateAction.phase === "failed");
    updateBannerFeedback.hidden = !msg && !showCmd;
    updateBannerFeedback.classList.toggle("is-ok", keepSuccessVisible);
    updateBannerFeedback.classList.toggle("is-warn", !keepSuccessVisible && Boolean(msg));
    if (updateBannerFeedbackMsg) {
      updateBannerFeedbackMsg.textContent = msg;
      updateBannerFeedbackMsg.hidden = !msg;
    }
    if (updateBannerCmd) {
      updateBannerCmd.textContent = showCmd ? cmd : "";
      updateBannerCmd.title = showCmd ? cmd : "";
      updateBannerCmd.hidden = !showCmd;
    }
  }
}

function syncUpdateBanner(nextUpdate) {
  const normalized =
    nextUpdate &&
    typeof nextUpdate === "object" &&
    typeof nextUpdate.latestVersion === "string" &&
    nextUpdate.latestVersion.trim()
      ? nextUpdate
      : null;
  if (currentUpdate?.latestVersion !== normalized?.latestVersion) {
    clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = null;
    copyFeedbackState = "idle";
    if (updateAction.phase !== "updated" && updateAction.phase !== "reloading") {
      updateAction = { phase: "idle", command: null, detail: "", updatedVersion: "" };
    }
  }
  currentUpdate = normalized;
  renderUpdateBanner();
}

async function initDismissedUpdate() {
  if (!updateBanner || typeof window.orca?.storage?.get !== "function") {
    dismissedUpdateReady = true;
    renderUpdateBanner();
    return;
  }
  try {
    const saved = await window.orca.storage.get(DISMISSED_UPDATE_KEY);
    if (dismissedUpdateVersion === null && typeof saved === "string" && saved.trim()) {
      dismissedUpdateVersion = saved.trim();
    }
  } catch {
    // 存储读取异常时不阻断更新条展示
  } finally {
    dismissedUpdateReady = true;
    renderUpdateBanner();
  }
}

function dismissUpdateBanner() {
  if (updateAction.phase === "updating") return;
  const version = currentUpdate?.latestVersion || updateAction.updatedVersion;
  updateAction = { phase: "idle", command: null, detail: "", updatedVersion: "" };
  if (version && currentUpdate?.latestVersion) {
    dismissedUpdateVersion = version;
    dismissedUpdateReady = true;
    if (typeof window.orca?.storage?.set === "function") {
      void Promise.resolve(window.orca.storage.set(DISMISSED_UPDATE_KEY, version)).catch(() => {});
    }
  }
  renderUpdateBanner();
}

async function triggerPluginUpdate() {
  if (!currentUpdate || updateAction.phase === "updating" || updateAction.phase === "updated") return;
  if (typeof window.orca?.plugin?.request !== "function") return;
  const targetVersion = currentUpdate.latestVersion;
  const defaultCmd = currentUpdate.updateCommand;
  updateAction = { phase: "updating", command: null, detail: "", updatedVersion: targetVersion };
  renderUpdateBanner();
  try {
    const result = await window.orca.plugin.request("runPluginUpdate");
    const status = result?.status;
    if (status === "updated") {
      updateAction = {
        phase: "updated",
        command: null,
        detail: "",
        updatedVersion: result.updatedVersion || targetVersion,
      };
    } else if (status === "approval-required" || status === "dev-mode" || status === "cli-not-found") {
      updateAction = {
        phase: status,
        command: result.command || defaultCmd,
        detail: result.message || "",
        updatedVersion: targetVersion,
      };
    } else {
      updateAction = {
        phase: "failed",
        command: result?.command || defaultCmd,
        detail: result?.message || "unknown error",
        updatedVersion: targetVersion,
      };
    }
  } catch (error) {
    const msg = String(error?.message || error || "");
    // `orca plugin update` 在替换当前插件文件并重启 Worker 时，正在进行的请求通道可能被宿主主动断开。
    if (/dispos|closed|disconnect|terminat|restart|abort/i.test(msg)) {
      updateAction = { phase: "reloading", command: null, detail: "", updatedVersion: targetVersion };
    } else {
      updateAction = {
        phase: "failed",
        command: defaultCmd,
        detail: msg.slice(0, 120) || "request failed",
        updatedVersion: targetVersion,
      };
    }
  }
  renderUpdateBanner();
}

async function copyUpdateCommand() {
  const cmd = activeUpdateCommand();
  if (!cmd) return;
  let copied = false;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
      await navigator.clipboard.writeText(cmd);
      copied = true;
    }
  } catch {
    copied = false;
  }
  if (!copied && typeof document.createElement === "function" && typeof document.body?.appendChild === "function") {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = cmd;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      copied = typeof document.execCommand === "function" && document.execCommand("copy");
      textarea.remove();
    } catch {
      copied = false;
    }
  }
  copyFeedbackState = copied ? "copied" : "fallback";
  renderUpdateBanner();
  clearTimeout(copyFeedbackTimer);
  copyFeedbackTimer = setTimeout(() => {
    copyFeedbackTimer = null;
    copyFeedbackState = "idle";
    renderUpdateBanner();
  }, 2000);
}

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
  meta.textContent = t("scanSharedShort", { time: stamp.slice(-8) });
  meta.title = t("scanSharedTitle", { stamp, count: fmtTokens(data.totalCachedEvents) });
}

/** 同步筛选按钮激活计数与收起态已选条件条（抽屉展开时不重复显示 Chip）。 */
function syncFilterUi() {
  const labels = usageLabels();
  const trimmedModel = u.modelQuery.trim();
  const scopeLabelMap = { coding: t("scopeCoding"), bot: t("scopeBot") };
  const chips = [];
  u.sources.forEach((src) => {
    chips.push({
      keyLabel: t("filterGroupSource"),
      value: labels.sources[src] || src,
      attr: 'data-usage-remove-source="' + esc(src) + '"',
      mono: false,
    });
  });
  if (u.scope !== "all") {
    chips.push({
      keyLabel: t("filterGroupScope"),
      value: scopeLabelMap[u.scope] || u.scope,
      attr: 'data-usage-remove-scope="1"',
      mono: false,
    });
  }
  if (trimmedModel) {
    chips.push({
      keyLabel: t("filterGroupModel"),
      value: trimmedModel,
      attr: 'data-usage-remove-model="1"',
      mono: true,
    });
  }
  const activeCount = chips.length;
  filterButton.classList.toggle("selected", activeCount > 0);
  const filterAria = activeCount > 0 ? t("filterBtnActiveAria", { count: activeCount }) : t("filterBtnAria");
  filterButton.setAttribute("aria-label", filterAria);
  filterButton.setAttribute("title", filterAria);
  if (filterCountBadge) {
    filterCountBadge.textContent = String(activeCount);
    filterCountBadge.hidden = activeCount === 0;
  }
  if (activeFiltersBar) {
    const showChips = options.hidden && activeCount > 0;
    activeFiltersBar.hidden = !showChips;
    if (showChips) {
      activeFiltersBar.innerHTML =
        chips.map((c) => {
          const removeAria = t("removeFilterAria", { label: c.keyLabel, value: c.value });
          return (
            '<button type="button" class="filter-chip" ' + c.attr +
            ' title="' + esc(removeAria) + '" aria-label="' + esc(removeAria) + '">' +
              '<span class="filter-chip-key">' + esc(c.keyLabel) + "</span>" +
              '<span class="filter-chip-val' + (c.mono ? " mono" : "") + '">' + esc(c.value) + "</span>" +
              '<span class="filter-chip-x" aria-hidden="true">×</span>' +
            "</button>"
          );
        }).join("") +
        '<button type="button" class="filter-chips-clear" data-usage-clear-filters="1">' + esc(t("clearFilters")) + "</button>";
    } else {
      activeFiltersBar.innerHTML = "";
    }
  }
}

/** 重绘时按数据键恢复键盘位置，避免后台刷新把焦点移出列表。 */
function renderUsageBody() {
  syncPager();
  const active = document.activeElement;
  const wasChip = active?.matches?.(".filter-chip,.filter-chips-clear");
  const key = active?.matches("button, tr.clickable") ? JSON.stringify(active.dataset) : null;
  const body = document.getElementById("usage-body");
  const previous = body.querySelector("[data-usage-back],[data-usage-back-project]");
  drawWebView();
  const statuses = u.data?.dashboard.sourceStatuses || [];
  const status = document.getElementById("source-status");
  status.textContent = statuses.filter(s => s.state === "read-failed" || s.errorMessage || s.state === "aggregate-only")
    .map(s => (usageLabels().sources[s.source] || s.source) + " · " +
      (s.errorMessage || (s.state === "read-failed" ? t("srcReadFailed") : t("srcAggregateOnly")))).join("　");
  status.hidden = !status.textContent;
  syncFilterUi();
  document.querySelectorAll(".seg-item,.source-pill,.chart-mode-btn,.subtab-btn").forEach(btn => {
    btn.setAttribute("aria-pressed", String(btn.classList.contains("active")));
  });
  if (key && !active.isConnected) {
    const controls = [...document.querySelectorAll("button, tr.clickable")];
    const target = controls.find(el => JSON.stringify(el.dataset) === key) ||
      (wasChip && (activeFiltersBar?.querySelector(".filter-chip") || filterButton)) ||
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
    refreshButton.textContent = t("refreshing");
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
      data.hourlyView?.currentHour === u.data.hourlyView?.currentHour &&
      (data.updateAvailable?.latestVersion || null) === (u.data.updateAvailable?.latestVersion || null);
    u.data = data;
    u.error = null;
    syncExternalButton(data.externalDashboardUrl);
    syncUpdateBanner(data.updateAvailable || null);
    if (!data.modelDetail) u.detailModel = null;
    if (!data.projectDetail) u.detailProject = null;
    u.loading = false;
    // 更新在途时切到明细，syncPager 会等待查询落定；版本未变化也必须启动首页。
    if (unchanged && (pager || !showingRequests())) updateUsageTime(data);
    else renderUsageBody();
  } catch (error) {
    if (seq !== u.reqSeq) return;
    u.error = /缩小|narrow|too large/i.test(String(error?.message || "")) ? t("errTooLarge") : t("errReadFailed");
    // 新筛选请求失败时不把上一个筛选结果放在新标签下。
    if (!silent && !force) {
      u.data = null;
      const meta = document.getElementById("usage-scan-meta");
      meta.textContent = t("notLoaded");
      meta.removeAttribute("title");
    }
    u.loading = false;
    renderUsageBody();
  } finally {
    if (seq === u.reqSeq) u.loading = false;
    if (force) {
      refreshing = false;
      refreshButton.textContent = t("refresh");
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
    if (!result.opened) notice.textContent = result.reason === "cancelled" ? t("openWebCancelled") : t("openWebFallback", { url });
  } catch {
    notice.textContent = t("openWebFallback", { url });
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
updateBannerClose?.addEventListener("click", dismissUpdateBanner);
updateBannerNow?.addEventListener("click", () => { void triggerPluginUpdate(); });
updateBannerCopy?.addEventListener("click", () => { void copyUpdateCommand(); });
updateBannerNotes?.addEventListener("click", () => { void openExternalUrl(currentUpdate?.releaseUrl); });

/** 读取插件语言设置并与 Orca 宿主 locale 同步，切换时通知 Worker 更新状态栏。 */
async function syncLanguageFromSettings() {
  if (typeof window.orca?.locale === "string" && window.orca.locale.trim() && typeof window.orca?.storage?.set === "function") {
    void Promise.resolve(window.orca.storage.set(HOST_LOCALE_STORAGE_KEY, window.orca.locale.trim())).catch(() => {});
  }
  if (typeof window.orca?.settings?.get !== "function") return;
  try {
    const raw = await window.orca.settings.get(LANGUAGE_SETTING_KEY);
    const explicit = normalizeLangTag(raw);
    if (explicit) {
      saveLocalLang(explicit);
      setActiveLang(explicit, true);
    } else if (raw === "auto" || raw === "" || raw == null) {
      saveLocalLang(null);
      setActiveLang(detectAutoLang(), true);
    }
  } catch {
    // 设置读取异常时保持本地/宿主默认语言
  }
}

function toggleLanguage() {
  const next = currentLang() === "zh-CN" ? "en" : "zh-CN";
  saveLocalLang(next);
  setActiveLang(next, true);
  if (typeof window.orca?.settings?.set === "function") {
    void Promise.resolve(window.orca.settings.set(LANGUAGE_SETTING_KEY, next)).catch(() => {});
  }
}

langButton?.addEventListener("click", toggleLanguage);
applyStaticI18n();
syncFilterUi();
void syncLanguageFromSettings();
void initWhatsNew();
void initDismissedUpdate();
filterButton.addEventListener("click", () => {
  options.hidden = !options.hidden;
  filterButton.setAttribute("aria-expanded", String(!options.hidden));
  syncFilterUi();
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
const settingsSub = typeof window.orca?.settings?.onDidChange === "function"
  ? window.orca.settings.onDidChange(change => {
      if (!change || change.key === LANGUAGE_SETTING_KEY) void syncLanguageFromSettings();
    })
  : null;
window.addEventListener("pagehide", () => {
  pager = null;
  u.reqSeq++;
  pending = false;
  clearTimeout(u.timer);
  clearTimeout(u.searchTimer);
  clearTimeout(copyFeedbackTimer);
  subscription?.dispose();
  settingsSub?.dispose();
}, { once: true });
void loadUsage(false);
