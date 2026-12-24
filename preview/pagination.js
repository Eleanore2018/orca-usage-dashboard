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
    view.expired ||= /过期|expired/i.test(String(error?.message || error));
    view.error = view.expired ? t("pageExpiredError") : t("pageLoadError");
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
  if (!view) return '<div class="empty-box" role="status">' + esc(t("pageLoadingInit")) + "</div>";
  const data = view.data;
  const targets = pageTargets(view);
  const labels = { first: t("pageFirst"), prev: t("pagePrev"), next: t("pageNext"), last: t("pageLast"), reload: t("pageReload") };
  const button = (action, pos) => '<button type="button" class="btn btn-default btn-sm" data-page-action="' +
    action + '" data-position="' + pos + '" aria-disabled="' + !canNavigate(view, action, targets) + '">' + esc(labels[action]) + "</button>";
  const nav = pos => '<nav class="page-nav" aria-label="' + esc(pos === "top" ? t("pageNavTopAria") : t("pageNavBottomAria")) + '">' +
    ["first", "prev", "next", "last"].map(action => button(action, pos)).join("") + "</nav>";
  const note = view.busy ? t("pageLoading") : data?.total ? t("pageSummary", { page: data.page, last: targets.last, total: data.total }) : t("pageEmpty");
  return '<div class="page-head"><span role="status">' + esc(note) + "</span>" + button("reload", "top") + "</div>" +
    (view.error ? '<div role="alert" class="page-warning">' + esc(view.error) + "</div>" : "") +
    (data?.textClipped ? '<div class="page-warning">' + esc(t("pageTextClipped")) + "</div>" : "") +
    (data?.total > 50 ? nav("top") : "") +
    (data?.requests.length ? requestRows(data.requests) : "") +
    (data?.total > 50 ? nav("bottom") : "");
}
