// Mistral Vibe Gateway — Web Dashboard Client (strict CSP, zero inline JS, safe DOM rendering)

const state = {
  authenticated: false,
  activeTab: "accounts",
  overview: null,
  accounts: [],
  accountFilter: "",
  accountStatusFilter: "all",
  accountsPage: 1,
  accountsPageSize: 20,
  models: [],
  modelFilter: "",
  usageRange: "7d",
  usage: null,
  usageRecent: null,
  usageRecentPage: 1,
  usageRecentPageSize: 20,
  monitorWindow: "5m",
  monitor: null,
  keys: [],
  revealedKeyIds: new Set(),
  keysMeta: { staticKeyCount: 0, allowUnauthenticatedProxy: false },
  settings: null,
  pkceTargetAccountId: "",
  pkceAbort: null,
  accountTestAccountId: "",
  accountTestGeneration: 0,
};

const AUTO_REFRESH_MS = Object.freeze({ accounts: 15_000, usage: 15_000, monitor: 10_000, countdown: 1_000 });
const autoRefreshTimers = { accounts: null, usage: null, monitor: null, countdown: null };
let accountLoadPromise = null;
let usageLoadInFlight = false;
let usageLoadSequence = 0;
let monitorLoadInFlight = false;
let monitorLoadSequence = 0;

/* --- Safe DOM & Formatting Helpers --------------------------------------- */

function $(id) {
  return document.getElementById(id);
}

function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "className") {
        node.className = value;
      } else if (key === "dataset") {
        for (const [dk, dv] of Object.entries(value)) node.dataset[dk] = String(dv);
      } else if (key.startsWith("on") && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === "checked" || key === "disabled" || key === "value") {
        node[key] = value;
      } else if (value === true) {
        node.setAttribute(key, "");
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
  return node;
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function formatMoney(value, currency = "USD") {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const sym = currency === "EUR" ? "€" : currency === "GBP" ? "£" : "$";
  return sym + value.toFixed(2);
}

function formatCost(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value > 0 && value < 0.005) return "<$0.01";
  return "$" + value.toFixed(2);
}

function formatPercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(1)}%`;
}

function formatPrice(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  if (value === 0) return "$0";
  return "$" + (value < 0.1 ? value.toFixed(3) : value.toFixed(2));
}

function formatPriceLine(cost) {
  if (!cost || typeof cost !== "object") return "未定价";
  const parts = [];
  if (typeof cost.input === "number") parts.push(`${formatPrice(cost.input)} 入`);
  if (typeof cost.cacheRead === "number") parts.push(`${formatPrice(cost.cacheRead)} 缓存`);
  if (typeof cost.output === "number") parts.push(`${formatPrice(cost.output)} 出`);
  return parts.length > 0 ? parts.join(" · ") : "未定价";
}

function formatTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatDateTime(ms) {
  if (!ms || !Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatCountdown(untilMs) {
  const diff = Math.max(0, Math.ceil((untilMs - Date.now()) / 1000));
  const hours = Math.floor(diff / 3600);
  const minutes = Math.floor((diff % 3600) / 60);
  const seconds = diff % 60;
  if (hours > 0) {
    return [hours, minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":");
  }
  return [minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":");
}

function announce(message) {
  if (typeof document.ariaNotify === "function") {
    try {
      document.ariaNotify(message);
      return;
    } catch {
      // Fallback to live region below
    }
  }
  const live = $("live-status");
  if (live) {
    live.textContent = "";
    window.requestAnimationFrame(() => {
      live.textContent = message;
    });
  }
}

const SUPPORTS_POPOVER = Object.hasOwn(HTMLElement.prototype, "popover");
const MAX_VISIBLE_TOASTS = 5;
const activeToasts = [];

function ensureToastRegionOpen(region) {
  if (!region) return;
  if (SUPPORTS_POPOVER) {
    if (!region.hasAttribute("popover")) region.setAttribute("popover", "manual");
    try {
      if (region.matches(":popover-open")) region.hidePopover();
      region.showPopover();
    } catch {
      region.classList.add("is-open");
    }
  } else {
    region.classList.add("is-open");
  }
}

function closeToastRegionIfEmpty(region) {
  if (!region || activeToasts.length > 0) return;
  if (SUPPORTS_POPOVER) {
    try {
      if (region.matches(":popover-open")) region.hidePopover();
    } catch {
      // Already closed
    }
  }
  region.classList.remove("is-open");
}

function dismissToast(entry, { restoreFocus = false } = {}) {
  if (!entry || entry.closed) return;
  entry.closed = true;
  if (entry.timer !== null) {
    window.clearTimeout(entry.timer);
    entry.timer = null;
  }
  const idx = activeToasts.indexOf(entry);
  if (idx !== -1) activeToasts.splice(idx, 1);

  const hadFocus = entry.node.contains(document.activeElement);
  const region = $("toast-region");
  const removeNode = () => {
    entry.node.remove();
    closeToastRegionIfEmpty(region);
    if (restoreFocus && hadFocus) {
      const next = activeToasts[Math.min(idx, activeToasts.length - 1)];
      if (next?.closeBtn) {
        next.closeBtn.focus();
      } else if (entry.triggerEl && document.contains(entry.triggerEl) && typeof entry.triggerEl.focus === "function") {
        entry.triggerEl.focus();
      }
    }
  };

  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    removeNode();
  } else {
    entry.node.classList.add("is-leaving");
    window.setTimeout(removeNode, 190);
  }
}

function showToast(text, kind = "success", { durationMs } = {}) {
  const region = $("toast-region");
  if (!region) return;
  const safeKind = kind === "error" || kind === "info" ? kind : "success";
  const timeoutMs = Number.isFinite(durationMs) ? durationMs : safeKind === "error" ? 6_000 : 3_800;
  const iconGlyph = safeKind === "error" ? "!" : safeKind === "info" ? "i" : "✓";

  while (activeToasts.length >= MAX_VISIBLE_TOASTS) {
    dismissToast(activeToasts[0]);
  }

  const triggerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const entry = {
    node: null,
    closeBtn: null,
    triggerEl,
    timer: null,
    paused: false,
    closed: false,
  };

  const scheduleDismiss = () => {
    if (entry.closed || entry.paused || timeoutMs <= 0) return;
    if (entry.timer !== null) window.clearTimeout(entry.timer);
    entry.timer = window.setTimeout(() => {
      if (entry.node?.contains(document.activeElement)) {
        entry.paused = true;
        return;
      }
      dismissToast(entry);
    }, timeoutMs);
  };

  const pauseDismiss = () => {
    entry.paused = true;
    if (entry.timer !== null) {
      window.clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const resumeDismiss = (e) => {
    const nextFocus = e?.type === "focusout" ? e.relatedTarget : document.activeElement;
    if (nextFocus && entry.node?.contains(nextFocus)) return;
    entry.paused = false;
    scheduleDismiss();
  };

  const closeBtn = el(
    "button",
    {
      type: "button",
      className: "toast-close",
      "aria-label": "关闭通知",
      onClick: () => dismissToast(entry, { restoreFocus: true }),
    },
    "×",
  );

  const toastNode = el(
    "div",
    {
      className: `toast ${safeKind}`,
      role: safeKind === "error" ? "alert" : "status",
      onMouseEnter: pauseDismiss,
      onMouseLeave: resumeDismiss,
      onFocusIn: pauseDismiss,
      onFocusOut: resumeDismiss,
    },
    el("span", { className: "toast-icon", "aria-hidden": "true" }, iconGlyph),
    el("span", { className: "toast-message" }, text),
    closeBtn,
  );

  entry.node = toastNode;
  entry.closeBtn = closeBtn;
  activeToasts.push(entry);
  region.append(toastNode);
  ensureToastRegionOpen(region);
  announce(text);
  scheduleDismiss();
}

function showBanner(text, kind = "success") {
  showToast(text, kind);
}

/* --- API Helper ---------------------------------------------------------- */

async function api(url, init = {}) {
  const { headers: extraHeaders, ...rest } = init;
  const response = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
    ...rest,
    headers: {
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(extraHeaders ?? {}),
    },
  });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text.slice(0, 200) };
  }
  if (response.status === 401 && data?.code === "admin_auth_required") {
    enterLoginView();
    throw new Error("登录已失效，请重新登录。");
  }
  if (!response.ok) {
    throw new Error(data?.error || `HTTP ${response.status}`);
  }
  return data;
}

/* --- Dialog Helpers (Modern Web Guidance closedby fallback) -------------- */

function installDialogFallbacks() {
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close();
      });
    }
  }
  for (const btn of document.querySelectorAll("[data-close-dialog]")) {
    btn.addEventListener("click", () => {
      const dlg = $(btn.dataset.closeDialog);
      if (dlg?.open) dlg.close();
    });
  }
}

function confirmAction(title, message, okLabel = "确认删除") {
  const dlg = $("confirm-dialog");
  $("confirm-title").textContent = title;
  $("confirm-message").textContent = message;
  $("confirm-ok-btn").textContent = okLabel;
  dlg.returnValue = "";
  return new Promise((resolve) => {
    const onClose = () => {
      const result = dlg.returnValue === "confirm";
      dlg.returnValue = "";
      resolve(result);
    };
    dlg.addEventListener("close", onClose, { once: true });
    dlg.showModal();
  });
}

/* --- Secret Reveal Toggles ----------------------------------------------- */

function installSecretToggles() {
  for (const btn of document.querySelectorAll(".secret-toggle")) {
    btn.addEventListener("click", () => {
      const input = $(btn.dataset.toggleTarget);
      if (!input) return;
      const reveal = input.type === "password";
      input.type = reveal ? "text" : "password";
      btn.setAttribute("aria-pressed", String(reveal));
      btn.textContent = reveal ? "隐藏" : "显示";
      btn.setAttribute("aria-label", reveal ? "隐藏密钥" : "显示密钥");
    });
  }
}

/* --- View Switching ------------------------------------------------------ */

function enterLoginView() {
  stopAutoRefresh();
  state.authenticated = false;
  $("app-view").hidden = true;
  $("login-view").hidden = false;
  $("admin-token-input").focus();
}

function enterAppView() {
  state.authenticated = true;
  $("login-view").hidden = true;
  $("app-view").hidden = false;
  $("openai-endpoint-hint").textContent = `${window.location.origin}/v1`;
  renderConnectSnippet();
  startAutoRefresh();
}

function stopAutoRefresh() {
  for (const name of Object.keys(autoRefreshTimers)) {
    if (autoRefreshTimers[name] !== null) {
      window.clearInterval(autoRefreshTimers[name]);
      autoRefreshTimers[name] = null;
    }
  }
}

function startAutoRefresh() {
  stopAutoRefresh();
  autoRefreshTimers.accounts = window.setInterval(() => {
    if (state.authenticated && state.activeTab === "accounts" && !document.hidden) {
      void loadOverviewAndAccounts({ silent: true });
    }
  }, AUTO_REFRESH_MS.accounts);
  autoRefreshTimers.usage = window.setInterval(() => {
    if (state.authenticated && state.activeTab === "usage" && !document.hidden) {
      void loadUsage({ silent: true, background: true });
    }
  }, AUTO_REFRESH_MS.usage);
  autoRefreshTimers.monitor = window.setInterval(() => {
    if (state.authenticated && state.activeTab === "monitor" && !document.hidden) {
      void loadMonitor({ silent: true, background: true });
    }
  }, AUTO_REFRESH_MS.monitor);
  autoRefreshTimers.countdown = window.setInterval(() => {
    if (state.authenticated && state.activeTab === "accounts" && !document.hidden) {
      updateAccountCountdowns();
    }
  }, AUTO_REFRESH_MS.countdown);
}

function updateAccountCountdowns() {
  const nodes = [...document.querySelectorAll("[data-cooldown-until]")];
  let expired = false;
  for (const node of nodes) {
    const until = Number(node.dataset.cooldownUntil);
    const prefix = node.dataset.countdownPrefix || "";
    const remaining = formatCountdown(until);
    node.textContent = prefix + remaining;
    if (!until || remaining === "00:00") expired = true;
  }
  if (expired && nodes.length > 0) {
    for (const node of nodes) delete node.dataset.cooldownUntil;
    void loadOverviewAndAccounts({ silent: true });
  }
}

function refreshActiveTab() {
  if (!state.authenticated || document.hidden) return;
  if (state.activeTab === "accounts") void loadOverviewAndAccounts({ silent: true });
  if (state.activeTab === "monitor") void loadMonitor({ silent: true, background: true });
  if (state.activeTab === "usage") void loadUsage({ silent: true, background: true });
}

const PAGE_META = Object.freeze({
  accounts: { path: "/accounts", title: "账号池 · Mistral Vibe Gateway" },
  monitor: { path: "/monitor", title: "性能监控 · Mistral Vibe Gateway" },
  models: { path: "/models", title: "模型目录 · Mistral Vibe Gateway" },
  usage: { path: "/usage", title: "用量与成本 · Mistral Vibe Gateway" },
  gateway: { path: "/gateway", title: "网关与设置 · Mistral Vibe Gateway" },
});

function pageFromPath(pathname) {
  const norm = String(pathname || "/").replace(/\/+$/, "") || "/";
  if (norm === "/monitor") return "monitor";
  if (norm === "/models") return "models";
  if (norm === "/usage") return "usage";
  if (norm === "/gateway") return "gateway";
  return "accounts";
}

function switchTab(tab, { historyMode = "push" } = {}) {
  const page = Object.hasOwn(PAGE_META, tab) ? tab : "accounts";
  const changed = state.activeTab !== page;
  state.activeTab = page;

  const meta = PAGE_META[page];
  document.title = meta.title;
  if (historyMode === "push" && window.location.pathname !== meta.path) {
    window.history.pushState({ page }, "", meta.path);
  } else if (historyMode === "replace" && window.location.pathname !== meta.path) {
    window.history.replaceState({ page }, "", meta.path);
  }

  for (const link of document.querySelectorAll(".nav-link")) {
    const active = link.dataset.page === page;
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  for (const name of Object.keys(PAGE_META)) {
    $(`panel-${name}`).hidden = name !== page;
  }
  if (changed) window.scrollTo({ top: 0, behavior: "instant" });

  if (page === "accounts") void loadOverviewAndAccounts();
  else if (!state.overview) void loadOverviewAndAccounts({ silent: true });
  if (page === "monitor") void loadMonitor();
  if (page === "models") void loadModels();
  if (page === "usage") void loadUsage();
  if (page === "gateway") void loadGatewayTab();
}

/* --- Rendering: Overview & Accounts -------------------------------------- */

function buildCompactMeter(label, meter, failed = false) {
  const pct = meter && typeof meter.percent === "number" ? Math.max(0, Math.min(100, meter.percent)) : null;
  const hot = pct !== null && pct >= 90;
  const moneyText =
    meter && typeof meter.used === "number" && typeof meter.total === "number"
      ? `${formatMoney(meter.used, meter.currency)} / ${formatMoney(meter.total, meter.currency)}`
      : failed
        ? "读取失败"
        : "未读取";
  const resetDate =
    meter && typeof meter.resetAt === "string" && Number.isFinite(Date.parse(meter.resetAt))
      ? `重置于 ${new Date(meter.resetAt).toISOString().slice(0, 10)}`
      : "";

  return el(
    "div",
    { className: "meter-compact", title: resetDate ? `${label}: ${moneyText} (${resetDate})` : `${label}: ${moneyText}` },
    el(
      "div",
      { className: "meter-compact-head" },
      el("span", { className: `meter-pct${hot ? " hot" : ""}` }, pct === null ? "—" : `${pct.toFixed(1)}%`),
      el("span", { className: "hint" }, moneyText),
    ),
    el("progress", {
      className: `meter-progress${hot ? " hot" : ""}`,
      max: "100",
      value: String(pct === null ? 0 : pct),
      "aria-label": `${label}: ${pct === null ? "未读取" : pct.toFixed(1) + "%"}`,
    }),
    resetDate ? el("span", { className: "meter-compact-reset" }, resetDate) : null,
  );
}

function renderOverview() {
  const data = state.overview;
  if (!data) return;

  $("app-version").textContent = `v${data.version}`;
  const counts = data.pool.counts;
  const exhaustedCount = Number(counts.quotaExhausted ?? counts.exhausted) || 0;
  const chip = $("pool-health-chip");
  if (counts.total === 0) {
    chip.className = "chip chip-warn";
    chip.textContent = "未配置账号";
  } else if (counts.healthy > 0) {
    chip.className = "chip chip-success";
    chip.textContent = `${counts.healthy}/${counts.enabled} 账号可用`;
  } else {
    chip.className = "chip chip-danger";
    const parts = [];
    if (counts.coolingDown > 0) parts.push(`${counts.coolingDown} 冷却中`);
    if (exhaustedCount > 0) parts.push(`${exhaustedCount} 额度耗尽`);
    chip.textContent = parts.join(" · ") || "暂无可用账号";
  }

  const grid = $("overview-stats");
  clearNode(grid);

  const agg = data.pool.aggregatedBudget || {};
  const aggVibe = agg.vibe;
  const aggApi = agg.apiMeter;
  const aggCombined =
    agg.combined ||
    (aggVibe && aggApi
      ? {
          used: aggVibe.used + aggApi.used,
          total: aggVibe.total + aggApi.total,
          percent: ((aggVibe.used + aggApi.used) / (aggVibe.total + aggApi.total)) * 100,
        }
      : aggVibe || aggApi || null);
  const aggCur = agg.currency || "USD";
  const uToday = data.usageToday || data.usage24h;
  const u24 = data.usage24h;
  const hit24 = formatPercent(u24.cacheHitRate);

  const budgetParts = [];
  if (aggVibe) budgetParts.push(`Vibe ${formatMoney(aggVibe.used, aggCur)}/${formatMoney(aggVibe.total, aggCur)}`);
  if (aggApi) budgetParts.push(`Studio ${formatMoney(aggApi.used, aggCur)}/${formatMoney(aggApi.total, aggCur)}`);

  grid.append(
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "账号池状态"),
      el("span", { className: "stat-value" }, `${counts.healthy} / ${counts.total}`),
      el(
        "span",
        { className: "hint" },
        `${counts.enabled} 已启用 · ${exhaustedCount} 已耗尽 · 并发 ${counts.inFlight || 0} · ${counts.coolingDown} 冷却中`,
      ),
    ),
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "聚合总额度（Vibe + Studio）"),
      el("span", { className: "stat-value" }, aggCombined ? `${aggCombined.percent.toFixed(1)}%` : "—"),
      el(
        "span",
        { className: "hint" },
        aggCombined ? `${formatMoney(aggCombined.used, aggCur)} / ${formatMoney(aggCombined.total, aggCur)}` : "点击刷新额度读取",
      ),
      budgetParts.length > 0 ? el("span", { className: "stat-breakdown" }, budgetParts.join(" · ")) : null,
    ),
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "24 小时流量"),
      el("span", { className: "stat-value" }, formatTokens(u24.totalTokens)),
      el("span", { className: "hint" }, `${u24.requests.toLocaleString("zh-CN")} 次请求 · 缓存命中 ${hit24}`),
    ),
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "今日消耗"),
      el("span", { className: "stat-value" }, formatCost(uToday.costUsd)),
      el(
        "span",
        { className: "hint" },
        `${formatTokens(uToday.totalTokens)} Token · ${uToday.requests.toLocaleString("zh-CN")} 次请求 · 均耗 ${uToday.avgLatencyMs}ms`,
      ),
    ),
  );
}

function getFilteredAccounts() {
  const query = state.accountFilter.trim().toLowerCase();
  const statusFilter = state.accountStatusFilter || "all";
  const now = Date.now();

  return state.accounts.filter((acc) => {
    const snapshotExhausted = acc.enabled && Boolean(acc.snapshotExhausted);
    const cooling = !snapshotExhausted && acc.effectiveCooldownUntil > now;
    const exhausted = acc.enabled && (snapshotExhausted || (!cooling && acc.activeBucket === "exhausted"));
    if (statusFilter === "vibe" && (!acc.enabled || cooling || exhausted || acc.activeBucket !== "vibe")) return false;
    if (statusFilter === "api" && (!acc.enabled || cooling || exhausted || acc.activeBucket !== "api")) return false;
    if (statusFilter === "exhausted" && !exhausted) return false;
    if (statusFilter === "cooling" && !cooling) return false;
    if (statusFilter === "disabled" && acc.enabled) return false;

    if (!query) return true;
    return (
      String(acc.name || "").toLowerCase().includes(query) ||
      String(acc.apiKeyHint || "").toLowerCase().includes(query) ||
      String(acc.studioKeyHint || "").toLowerCase().includes(query) ||
      String(acc.plan || "").toLowerCase().includes(query) ||
      String(acc.outboundIp || "").toLowerCase().includes(query)
    );
  });
}

function renderAccounts() {
  const tbody = $("accounts-tbody");
  clearNode(tbody);

  const filtered = getFilteredAccounts();
  const totalAll = state.accounts.length;
  const totalFiltered = filtered.length;
  const pageSize = Math.max(10, Number(state.accountsPageSize) || 20);
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  state.accountsPage = Math.min(Math.max(1, state.accountsPage), totalPages);

  const startIdx = (state.accountsPage - 1) * pageSize;
  const pageItems = filtered.slice(startIdx, startIdx + pageSize);

  $("accounts-count-label").textContent =
    totalFiltered === totalAll
      ? `共 ${totalAll} 个账号`
      : `筛选出 ${totalFiltered} / 共 ${totalAll} 个账号`;
  $("accounts-range-label").textContent =
    totalFiltered === 0
      ? "第 0–0 条 / 共 0 条"
      : `第 ${startIdx + 1}–${startIdx + pageItems.length} 条 / 共 ${totalFiltered} 条`;
  $("accounts-page-label").textContent = `第 ${state.accountsPage} / ${totalPages} 页`;
  $("accounts-page-first").disabled = state.accountsPage <= 1;
  $("accounts-page-prev").disabled = state.accountsPage <= 1;
  $("accounts-page-next").disabled = state.accountsPage >= totalPages;
  $("accounts-page-last").disabled = state.accountsPage >= totalPages;

  if (totalAll === 0) {
    tbody.append(
      el(
        "tr",
        null,
        el(
          "td",
          { colspan: "7", className: "empty-state" },
          "账号池为空。请点击上方「Mistral 浏览器登录 (PKCE)」或「手动添加账号」绑定您的第一个 Mistral 账号。",
        ),
      ),
    );
    return;
  }

  if (pageItems.length === 0) {
    tbody.append(
      el(
        "tr",
        null,
        el("td", { colspan: "7", className: "empty-state" }, "没有匹配当前筛选条件的账号。"),
      ),
    );
    return;
  }

  const mode = state.settings?.budgetFallbackMode || "vibe_then_api";
  const softCap = Number(state.settings?.maxConcurrentPerAccount) || 0;
  const now = Date.now();

  for (const acc of pageItems) {
    const snapshotExhausted = acc.enabled && Boolean(acc.snapshotExhausted);
    const cooling = !snapshotExhausted && acc.effectiveCooldownUntil > now;
    const bucketCooling = !snapshotExhausted && ((acc.vibeCooldownUntil || 0) > now || (acc.apiCooldownUntil || 0) > now);
    const exhausted = acc.enabled && (snapshotExhausted || (!cooling && acc.activeBucket === "exhausted"));
    const statusChip = !acc.enabled
      ? el("span", { className: "chip chip-neutral" }, "已停用")
      : cooling
        ? el(
            "span",
            {
              className: "chip chip-danger",
              title: `预计 ${formatDateTime(acc.effectiveCooldownUntil)} 自动恢复`,
              dataset: {
                cooldownUntil: String(acc.effectiveCooldownUntil),
                countdownPrefix: "冷却中 · ",
              },
            },
            `冷却中 · ${formatCountdown(acc.effectiveCooldownUntil)}`,
          )
        : exhausted
          ? el(
              "span",
              { className: "chip chip-danger", title: "Vibe Code 与 Studio/API 额度均已耗尽，不再参与调度" },
              mode === "vibe_only" ? "Vibe 已耗尽" : mode === "api_only" ? "Studio 已耗尽" : "额度已耗尽",
            )
          : el("span", { className: "chip chip-success" }, "可用");

    const bucketChip =
      !acc.enabled || cooling || exhausted
        ? null
        : acc.activeBucket === "api" && mode === "vibe_then_api"
          ? el("span", { className: "chip chip-warn" }, "Studio/API")
          : acc.activeBucket === "vibe"
            ? el("span", { className: "chip chip-neutral" }, "Vibe Code")
            : el("span", { className: "chip chip-neutral" }, "Studio/API");

    const inFlight = Number(acc.inFlight) || 0;
    const busy = softCap > 0 && inFlight >= softCap;
    const concurrencyChip = !acc.enabled
      ? el("span", { className: "hint" }, "—")
      : el(
          "span",
          {
            className: `chip tabular ${busy ? "chip-warn" : inFlight > 0 ? "chip-success" : "chip-neutral"}`,
            title: softCap > 0 ? `当前在途并发 ${inFlight} / 软上限 ${softCap}` : `当前在途并发 ${inFlight}`,
          },
          softCap > 0 ? `${inFlight}/${softCap}` : String(inFlight),
        );

    const errText = acc.budgetError
      ? `额度读取错误: ${acc.budgetError}`
      : acc.lastError
        ? `${acc.cooldownReason || "ERROR"}: ${acc.lastError}`
        : "";

    const tr = el(
      "tr",
      { className: acc.enabled ? "" : "row-disabled" },
      el(
        "td",
        { className: "account-toggle-cell", dataset: { label: "启用" } },
        el("input", {
          type: "checkbox",
          checked: acc.enabled,
          "aria-label": `启用账号 ${acc.name}`,
          onChange: async (e) => {
            try {
              await api(`/api/accounts/${encodeURIComponent(acc.id)}`, {
                method: "PATCH",
                body: JSON.stringify({ enabled: e.target.checked }),
              });
              await loadOverviewAndAccounts();
              showBanner(`账号「${acc.name}」已${e.target.checked ? "启用" : "停用"}。`);
            } catch (err) {
              e.target.checked = !e.target.checked;
              showBanner(err.message, "error");
            }
          },
        }),
      ),
      el(
        "td",
        { dataset: { label: "账号 / 密钥" } },
        el(
          "div",
          { className: "account-identity" },
          el(
            "div",
            { className: "account-identity-head" },
            el("span", { className: "account-name-cell", title: acc.name }, acc.name),
            acc.plan ? el("span", { className: "chip chip-neutral" }, acc.plan) : null,
          ),
          el(
            "div",
            { className: "account-submeta" },
            el("span", { className: "mono" }, `Key: ${acc.apiKeyHint || "—"}`),
            acc.hasStudioKey ? el("span", { className: "mono" }, `Studio: ${acc.studioKeyHint}`) : null,
            acc.outboundIp ? el("span", { className: "mono", title: `固定出口 IP: ${acc.outboundIp}` }, `IP: ${acc.outboundIp}`) : null,
            el("span", null, `P${acc.priority}`),
            el("span", null, acc.servedModels.length > 0 ? `${acc.servedModels.length} 模型` : "未同步"),
          ),
          errText ? el("div", { className: "account-error-line", title: errText }, errText) : null,
        ),
      ),
      el(
        "td",
        { dataset: { label: "状态 / 当前通道" } },
        el(
          "div",
          { className: "account-status-cell" },
          statusChip,
          bucketChip,
          cooling ? el("span", { className: "hint" }, `预计 ${formatDateTime(acc.effectiveCooldownUntil)} 恢复`) : null,
        ),
      ),
      el("td", { dataset: { label: "并发" } }, concurrencyChip),
      el(
        "td",
        { className: "account-meter-cell", dataset: { label: "Vibe Code 额度" } },
        buildCompactMeter("Vibe Code", acc.vibe, Boolean(acc.budgetError)),
      ),
      el(
        "td",
        { className: "account-meter-cell", dataset: { label: "Studio / API 额度" } },
        buildCompactMeter("Studio / API", acc.apiMeter, Boolean(acc.budgetError)),
      ),
      el(
        "td",
        { dataset: { label: "操作" } },
        el(
          "div",
          { className: "table-actions" },
          el(
            "button",
            {
              type: "button",
              className: "btn btn-xs",
              title: "刷新该账号额度",
              onClick: async (e) => {
                e.target.disabled = true;
                try {
                  await api(`/api/accounts/${encodeURIComponent(acc.id)}/refresh-budget`, { method: "POST" });
                  await loadOverviewAndAccounts();
                  showBanner(`已刷新「${acc.name}」额度。`);
                } catch (err) {
                  showBanner(err.message, "error");
                } finally {
                  e.target.disabled = false;
                }
              },
            },
            "刷新",
          ),
          el(
            "button",
            {
              type: "button",
              className: "btn btn-xs",
              title: "同步该账号可用模型",
              onClick: async (e) => {
                e.target.disabled = true;
                try {
                  const res = await api(`/api/accounts/${encodeURIComponent(acc.id)}/discover`, { method: "POST" });
                  await loadOverviewAndAccounts();
                  showBanner(`「${acc.name}」同步完成：支持 ${res.servedCount} 个模型，新增 ${res.discoveredCount} 个。`);
                } catch (err) {
                  showBanner(err.message, "error");
                } finally {
                  e.target.disabled = false;
                }
              },
            },
            "同步",
          ),
          el(
            "button",
            {
              type: "button",
              className: "btn btn-xs",
              title: "发起单账号流式连通测试",
              onClick: () => openAccountTestDialog(acc),
            },
            "测试",
          ),
          el(
            "button",
            {
              type: "button",
              className: "btn btn-xs",
              title: "通过 PKCE 重新授权续签",
              onClick: () => openPkceDialog(acc.id, acc.name),
            },
            "续签",
          ),
          cooling || bucketCooling
            ? el(
                "button",
                {
                  type: "button",
                  className: "btn btn-xs",
                  onClick: async () => {
                    try {
                      await api(`/api/accounts/${encodeURIComponent(acc.id)}/clear-cooldown`, { method: "POST" });
                      await loadOverviewAndAccounts();
                      showBanner(`已解除「${acc.name}」的冷却状态。`);
                    } catch (err) {
                      showBanner(err.message, "error");
                    }
                  },
                },
                "解冷",
              )
            : null,
          el(
            "button",
            {
              type: "button",
              className: "btn btn-xs",
              onClick: () => openAccountDialog(acc),
            },
            "编辑",
          ),
          el(
            "button",
            {
              type: "button",
              className: "btn btn-xs btn-ghost",
              onClick: async () => {
                const ok = await confirmAction(
                  `删除账号「${acc.name}」？`,
                  "删除后将从账号池移除该账号及其加密存储的密钥，历史请求统计日志仍会保留。",
                );
                if (!ok) return;
                try {
                  await api(`/api/accounts/${encodeURIComponent(acc.id)}`, { method: "DELETE" });
                  await loadOverviewAndAccounts();
                  showBanner(`已删除账号「${acc.name}」。`);
                } catch (err) {
                  showBanner(err.message, "error");
                }
              },
            },
            "删除",
          ),
        ),
      ),
    );

    tbody.append(tr);
  }
}

async function loadOverviewAndAccounts({ silent = false } = {}) {
  if (accountLoadPromise) return accountLoadPromise;
  accountLoadPromise = (async () => {
    try {
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      const data = await api(`/api/overview?todayStartMs=${todayStart.getTime()}`);
      state.overview = data;
      state.accounts = data.pool.accounts || [];
      state.settings = data.settings;
      renderOverview();
      renderAccounts();
    } catch (err) {
      if (!silent) showBanner(err.message, "error");
    }
  })();
  try {
    return await accountLoadPromise;
  } finally {
    accountLoadPromise = null;
  }
}

/* --- Account Add/Edit Modal ---------------------------------------------- */

function openAccountDialog(existing = null) {
  const dlg = $("account-dialog");
  const isEdit = Boolean(existing);
  $("account-dialog-title").textContent = isEdit ? `编辑账号：${existing.name}` : "手动添加 Mistral 账号";
  $("acc-id").value = isEdit ? existing.id : "";
  $("acc-name").value = isEdit ? existing.name : "";
  $("acc-apiKey").value = "";
  $("acc-apiKey").required = !isEdit;
  $("acc-apiKey").placeholder = isEdit ? "留空表示保持原 Key 不变" : "msk-…";
  $("acc-key-req").hidden = isEdit;
  $("acc-studioKey").value = "";
  $("acc-studioKey").placeholder = isEdit && existing.hasStudioKey ? "已配置（输入新值覆盖，留空不变）" : "可选：用于额度与模型查询";
  $("acc-baseURL").value = isEdit ? existing.baseURL : state.settings?.defaultBaseURL || "https://api.mistral.ai/v1";
  $("acc-priority").value = String(isEdit ? existing.priority : 100);
  const ipPool = Array.isArray(state.overview?.outboundIps) ? state.overview.outboundIps : [];
  const ipList = $("acc-outboundIp-list");
  clearNode(ipList);
  for (const ip of ipPool) ipList.append(el("option", { value: ip }));
  $("acc-outboundIp").value = isEdit ? existing.outboundIp || "" : "";
  $("acc-outboundIp-hint").textContent =
    ipPool.length > 0
      ? `已配置出口 IP 池：${ipPool.join("、")}。留空则自动均衡固定分配，绑定后该账号不会跨 IP 漂移。`
      : "未配置 OUTBOUND_IPS 时留空即可；若宿主机有多个出口 IP，也可手动填写指定 IP。";
  $("acc-form-error").textContent = "";
  dlg.showModal();
}

async function openAccountTestDialog(acc) {
  const dlg = $("account-test-dialog");
  const select = $("account-test-model");
  const submit = $("account-test-submit");
  const errNode = $("account-test-error");
  const hintNode = $("account-test-model-hint");
  const generation = ++state.accountTestGeneration;

  state.accountTestAccountId = acc.id;
  $("account-test-account-name").textContent = acc.name;
  $("account-test-bucket").textContent =
    acc.activeBucket === "api" ? "Studio / API" : "Vibe Code";
  $("account-test-result").hidden = false;
  $("account-test-status").textContent = "—";
  $("account-test-first-token").textContent = "—";
  $("account-test-latency").textContent = "—";
  $("account-test-preview").textContent = "> hi\n\n准备测试。点击“开始测试”按钮开始…";
  errNode.textContent = "";
  hintNode.textContent = "正在读取该账号的模型目录…";
  clearNode(select);
  select.append(el("option", { value: "" }, "正在加载模型…"));
  select.disabled = true;
  submit.disabled = true;
  submit.textContent = "开始测试";
  dlg.showModal();

  let models = Array.isArray(acc.servedModels)
    ? acc.servedModels.filter((id) => typeof id === "string" && id.trim().length > 0)
    : [];
  let usedFallback = false;
  let loadError = "";

  if (models.length === 0) {
    try {
      const data = await api("/api/models");
      models = (data.models || [])
        .filter((model) => model.enabled === true && typeof model.id === "string")
        .map((model) => model.id);
      usedFallback = true;
    } catch (err) {
      loadError = err.message;
    }
  }

  if (generation !== state.accountTestGeneration) return;

  models = [...new Set(models.map((id) => id.trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  clearNode(select);

  if (models.length === 0) {
    select.append(el("option", { value: "" }, "没有可用模型"));
    submit.disabled = true;
    hintNode.textContent = "请先点击账号卡片上的「同步模型」，再重新打开测试。";
    if (loadError) errNode.textContent = "模型目录读取失败：" + loadError;
    return;
  }

  for (const id of models) {
    select.append(el("option", { value: id }, id));
  }
  select.disabled = false;
  submit.disabled = false;
  hintNode.textContent = usedFallback
    ? "该账号尚未同步模型，已改用全局已启用模型；测试仍只请求当前账号，不会自动切号。"
    : "已读取该账号的 " + models.length + " 个模型；测试只请求当前账号，不会自动切号。";
  select.focus();
}

async function handleAccountFormSubmit(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const errNode = $("acc-form-error");
  errNode.textContent = "";

  if (!form.checkValidity()) {
    form.reportValidity();
    return;
  }

  const id = $("acc-id").value.trim();
  const payload = {
    name: $("acc-name").value.trim(),
    baseURL: $("acc-baseURL").value.trim(),
    priority: Number($("acc-priority").value) || 100,
  };
  const apiKey = $("acc-apiKey").value.trim();
  const studioApiKey = $("acc-studioKey").value.trim();
  const outboundIp = $("acc-outboundIp").value.trim();
  if (apiKey) payload.apiKey = apiKey;
  if (studioApiKey) payload.studioApiKey = studioApiKey;
  if (outboundIp || !id || (state.overview?.outboundIps || []).length === 0) {
    payload.outboundIp = outboundIp;
  }

  const btn = $("acc-submit-btn");
  btn.disabled = true;
  try {
    if (id) {
      await api(`/api/accounts/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(payload) });
      showBanner(`账号「${payload.name}」已更新。`);
    } else {
      await api("/api/accounts", { method: "POST", body: JSON.stringify(payload) });
      showBanner(`账号「${payload.name}」已添加到账号池。`);
    }
    $("account-dialog").close();
    await loadOverviewAndAccounts();
  } catch (err) {
    errNode.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
}

/* --- PKCE Modal & Safe Polling ------------------------------------------- */

function stopPkcePolling() {
  if (state.pkceAbort) {
    state.pkceAbort.abort();
    state.pkceAbort = null;
  }
}

function openPkceDialog(accountId = "", accountName = "") {
  stopPkcePolling();
  state.pkceTargetAccountId = accountId;
  $("pkce-dialog-title").textContent = accountId ? `PKCE 重新授权：${accountName}` : "Mistral 浏览器 PKCE 登录";
  $("pkce-name").value = accountName || "";
  $("pkce-name").disabled = Boolean(accountId);
  $("pkce-setup").hidden = false;
  $("pkce-waiting").hidden = true;
  $("pkce-error").textContent = "";
  $("pkce-dialog").showModal();
}

async function runPkceSignIn() {
  const startBtn = $("pkce-start-btn");
  startBtn.disabled = true;
  $("pkce-error").textContent = "";

  try {
    const started = await api("/api/pkce/start", {
      method: "POST",
      body: JSON.stringify({
        accountId: state.pkceTargetAccountId || undefined,
        name: $("pkce-name").value.trim() || undefined,
      }),
    });

    $("pkce-setup").hidden = true;
    $("pkce-waiting").hidden = false;
    $("pkce-url-input").value = started.signInUrl;
    $("pkce-status-text").textContent = "已打开 Mistral 授权页，等待您在浏览器中点击同意…";

    window.open(started.signInUrl, "_blank", "noopener,noreferrer,popup,width=560,height=760");

    const controller = new AbortController();
    state.pkceAbort = controller;
    const deadline = started.expiresAt || Date.now() + 5 * 60 * 1000;

    while (!controller.signal.aborted && Date.now() < deadline) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 2000);
        controller.signal.addEventListener("abort", () => {
          clearTimeout(t);
          resolve();
        }, { once: true });
      });
      if (controller.signal.aborted) return;

      const polled = await api(`/api/pkce/status?processId=${encodeURIComponent(started.processId)}`);
      if (polled.status === "pending") continue;
      if (polled.status === "done") {
        stopPkcePolling();
        $("pkce-dialog").close();
        await loadOverviewAndAccounts();
        showBanner(`Mistral PKCE 登录成功，账号「${polled.account?.name || ""}」已就绪。`);
        return;
      }
      $("pkce-error").textContent = polled.error || `授权状态：${polled.status}`;
      $("pkce-status-text").textContent = "授权未完成。";
      stopPkcePolling();
      return;
    }

    if (!controller.signal.aborted) {
      $("pkce-error").textContent = "授权已超时，请关闭后重试。";
    }
  } catch (err) {
    $("pkce-setup").hidden = false;
    $("pkce-waiting").hidden = true;
    showBanner(err.message, "error");
  } finally {
    startBtn.disabled = false;
  }
}

/* --- Rendering: Performance Monitor Tab ---------------------------------- */

function formatLatencyMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}s`;
  if (n >= 1_000) return `${(n / 1000).toFixed(2)}s`;
  return `${Math.round(n)}ms`;
}

function formatShortClock(ms) {
  if (!ms || !Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function latencyClass(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 10_000) return "monitor-latency-hot";
  if (n >= 5_000) return "monitor-latency-warn";
  if (n < 3_000) return "monitor-latency-ok";
  return "";
}

function svgEl(tag, attrs = null, text = "") {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
  }
  if (text) node.textContent = text;
  return node;
}

function buildMonitorGauge(label, valueText, percent, tone = "") {
  const pct = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  return el(
    "div",
    { className: "monitor-gauge" },
    el(
      "div",
      { className: "monitor-gauge-head" },
      el("span", { className: "monitor-gauge-label" }, label),
      el("span", { className: "monitor-gauge-val" }, valueText),
    ),
    el("progress", {
      className: `monitor-progress${tone ? ` tone-${tone}` : ""}`,
      max: "100",
      value: String(Math.round(pct)),
      "aria-label": `${label}: ${valueText}`,
    }),
  );
}

function renderMonitorTimeline(timeline = []) {
  const wrap = $("monitor-timeline-wrap");
  if (!wrap) return;
  clearNode(wrap);

  const hasData = timeline.some((p) => p.ttftP50 > 0 || p.ttftP90 > 0 || p.requests > 0);
  if (!hasData) {
    wrap.append(el("span", { className: "hint" }, "当前时间窗口内暂无流式首字趋势样本。"));
    return;
  }

  const width = 720;
  const height = 210;
  const padL = 44;
  const padR = 14;
  const padT = 14;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  let maxVal = 3_000;
  for (const pt of timeline) {
    maxVal = Math.max(maxVal, pt.ttftP90 || 0, pt.ttftP50 || 0, pt.kongP50 || 0);
  }
  // Round ceiling up to a clean second multiple
  const ceilSec = Math.max(3, Math.ceil((maxVal / 1000) * 1.15));
  const yMaxMs = ceilSec * 1000;

  const svg = svgEl("svg", {
    class: "monitor-chart-svg",
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": "近时首字 P50、P90 与 Mistral 官方 Kong 耗时柱状趋势图",
  });

  // Horizontal grid lines (0%, 50%, 100%)
  for (const frac of [0, 0.5, 1]) {
    const y = padT + plotH * (1 - frac);
    const labelSec = Math.round(ceilSec * frac * 10) / 10;
    svg.appendChild(
      svgEl("line", {
        x1: padL,
        y1: y.toFixed(1),
        x2: width - padR,
        y2: y.toFixed(1),
        class: "monitor-grid-line",
      }),
    );
    svg.appendChild(
      svgEl(
        "text",
        {
          x: padL - 6,
          y: (y + 3).toFixed(1),
          "text-anchor": "end",
          class: "monitor-axis-label",
        },
        `${labelSec}s`,
      ),
    );
  }

  const n = timeline.length;
  const slotW = plotW / Math.max(1, n);
  const barW = Math.max(6, Math.min(26, slotW * 0.62));
  const labelStep = n > 12 ? 3 : n > 7 ? 2 : 1;

  for (let i = 0; i < n; i += 1) {
    const pt = timeline[i];
    const cx = padL + slotW * (i + 0.5);
    const x = cx - barW / 2;

    const toH = (ms) => (ms > 0 ? Math.max(2, (Math.min(ms, yMaxMs) / yMaxMs) * plotH) : 0);
    const hP90 = toH(pt.ttftP90);
    const hP50 = toH(pt.ttftP50);
    const hKong = toH(pt.kongP50);

    const g = svgEl("g");
    const tip = `${formatShortClock(pt.bucketStart)} · ${pt.requests} 请求${pt.errors > 0 ? ` · ${pt.errors} 报错` : ""}\n首字 P50: ${formatLatencyMs(pt.ttftP50)} / P90: ${formatLatencyMs(pt.ttftP90)}\n官方 Kong P50: ${formatLatencyMs(pt.kongP50)}${pt.hedged > 0 ? `\n6s 对冲救回: ${pt.hedged}` : ""}`;
    g.appendChild(svgEl("title", null, tip));

    if (hP90 > 0) {
      g.appendChild(
        svgEl("rect", {
          x: x.toFixed(1),
          y: (padT + plotH - hP90).toFixed(1),
          width: barW.toFixed(1),
          height: hP90.toFixed(1),
          rx: 3,
          class: "monitor-bar-p90",
        }),
      );
    }
    if (hP50 > 0) {
      g.appendChild(
        svgEl("rect", {
          x: (x + barW * 0.14).toFixed(1),
          y: (padT + plotH - hP50).toFixed(1),
          width: Math.max(4, barW * 0.72).toFixed(1),
          height: hP50.toFixed(1),
          rx: 2,
          class: "monitor-bar-p50",
        }),
      );
    }
    if (hKong > 0) {
      g.appendChild(
        svgEl("rect", {
          x: (x + barW * 0.34).toFixed(1),
          y: (padT + plotH - hKong).toFixed(1),
          width: Math.max(3, barW * 0.32).toFixed(1),
          height: hKong.toFixed(1),
          rx: 1.5,
          class: "monitor-bar-kong",
        }),
      );
    }
    if (pt.errors > 0) {
      g.appendChild(
        svgEl("circle", {
          cx: cx.toFixed(1),
          cy: (padT + 5).toFixed(1),
          r: 3,
          class: "monitor-bar-err",
        }),
      );
    }
    svg.appendChild(g);

    if (i % labelStep === 0 || i === n - 1) {
      svg.appendChild(
        svgEl(
          "text",
          {
            x: cx.toFixed(1),
            y: height - 8,
            "text-anchor": "middle",
            class: "monitor-axis-label",
          },
          formatShortClock(pt.bucketStart),
        ),
      );
    }
  }

  wrap.appendChild(svg);
}

function renderMonitorProbe(probe) {
  const panel = $("monitor-probe-panel");
  const grid = $("monitor-probe-grid");
  const meta = $("monitor-probe-meta");
  if (!panel || !grid) return;

  if (!probe || !Array.isArray(probe.results) || probe.results.length === 0) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  meta.textContent = `最近探测时间：${formatDateTime(probe.probedAt)}（GET /v1/models，不消耗 Token，不占用号池并发${probe.cached ? " · 10 秒防抖复用" : ""}）`;
  clearNode(grid);

  for (const r of probe.results) {
    const toneChip = r.ok
      ? r.totalMs >= 1_500
        ? el("span", { className: "chip chip-warn" }, `偏慢 ${formatLatencyMs(r.totalMs)}`)
        : el("span", { className: "chip chip-success" }, `正常 ${formatLatencyMs(r.totalMs)}`)
      : el("span", { className: "chip chip-danger" }, r.error || "探测失败");

    grid.append(
      el(
        "div",
        { className: "monitor-probe-tile" },
        el(
          "div",
          { className: "monitor-probe-head" },
          el("strong", { className: "mono" }, r.outboundIp),
          toneChip,
        ),
        el(
          "div",
          { className: "monitor-probe-nums" },
          el("span", null, `总往返 ${formatLatencyMs(r.totalMs)}`),
          el("span", null, `官方 Kong ${r.upstreamKongMs >= 0 ? formatLatencyMs(r.upstreamKongMs) : "—"}`),
          el("span", null, `本机网络 ${r.netRttMs >= 0 ? formatLatencyMs(r.netRttMs) : "—"}`),
        ),
        el("span", { className: "hint" }, `测试账号：${r.accountName}`),
      ),
    );
  }
}

function renderMonitor() {
  const data = state.monitor;
  if (!data) return;

  const d = data.diagnosis || {};
  const s = data.summary || {};
  const p = data.poolHealth || {};
  const w = data.workerHealth || {};
  const sev = d.severity || "neutral";

  // 1. Verdict banner
  const card = $("monitor-verdict-card");
  card.className = `card monitor-verdict monitor-verdict-${sev}`;
  const badge = $("monitor-verdict-badge");
  badge.className = `chip chip-${sev === "info" ? "warn" : sev}`;
  badge.textContent = d.ownerLabel || "分析中";
  $("monitor-verdict-headline").textContent = d.headline || "—";
  $("monitor-verdict-summary").textContent = d.summary || "";
  $("monitor-updated-at").textContent = `更新于 ${formatDateTime(data.generatedAt)}`;

  const gauges = $("monitor-verdict-gauges");
  clearNode(gauges);
  const prep = s.gatewayPrepMs || {};
  const prepP50 = prep.count > 0 ? prep.p50 : 0;
  const prepP90 = prep.count > 0 ? prep.p90 : 0;
  const workerAvgLag = w.workersReporting > 0 ? w.avgP99Ms || 0 : 0;
  const workerMaxLag = w.workersReporting > 0 ? w.maxP99Ms || 0 : 0;
  const gwWorst = Math.max(prepP90, workerAvgLag);
  const gwPct = gwWorst > 0 ? Math.min(100, (gwWorst / 250) * 100) : 0;
  const gwTone =
    prepP90 >= 300 || workerAvgLag >= 150 || workerMaxLag >= 250
      ? "danger"
      : prepP90 >= 120 || workerAvgLag >= 80 || workerMaxLag >= 150
        ? "warn"
        : "";
  const gwVal =
    prep.count > 0 || w.workersReporting > 0
      ? [
          prep.count > 0 ? `处理 ${formatLatencyMs(prepP50)}` : "",
          w.workersReporting > 0 ? `延迟 ${workerAvgLag}ms` : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : "等待实时样本";

  const utilPct = p.softCapacity > 0 ? Math.min(100, (p.inFlight / p.softCapacity) * 100) : 0;
  const rlCount = Number(s.rateLimitErrors) || 0;
  const poolTone =
    d.code === "pool_bottleneck" || d.code === "pool_empty" || rlCount > 0 ? "danger" : utilPct >= 80 ? "warn" : "";
  const poolVal =
    p.softCapacity > 0
      ? `并发 ${p.inFlight}/${p.softCapacity} · 429: ${rlCount}`
      : `并发 ${p.inFlight} · 429: ${rlCount}`;

  const netP50 = s.netRttMs?.count > 0 ? s.netRttMs.p50 : 0;
  const netPct = netP50 > 0 ? Math.min(100, (netP50 / 2_000) * 100) : 0;
  const netTone = netP50 >= 1_500 ? "danger" : netP50 >= 600 ? "warn" : "";
  const kongShare =
    s.upstreamKongMs?.count > 0 && s.ttft?.p50 > 0
      ? Math.min(100, (s.upstreamKongMs.p50 / s.ttft.p50) * 100)
      : 0;
  const kongTone = (s.upstreamKongMs?.p50 || 0) >= 4_000 ? "danger" : (s.upstreamKongMs?.p50 || 0) >= 2_500 ? "warn" : "accent";

  gauges.append(
    buildMonitorGauge("我们网关程序", gwVal, gwPct, gwTone),
    buildMonitorGauge(
      "我们出口网络",
      s.netRttMs?.count > 0 ? formatLatencyMs(netP50) : "等待实时样本",
      netPct,
      netTone,
    ),
    buildMonitorGauge("我们号池状态", poolVal, utilPct, poolTone),
    buildMonitorGauge(
      "Mistral 官方耗时",
      s.upstreamKongMs?.count > 0
        ? `${formatLatencyMs(s.upstreamKongMs.p50)} (占首字 ${kongShare.toFixed(0)}%)`
        : "等待实时样本",
      kongShare,
      kongTone,
    ),
  );

  const reasonList = $("monitor-verdict-reasons");
  clearNode(reasonList);
  for (const text of d.reasons || []) {
    reasonList.append(el("li", null, text));
  }

  // 2. Probe results if present
  renderMonitorProbe(data.lastProbe);

  // 3. 4 Core KPI Cards (clear, zero jargon)
  const stats = $("monitor-stats");
  clearNode(stats);
  const ttft = s.ttft || {};
  const kong = s.upstreamKongMs || {};
  const envoy = s.upstreamEnvoyMs || {};
  const net = s.netRttMs || {};
  const overhead = s.failoverOverheadMs || {};
  const under6sPct = ((Number(s.under6sRate) || 0) * 100).toFixed(1);
  const hedgeTotalRate =
    typeof s.hedgeTotalRate === "number"
      ? s.hedgeTotalRate
      : s.totalRequests > 0
        ? (Number(s.hedgedCount) || 0) / s.totalRequests
        : 0;
  const hedgeTotalPct = (hedgeTotalRate * 100).toFixed(1);

  stats.append(
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "整体首字速度 (P50)"),
      el("span", { className: `stat-value ${latencyClass(ttft.p50)}` }, formatLatencyMs(ttft.p50)),
      el(
        "span",
        { className: "hint" },
        `P90 ${formatLatencyMs(ttft.p90)} · 6 秒内 ${s.streamOk > 0 ? `${under6sPct}%` : "—"} · >30s 共 ${data.buckets?.gt30s || 0} 条`,
      ),
    ),
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "官方耗时 vs 我们网络"),
      el(
        "span",
        { className: "stat-value" },
        `${kong.count > 0 ? formatLatencyMs(kong.p50) : "—"} / ${net.count > 0 ? formatLatencyMs(net.p50) : "—"}`,
      ),
      el(
        "span",
        { className: "hint" },
        `官方推理 ${envoy.count > 0 ? formatLatencyMs(envoy.p50) : "—"} · 本地处理 ${prep.count > 0 ? formatLatencyMs(prep.p50) : "—"} · 切号等待 P90 ${formatLatencyMs(overhead.p90)}`,
      ),
    ),
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "我们号池承载"),
      el("span", { className: "stat-value" }, `${p.inFlight || 0} / ${p.softCapacity || "∞"}`),
      el(
        "span",
        { className: "hint" },
        `${p.healthy || 0} 号可用 · ${p.coolingDown || 0} 冷却 · 账号429 ${rlCount} · 6s 对冲救回 ${s.hedgedCount || 0} 次 (${hedgeTotalPct}%)`,
      ),
    ),
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "请求成功率 / 吞吐"),
      el("span", { className: "stat-value" }, formatPercent(s.successRate)),
      el(
        "span",
        { className: "hint" },
        `${s.rpm || 0} 次/分 · 报错 ${s.realErrors || 0} · 均 ${formatTokens(s.avgPromptTokens)} Tok · 缓存 ${formatPercent(s.cacheHitRate)}`,
      ),
    ),
  );

  // 4. Timeline chart
  renderMonitorTimeline(data.timeline || []);

  // 5. TTFT Buckets & Context tier cards (responsive grid, zero table clutter)
  const bucketsEl = $("monitor-buckets");
  clearNode(bucketsEl);
  const b = data.buckets || {};
  const totalStreams = Math.max(1, s.streamOk || 0);
  const bucketRows = [
    { label: "< 3s 极快", count: b.lt3s || 0, tone: "" },
    { label: "3~6s 正常", count: b.s3_6 || 0, tone: "" },
    { label: "6~10s 偏慢", count: b.s6_10 || 0, tone: "accent" },
    { label: "10~15s 较慢", count: b.s10_15 || 0, tone: "warn" },
    { label: "15~30s 很慢", count: b.s15_30 || 0, tone: "warn" },
    { label: "> 30s 卡顿", count: b.gt30s || 0, tone: "danger" },
  ];
  for (const row of bucketRows) {
    const pct = s.streamOk > 0 ? (row.count / totalStreams) * 100 : 0;
    bucketsEl.append(
      el(
        "div",
        { className: "monitor-bucket-row" },
        el("span", { className: "monitor-bucket-label" }, row.label),
        el("progress", {
          className: `monitor-progress${row.tone ? ` tone-${row.tone}` : ""}`,
          max: "100",
          value: String(Math.round(pct)),
          "aria-label": `${row.label}: ${row.count} 条 (${pct.toFixed(1)}%)`,
        }),
        el("span", { className: "monitor-bucket-count" }, `${row.count} (${pct.toFixed(1)}%)`),
      ),
    );
  }

  const tiersGrid = $("monitor-tiers-grid");
  clearNode(tiersGrid);
  const tiers = [
    { name: "常规 (<50K)", stat: data.contextTiers?.small },
    { name: "中长 (50~200K)", stat: data.contextTiers?.medium },
    { name: "超长 (>200K)", stat: data.contextTiers?.large },
  ];
  for (const item of tiers) {
    const st = item.stat || {};
    tiersGrid.append(
      el(
        "div",
        { className: "monitor-tier-card" },
        el("span", { className: "monitor-tier-title" }, item.name),
        el("span", { className: `monitor-tier-p50 ${latencyClass(st.p50)}` }, formatLatencyMs(st.p50)),
        el("span", { className: "monitor-tier-meta" }, `P90 ${formatLatencyMs(st.p90)} · ${st.count || 0} 条`),
      ),
    );
  }
}

async function loadMonitor({ silent = false, forceRefresh = false, background = false } = {}) {
  if (background && monitorLoadInFlight) return;
  monitorLoadInFlight = true;
  const seq = ++monitorLoadSequence;
  const refreshSuffix = forceRefresh ? "&refresh=1" : "";
  try {
    const res = await api(`/api/monitor?window=${encodeURIComponent(state.monitorWindow)}${refreshSuffix}`);
    if (seq !== monitorLoadSequence) return;
    state.monitor = res;
    renderMonitor();
  } catch (err) {
    if (!silent) showBanner(err.message, "error");
  } finally {
    monitorLoadInFlight = false;
  }
}

async function runMonitorProbe() {
  const btn = $("btn-monitor-probe");
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.textContent = "探测中…";
  try {
    const res = await api("/api/monitor/probe", { method: "POST" });
    if (state.monitor) {
      state.monitor.lastProbe = { probedAt: res.probedAt, results: res.results, cached: res.cached };
    }
    renderMonitorProbe(res);
    const okCount = (res.results || []).filter((r) => r.ok).length;
    showBanner(`已完成 ${res.results?.length || 0} 条出口探测（${okCount} 条正常，0 Token 消耗）。`);
  } catch (err) {
    showBanner(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "探测官方延迟";
  }
}

/* --- Rendering: Models Tab ----------------------------------------------- */

function renderModels() {
  const tbody = $("models-tbody");
  clearNode(tbody);

  const q = state.modelFilter.trim().toLowerCase();
  const filtered = state.models.filter(
    (m) => !q || m.id.toLowerCase().includes(q) || (m.name || "").toLowerCase().includes(q),
  );
  $("model-count-label").textContent = `显示 ${filtered.length} / ${state.models.length} 个模型`;

  if (filtered.length === 0) {
    tbody.append(el("tr", null, el("td", { colSpan: 6, className: "empty-state" }, "没有匹配的模型。")));
    return;
  }

  for (const model of filtered) {
    const levelsText =
      model.levels.length > 0
        ? `${model.levels.join(" · ")}${model.defaultEffort ? ` (默认 ${model.defaultEffort})` : ""}`
        : model.reasoning
          ? "支持思考 (档位未知)"
          : "无思考";
    const capsText = `${model.vision ? "文本 + 图像" : "纯文本"} · ${Math.round((model.contextWindow || 0) / 1024)}K ctx`;
    const coverageNode =
      model.knownDiscoveryCount === 0
        ? el("span", { className: "hint" }, "尚未同步")
        : model.tierGated
          ? el("span", { className: "chip chip-warn" }, "不在当前套餐")
          : el(
              "span",
              { className: "chip chip-success", title: model.servedBy.map((a) => a.name).join(", ") },
              `${model.servedCount} / ${model.knownDiscoveryCount} 账号可用`,
            );

    tbody.append(
      el(
        "tr",
        null,
        el(
          "td",
          { dataset: { label: "启用" } },
          el("input", {
            type: "checkbox",
            checked: model.enabled,
            "aria-label": `启用模型 ${model.name}`,
            onChange: async (e) => {
              try {
                const res = await api(`/api/models/${encodeURIComponent(model.id)}`, {
                  method: "PATCH",
                  body: JSON.stringify({ enabled: e.target.checked }),
                });
                state.models = res.models;
                renderModels();
              } catch (err) {
                e.target.checked = !e.target.checked;
                showBanner(err.message, "error");
              }
            },
          }),
        ),
        el(
          "td",
          { dataset: { label: "模型" } },
          el(
            "div",
            { className: "model-cell-title" },
            el("span", null, model.name),
            model.discovered ? el("span", { className: "chip chip-neutral" }, "实时发现") : null,
            model.beta ? el("span", { className: "chip chip-neutral" }, "beta") : null,
          ),
          el("div", { className: "mono hint" }, model.id),
        ),
        el("td", { dataset: { label: "思考档位" } }, levelsText),
        el("td", { dataset: { label: "能力 / 上下文" } }, capsText),
        el("td", { dataset: { label: "单价" }, className: "tabular" }, formatPriceLine(model.cost)),
        el("td", { dataset: { label: "账号池覆盖" } }, coverageNode),
      ),
    );
  }
}

async function loadModels() {
  try {
    const data = await api("/api/models");
    state.models = data.models || [];
    renderModels();
  } catch (err) {
    showBanner(err.message, "error");
  }
}

/* --- Rendering: Usage & Cost Tab ----------------------------------------- */

function renderUsage() {
  const data = state.usage;
  if (!data) return;
  const t = data.totals;
  const hitPct = formatPercent(t.cacheHitRate);

  const stats = $("usage-stats");
  clearNode(stats);
  stats.append(
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "总请求数"),
      el("span", { className: "stat-value" }, String(t.requests)),
      el("span", { className: "hint" }, `成功 ${t.successRequests} · 失败 ${t.errorRequests}`),
    ),
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "总 Token"),
      el("span", { className: "stat-value" }, formatTokens(t.totalTokens)),
      el("span", { className: "hint" }, `输入 ${formatTokens(t.inputTokens + t.cacheReadTokens)} · 输出 ${formatTokens(t.outputTokens)}`),
    ),
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "缓存命中率"),
      el("span", { className: "stat-value" }, hitPct),
      el(
        "span",
        { className: "hint" },
        `缓存 ${formatTokens(t.cacheReadTokens)} ÷ 输入 ${formatTokens(t.inputTokens + t.cacheReadTokens)}`,
      ),
    ),
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "缓存读取 / 输出"),
      el("span", { className: "stat-value" }, `${formatTokens(t.cacheReadTokens)} / ${formatTokens(t.outputTokens)}`),
      el("span", { className: "hint" }, `未缓存输入 ${formatTokens(t.inputTokens)}`),
    ),
    el(
      "div",
      { className: "stat-tile" },
      el("span", { className: "stat-label" }, "目录价估算成本"),
      el("span", { className: "stat-value" }, `≈${formatCost(t.costUsd)}`),
      el(
        "span",
        { className: "hint" },
        t.unpricedTokens > 0 ? `另有 ${formatTokens(t.unpricedTokens)} 未定价 Token` : `平均耗时 ${t.avgLatencyMs}ms`,
      ),
    ),
  );
  // By model
  const mBody = $("usage-models-tbody");
  clearNode(mBody);
  if (data.byModel.length === 0) {
    mBody.append(el("tr", null, el("td", { colSpan: 6, className: "empty-state" }, "暂无记录")));
  } else {
    for (const r of data.byModel) {
      mBody.append(
        el(
          "tr",
          null,
          el("td", { dataset: { label: "模型" }, className: "mono" }, r.model),
          el("td", { dataset: { label: "请求" }, className: "tabular" }, r.requests),
          el("td", { dataset: { label: "总 Token" }, className: "tabular" }, formatTokens(r.totalTokens)),
          el("td", { dataset: { label: "缓存读取" }, className: "tabular" }, formatTokens(r.cacheReadTokens)),
          el("td", { dataset: { label: "缓存命中率" }, className: "tabular" }, formatPercent(r.cacheHitRate)),
          el("td", { dataset: { label: "估算成本" }, className: "tabular" }, `≈${formatCost(r.costUsd)}`),
        ),
      );
    }
  }

  // By account
  const aBody = $("usage-accounts-tbody");
  clearNode(aBody);
  if (data.byAccount.length === 0) {
    aBody.append(el("tr", null, el("td", { colSpan: 5, className: "empty-state" }, "暂无记录")));
  } else {
    for (const r of data.byAccount) {
      aBody.append(
        el(
          "tr",
          null,
          el("td", { dataset: { label: "账号" } }, r.accountName),
          el("td", { dataset: { label: "成功 / 总数" }, className: "tabular" }, `${r.successRequests} / ${r.requests}`),
          el("td", { dataset: { label: "总 Token" }, className: "tabular" }, formatTokens(r.totalTokens)),
          el("td", { dataset: { label: "缓存命中率" }, className: "tabular" }, formatPercent(r.cacheHitRate)),
          el("td", { dataset: { label: "估算成本" }, className: "tabular" }, `≈${formatCost(r.costUsd)}`),
        ),
      );
    }
  }

  // By API key
  const kBody = $("usage-api-keys-tbody");
  clearNode(kBody);
  const apiKeyRows = data.byApiKey ?? [];
  if (apiKeyRows.length === 0) {
    kBody.append(el("tr", null, el("td", { colSpan: 8, className: "empty-state" }, "暂无 API Key 统计")));
  } else {
    for (const r of apiKeyRows) {
      let statusLabel = "启用";
      let statusClass = "chip-success";
      if (r.kind === "deleted") {
        statusLabel = "已删除";
        statusClass = "chip-danger";
      } else if (r.kind === "env") {
        statusLabel = "环境变量";
        statusClass = "chip-info";
      } else if (r.kind === "open") {
        statusLabel = "开放代理";
        statusClass = "chip-warn";
      } else if (!r.enabled) {
        statusLabel = "停用";
        statusClass = "chip-neutral";
      }
      kBody.append(
        el(
          "tr",
          null,
          el(
            "td",
            { dataset: { label: "Key" } },
            el("div", { className: "model-cell-title" }, r.name),
            el("div", { className: "mono hint" }, r.keyPrefix || "—"),
          ),
          el(
            "td",
            { dataset: { label: "状态" } },
            el("span", { className: `chip ${statusClass}` }, statusLabel),
          ),
          el(
            "td",
            { dataset: { label: "成功 / 总数" }, className: "tabular" },
            `${r.successRequests} / ${r.requests}`,
          ),
          el(
            "td",
            { dataset: { label: "输入 / 缓存 / 输出" }, className: "tabular" },
            `${formatTokens(r.inputTokens)} / ${formatTokens(r.cacheReadTokens)} / ${formatTokens(r.outputTokens)}`,
          ),
          el("td", { dataset: { label: "总 Token" }, className: "tabular" }, formatTokens(r.totalTokens)),
          el("td", { dataset: { label: "缓存命中率" }, className: "tabular" }, formatPercent(r.cacheHitRate)),
          el(
            "td",
            { dataset: { label: "估算成本" }, className: "tabular" },
            `≈${formatCost(r.costUsd)}${r.unpricedTokens > 0 ? ` · ${formatTokens(r.unpricedTokens)} 未定价` : ""}`,
          ),
          el("td", { dataset: { label: "最近使用" }, className: "hint" }, formatDateTime(r.lastAt)),
        ),
      );
    }
  }

  // By session
  const sBody = $("usage-sessions-tbody");
  clearNode(sBody);
  if (data.bySession.length === 0) {
    sBody.append(el("tr", null, el("td", { colSpan: 6, className: "empty-state" }, "暂无会话统计")));
  } else {
    for (const r of data.bySession) {
      sBody.append(
        el(
          "tr",
          null,
          el("td", { dataset: { label: "Session ID" }, className: "mono" }, r.sessionId),
          el("td", { dataset: { label: "请求数" }, className: "tabular" }, r.requests),
          el(
            "td",
            { dataset: { label: "输入 / 缓存 / 输出" }, className: "tabular" },
            `${formatTokens(r.inputTokens)} / ${formatTokens(r.cacheReadTokens)} / ${formatTokens(r.outputTokens)}`,
          ),
          el("td", { dataset: { label: "缓存命中率" }, className: "tabular" }, formatPercent(r.cacheHitRate)),
          el("td", { dataset: { label: "估算成本" }, className: "tabular" }, `≈${formatCost(r.costUsd)}`),
          el("td", { dataset: { label: "最近活跃" }, className: "hint" }, formatDateTime(r.lastAt)),
        ),
      );
    }
  }

  // Recent requests
  const recentItems = state.usageRecent?.items ?? data.recent ?? [];
  const rBody = $("usage-recent-tbody");
  clearNode(rBody);
  if (recentItems.length === 0) {
    rBody.append(el("tr", null, el("td", { colSpan: 10, className: "empty-state" }, "暂无请求明细")));
  } else {
    for (const r of recentItems) {
      const ok = r.status >= 200 && r.status < 300;
      rBody.append(
        el(
          "tr",
          null,
          el("td", { dataset: { label: "时间" }, className: "hint tabular" }, formatDateTime(r.createdAt)),
          el(
            "td",
            { dataset: { label: "状态" } },
            el("span", { className: `chip ${ok ? "chip-success" : "chip-danger"}`, title: r.error || "" }, String(r.status)),
          ),
          el("td", { dataset: { label: "账号" } }, r.accountName || "—"),
          el(
            "td",
            { dataset: { label: "模型" } },
            el("span", { className: "mono" }, r.model),
            r.error ? el("div", { className: "field-error" }, r.error.slice(0, 120)) : null,
          ),
          el(
            "td",
            { dataset: { label: "类型" } },
            el(
              "span",
              { className: `chip ${r.stream ? "chip-info" : "chip-neutral"}` },
              r.stream ? "流式" : "非流式",
            ),
          ),
          el("td", { dataset: { label: "耗时" }, className: "tabular" }, `${r.latencyMs}ms`),
          el(
            "td",
            { dataset: { label: "首字" }, className: "tabular" },
            r.firstTokenMs > 0 ? `${r.firstTokenMs}ms` : "—",
          ),
          el(
            "td",
            { dataset: { label: "Token" }, className: "tabular" },
            `${formatTokens(r.totalTokens)}${r.cacheReadTokens > 0 ? ` (${formatTokens(r.cacheReadTokens)})` : ""}`,
          ),
          el("td", { dataset: { label: "缓存命中率" }, className: "tabular" }, formatPercent(r.cacheHitRate)),
          el("td", { dataset: { label: "成本" }, className: "tabular" }, `≈${formatCost(r.costUsd)}`),
        ),
      );
    }
  }
  renderUsageRecentPagination();
}

function renderUsageRecentPagination() {
  const meta = state.usageRecent;
  const pageLabel = $("usage-recent-page");
  const status = $("usage-recent-status");
  if (meta) {
    pageLabel.textContent = meta.total > 0 ? `第 ${meta.page} / ${meta.totalPages} 页` : "第 1 / 1 页";
    status.textContent = `每页 ${meta.pageSize} 条 · 共 ${meta.total} 条 · 每 15 秒自动刷新 · 已更新 ${formatDateTime(Date.now())}`;
  }
  $("usage-recent-prev").disabled = !meta?.hasPrev;
  $("usage-recent-next").disabled = !meta?.hasNext;
  $("usage-recent-newest").disabled = !meta || meta.page <= 1;
}

async function loadUsage({ silent = false, background = false, forceRefresh = false } = {}) {
  if (background && usageLoadInFlight) return;
  const sequence = ++usageLoadSequence;
  const range = state.usageRange;
  const page = state.usageRecentPage;
  const pageSize = state.usageRecentPageSize;
  const refreshQuery = forceRefresh ? "&refresh=1" : "";
  usageLoadInFlight = true;
  try {
    const [summary, recent] = await Promise.all([
      api(`/api/usage?range=${encodeURIComponent(range)}&recent=0${refreshQuery}`),
      api(
        `/api/usage/recent?range=${encodeURIComponent(range)}&page=${page}&pageSize=${pageSize}`,
      ),
    ]);
    if (sequence !== usageLoadSequence) return;
    state.usage = summary;
    state.usageRecent = recent;
    state.usageRecentPage = recent.page;
    renderUsage();
  } catch (err) {
    if (sequence === usageLoadSequence && !silent) showBanner(err.message, "error");
  } finally {
    if (sequence === usageLoadSequence) usageLoadInFlight = false;
  }
}

/* --- Rendering: Gateway Keys & Settings Tab ------------------------------ */

function renderConnectSnippet() {
  const base = `${window.location.origin}/v1`;
  $("connect-snippet").textContent = [
    `# OpenAI-compatible Base URL: ${base}`,
    `curl ${base}/chat/completions \\`,
    `  -H "Authorization: Bearer <YOUR_GATEWAY_API_KEY>" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{`,
    `    "model": "deepseek-v4-1-flash-1017",`,
    `    "messages": [{"role": "user", "content": "Hello!"}],`,
    `    "stream": true`,
    `  }'`,
  ].join("\n");
}

function renderProxyKeys() {
  const meta = state.keysMeta;
  const parts = [];
  if (meta.staticKeyCount > 0) parts.push(`另有 ${meta.staticKeyCount} 个通过环境变量 PROXY_API_KEYS 配置的静态 Key`);
  if (meta.allowUnauthenticatedProxy) parts.push("当前允许无鉴权调用 (ALLOW_UNAUTHENTICATED_PROXY=true)");
  $("keys-summary-hint").textContent =
    parts.length > 0
      ? `客户端通过 Authorization: Bearer <key> 调用 /v1/* · ${parts.join(" · ")}`
      : "客户端调用 /v1/* 接口时需携带下方生成的 Bearer API Key。";

  const tbody = $("keys-tbody");
  clearNode(tbody);
  if (state.keys.length === 0) {
    tbody.append(el("tr", null, el("td", { colSpan: 5, className: "empty-state" }, "尚未生成网关 API Key。")));
    return;
  }

  for (const key of state.keys) {
    const revealed = state.revealedKeyIds.has(key.id) && key.canCopy;
    tbody.append(
      el(
        "tr",
        null,
        el("td", { dataset: { label: "名称" } }, key.name),
        el(
          "td",
          { dataset: { label: "API Key" }, className: "mono" },
          revealed ? key.secret : key.keyPrefix,
        ),
        el(
          "td",
          { dataset: { label: "状态" } },
          el("span", { className: `chip ${key.enabled ? "chip-success" : "chip-neutral"}` }, key.enabled ? "启用" : "停用"),
        ),
        el("td", { dataset: { label: "最近使用" }, className: "hint" }, formatDateTime(key.lastUsedAt)),
        el(
          "td",
          { dataset: { label: "操作" } },
          el(
            "div",
            { className: "btn-row" },
            key.canCopy
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "btn btn-sm",
                    onClick: () => void copyText(key.secret, `已复制 API Key「${key.name}」。`),
                  },
                  "复制",
                )
              : el(
                  "button",
                  {
                    type: "button",
                    className: "btn btn-sm",
                    disabled: true,
                    title: "此 Key 生成于升级前（仅存哈希），无法恢复明文，请重新生成",
                  },
                  "不可复制",
                ),
            key.canCopy
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "btn btn-sm",
                    "aria-pressed": String(revealed),
                    onClick: () => {
                      if (state.revealedKeyIds.has(key.id)) state.revealedKeyIds.delete(key.id);
                      else state.revealedKeyIds.add(key.id);
                      renderProxyKeys();
                    },
                  },
                  revealed ? "隐藏" : "显示",
                )
              : null,
            el(
              "button",
              {
                type: "button",
                className: "btn btn-sm",
                onClick: async () => {
                  try {
                    const res = await api(`/api/api-keys/${encodeURIComponent(key.id)}`, {
                      method: "PATCH",
                      body: JSON.stringify({ enabled: !key.enabled }),
                    });
                    state.keys = res.keys;
                    renderProxyKeys();
                  } catch (err) {
                    showBanner(err.message, "error");
                  }
                },
              },
              key.enabled ? "停用" : "启用",
            ),
            el(
              "button",
              {
                type: "button",
                className: "btn btn-sm btn-ghost",
                onClick: async () => {
                  const ok = await confirmAction(
                    `吊销 API Key「${key.name}」？`,
                    "吊销后使用该 Key 的客户端将立即收到 401 鉴权错误。",
                    "确认吊销",
                  );
                  if (!ok) return;
                  try {
                    await api(`/api/api-keys/${encodeURIComponent(key.id)}`, { method: "DELETE" });
                    state.revealedKeyIds.delete(key.id);
                    await loadGatewayTab();
                    showBanner(`已吊销 API Key「${key.name}」。`);
                  } catch (err) {
                    showBanner(err.message, "error");
                  }
                },
              },
              "吊销",
            ),
          ),
        ),
      ),
    );
  }
}

function populateSettingsForm(settings) {
  if (!settings) return;
  const form = $("settings-form");
  const setRadio = (name, val) => {
    const radio = form.querySelector(`input[name="${name}"][value="${val}"]`);
    if (radio) radio.checked = true;
  };
  setRadio("routingStrategy", settings.routingStrategy);
  setRadio("defaultReasoningStrategy", settings.defaultReasoningStrategy);
  setRadio("reasoningOutputMode", settings.reasoningOutputMode);
  setRadio("imageCapPolicy", settings.imageCapPolicy);
  setRadio("budgetFallbackMode", settings.budgetFallbackMode || "vibe_then_api");

  $("set-stickySession").checked = settings.stickySession !== false;
  $("set-maxConcurrentPerAccount").value = String(settings.maxConcurrentPerAccount ?? 8);
  $("set-replayReasoning").checked = settings.replayReasoning !== false;
  $("set-sendAffinity").checked = settings.sendAffinity !== false;
  $("set-bypassRewrite").checked = settings.bypassRewrite === true;

  $("set-imageMaxImages").value = String(settings.imageMaxImages);
  $("set-imageCountQuantum").value = String(settings.imageCountQuantum);
  $("set-defaultBaseURL").value = settings.defaultBaseURL;
  $("set-callSource").value = typeof settings.callSource === "string" ? settings.callSource : "";
  $("set-firstTokenTimeoutSec").value = String(
    settings.firstTokenTimeoutSec ?? 30,
  );
  $("set-nonStreamHeadersTimeoutSec").value = String(
    settings.nonStreamHeadersTimeoutSec ?? 120,
  );
  $("set-maxFailoverAttempts").value = String(settings.maxFailoverAttempts);
  $("set-budgetRefreshIntervalMin").value = String(settings.budgetRefreshIntervalMin);
  $("set-logRetentionDays").value = String(settings.logRetentionDays ?? 7);
}

async function loadGatewayTab() {
  try {
    const [keysData, settingsData] = await Promise.all([api("/api/api-keys"), api("/api/settings")]);
    state.keys = keysData.keys || [];
    state.keysMeta = {
      staticKeyCount: keysData.staticKeyCount || 0,
      allowUnauthenticatedProxy: keysData.allowUnauthenticatedProxy === true,
    };
    state.settings = settingsData.settings;
    renderProxyKeys();
    populateSettingsForm(state.settings);
  } catch (err) {
    showBanner(err.message, "error");
  }
}

/* --- Boot & Event Wiring ------------------------------------------------- */

async function copyText(text, successMsg) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      showBanner(successMsg);
      return;
    }
  } catch {
    // Fall through to execCommand fallback (e.g. non-HTTPS remote IP deployment)
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.className = "visually-hidden";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (ok) {
      showBanner(successMsg);
      return;
    }
  } catch {
    // Fall through to error banner
  }
  showBanner("浏览器阻止了自动复制，请点击「显示」后手动选择复制。", "error");
}

function wireEvents() {
  installDialogFallbacks();
  installSecretToggles();

  // Login form
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("admin-token-input");
    const errNode = $("login-error");
    errNode.textContent = "";
    const token = input.value.trim();
    if (!token) {
      input.setAttribute("aria-invalid", "true");
      errNode.textContent = "请输入管理员 Token。";
      input.focus();
      return;
    }
    input.removeAttribute("aria-invalid");
    const btn = $("login-submit");
    btn.disabled = true;
    try {
      await api("/api/auth/login", { method: "POST", body: JSON.stringify({ token }) });
      input.value = "";
      enterAppView();
      switchTab(pageFromPath(window.location.pathname), { historyMode: "replace" });
    } catch (err) {
      input.setAttribute("aria-invalid", "true");
      errNode.textContent = err.message;
      input.focus();
    } finally {
      btn.disabled = false;
    }
  });

  $("logout-btn").addEventListener("click", async () => {
    stopPkcePolling();
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch {
      // Ignore
    }
    enterLoginView();
  });

  // Multi-page URL navigation (/accounts, /models, /usage, /gateway)
  for (const link of document.querySelectorAll(".nav-link")) {
    link.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      switchTab(link.dataset.page, { historyMode: "push" });
    });
  }
  window.addEventListener("popstate", () => {
    if (!state.authenticated) return;
    switchTab(pageFromPath(window.location.pathname), { historyMode: "none" });
  });

  // Accounts actions
  $("btn-manual-add").addEventListener("click", () => openAccountDialog(null));
  $("btn-batch-import").addEventListener("click", () => {
    $("batch-import-file").value = "";
    $("batch-import-text").value = "";
    $("batch-import-priority").value = "100";
    $("batch-import-error").textContent = "";
    $("batch-import-dialog").showModal();
  });
  $("btn-batch-export").addEventListener("click", async () => {
    if (state.accounts.length === 0) {
      showBanner("账号池为空，没有可导出的账号。", "error");
      return;
    }
    const ok = await confirmAction(
      "导出全部账号？",
      "导出文件包含 Vibe / Studio API Key 明文，可用于在另一台网关完整恢复账号。请妥善保管，不要提交到 Git、网盘或公开聊天。",
      "确认导出",
    );
    if (!ok) return;
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const link = document.createElement("a");
    link.href = "/api/accounts/export";
    link.download = `mistral-vibe-gateway-accounts-${stamp}.json`;
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    link.remove();
    showBanner("账号导出已开始。文件包含明文密钥，请妥善保管。");
  });
  $("batch-import-file").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    const errNode = $("batch-import-error");
    if (!file) return;
    errNode.textContent = "";
    try {
      const content = await file.text();
      if (!content.trim()) throw new Error("文件内容为空。");
      if (/\.json$/i.test(file.name)) {
        let parsed;
        try {
          parsed = JSON.parse(content);
        } catch {
          throw new Error("JSON 文件格式无效，请选择本页面导出的账号文件。");
        }
        const accounts = Array.isArray(parsed) ? parsed : parsed?.accounts;
        if (!Array.isArray(accounts)) throw new Error("JSON 文件缺少 accounts 数组。");
      }
      $("batch-import-text").value = content;
    } catch (err) {
      e.target.value = "";
      errNode.textContent = err instanceof Error ? err.message : String(err);
    }
  });
  $("btn-pkce-add").addEventListener("click", () => openPkceDialog("", ""));
  $("account-form").addEventListener("submit", handleAccountFormSubmit);
  $("account-test-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const accountId = state.accountTestAccountId;
    const generation = state.accountTestGeneration;
    const model = $("account-test-model").value;
    const errNode = $("account-test-error");
    const resultNode = $("account-test-result");
    const btn = $("account-test-submit");

    errNode.textContent = "";
    resultNode.hidden = false;
    if (!accountId) {
      errNode.textContent = "测试账号已失效，请重新打开测试窗口。";
      return;
    }
    if (!model) {
      errNode.textContent = "请选择一个测试模型。";
      return;
    }

    btn.disabled = true;
    btn.textContent = "测试中…";
    $("account-test-status").textContent = "请求中…";
    $("account-test-first-token").textContent = "—";
    $("account-test-latency").textContent = "—";
    $("account-test-preview").textContent = "> hi\n\n正在等待模型返回…";
    try {
      const res = await api("/api/accounts/" + encodeURIComponent(accountId) + "/test-stream", {
        method: "POST",
        body: JSON.stringify({ model }),
      });
      if (generation !== state.accountTestGeneration) return;

      resultNode.hidden = false;
      $("account-test-status").textContent = res.status > 0 ? String(res.status) : "—";
      $("account-test-first-token").textContent =
        Number(res.firstTokenMs) > 0 ? res.firstTokenMs + "ms" : "—";
      $("account-test-latency").textContent =
        Number(res.latencyMs) > 0 ? res.latencyMs + "ms" : "—";
      $("account-test-preview").textContent = res.preview || (res.ok ? "模型没有返回文本内容。" : "请求失败，未收到返回内容。");
      if (!res.ok) errNode.textContent = res.error || "流式测试失败。";
    } catch (err) {
      if (generation === state.accountTestGeneration) {
        errNode.textContent = err.message;
        $("account-test-preview").textContent = "> hi\n\n请求失败，未收到返回内容。";
      }
    } finally {
      if (generation === state.accountTestGeneration) {
        btn.disabled = false;
        btn.textContent = "开始测试";
      }
    }
  });
  $("batch-import-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errNode = $("batch-import-error");
    errNode.textContent = "";
    const text = $("batch-import-text").value.trim();
    if (!text) {
      errNode.textContent = "请粘贴至少一行账号信息。";
      $("batch-import-text").focus();
      return;
    }
    const priority = Number($("batch-import-priority").value) || 100;
    const btn = $("batch-import-submit");
    btn.disabled = true;
    btn.textContent = "正在导入并同步…";
    try {
      const res = await api("/api/accounts/batch-import", {
        method: "POST",
        body: JSON.stringify({ text, priority }),
      });
      $("batch-import-dialog").close();
      await loadOverviewAndAccounts();
      const c = res.counts || { imported: 0, skipped: 0, failed: 0 };
      const msg = `批量导入完成：成功 ${c.imported} 个，跳过重复 ${c.skipped} 个${c.failed > 0 ? `，失败 ${c.failed} 个` : ""}。`;
      showBanner(msg, c.imported === 0 && c.failed > 0 ? "error" : "success");
    } catch (err) {
      errNode.textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = "开始导入";
    }
  });

  $("btn-refresh-budgets").addEventListener("click", async (e) => {
    e.target.disabled = true;
    try {
      const res = await api("/api/accounts/refresh-all-budgets", { method: "POST" });
      await loadOverviewAndAccounts();
      const refreshed = Number(res?.refreshedCount);
      const skipped = Number(res?.skippedCount);
      if (Number.isFinite(refreshed) && Number.isFinite(skipped) && skipped > 0) {
        showBanner(
          refreshed > 0
            ? `已刷新 ${refreshed} 个可用/到期探测账号，跳过 ${skipped} 个未到 6 小时探测期的耗尽账号。`
            : `全部 ${skipped} 个耗尽账号均未到 6 小时探测期，已跳过刷新。`,
        );
      } else {
        showBanner("已刷新普通账号及已到 6 小时探测时间的耗尽账号。");
      }
    } catch (err) {
      showBanner(err.message, "error");
    } finally {
      e.target.disabled = false;
    }
  });

  // PKCE dialog controls
  const closePkce = () => {
    stopPkcePolling();
    const dlg = $("pkce-dialog");
    if (dlg.open) dlg.close();
  };
  $("pkce-close-x").addEventListener("click", closePkce);
  $("pkce-cancel-setup").addEventListener("click", closePkce);
  $("pkce-stop-btn").addEventListener("click", closePkce);
  $("pkce-dialog").addEventListener("close", stopPkcePolling);
  $("pkce-start-btn").addEventListener("click", () => void runPkceSignIn());
  $("pkce-open-link").addEventListener("click", () => {
    const href = $("pkce-url-input").value;
    if (href) window.open(href, "_blank", "noopener,noreferrer");
  });
  $("pkce-copy-link").addEventListener("click", () => {
    const href = $("pkce-url-input").value;
    if (href) void copyText(href, "已复制 Mistral 授权链接。");
  });

  // Accounts list search, filter & pagination
  $("account-search-form").addEventListener("submit", (e) => e.preventDefault());
  $("account-search-input").addEventListener("input", (e) => {
    state.accountFilter = e.target.value;
    state.accountsPage = 1;
    renderAccounts();
  });
  for (const btn of document.querySelectorAll("#account-filter-group .seg-btn")) {
    btn.addEventListener("click", () => {
      state.accountStatusFilter = btn.dataset.accountFilter || "all";
      state.accountsPage = 1;
      for (const b of document.querySelectorAll("#account-filter-group .seg-btn")) {
        b.setAttribute("aria-pressed", String(b === btn));
      }
      renderAccounts();
    });
  }
  $("accounts-page-size").addEventListener("change", (e) => {
    const size = Number(e.target.value);
    if (Number.isFinite(size) && size >= 10) {
      state.accountsPageSize = size;
      state.accountsPage = 1;
      renderAccounts();
    }
  });
  $("accounts-page-first").addEventListener("click", () => {
    state.accountsPage = 1;
    renderAccounts();
  });
  $("accounts-page-prev").addEventListener("click", () => {
    state.accountsPage = Math.max(1, state.accountsPage - 1);
    renderAccounts();
  });
  $("accounts-page-next").addEventListener("click", () => {
    state.accountsPage += 1;
    renderAccounts();
  });
  $("accounts-page-last").addEventListener("click", () => {
    const filtered = getFilteredAccounts();
    state.accountsPage = Math.max(1, Math.ceil(filtered.length / Math.max(10, Number(state.accountsPageSize) || 20)));
    renderAccounts();
  });

  // Models tab
  $("model-search-form").addEventListener("submit", (e) => e.preventDefault());
  $("model-search-input").addEventListener("input", (e) => {
    state.modelFilter = e.target.value;
    renderModels();
  });
  $("btn-discover-models").addEventListener("click", async (e) => {
    e.target.disabled = true;
    try {
      const res = await api("/api/models/discover", { method: "POST" });
      state.models = res.models || [];
      renderModels();
      const okCount = (res.results || []).filter((r) => r.ok).length;
      showBanner(`已完成 ${okCount}/${(res.results || []).length} 个账号的模型目录同步。`);
    } catch (err) {
      showBanner(err.message, "error");
    } finally {
      e.target.disabled = false;
    }
  });

  // Usage tab
  for (const btn of document.querySelectorAll("#usage-range-group .seg-btn")) {
    btn.addEventListener("click", () => {
      state.usageRange = btn.dataset.range;
      state.usageRecentPage = 1;
      for (const b of document.querySelectorAll("#usage-range-group .seg-btn")) {
        b.setAttribute("aria-pressed", String(b === btn));
      }
      void loadUsage();
    });
  }
  $("btn-refresh-usage").addEventListener("click", () => void loadUsage({ forceRefresh: true }));
  $("usage-recent-prev").addEventListener("click", () => {
    if (!state.usageRecent?.hasPrev) return;
    state.usageRecentPage = Math.max(1, state.usageRecent.page - 1);
    void loadUsage();
  });
  $("usage-recent-next").addEventListener("click", () => {
    if (!state.usageRecent?.hasNext) return;
    state.usageRecentPage = state.usageRecent.page + 1;
    void loadUsage();
  });
  $("usage-recent-newest").addEventListener("click", () => {
    state.usageRecentPage = 1;
    void loadUsage();
  });

  // Performance Monitor tab
  for (const btn of document.querySelectorAll("[data-monitor-window]")) {
    btn.addEventListener("click", () => {
      state.monitorWindow = btn.dataset.monitorWindow || "5m";
      for (const b of document.querySelectorAll("[data-monitor-window]")) {
        b.setAttribute("aria-pressed", String(b === btn));
      }
      void loadMonitor();
    });
  }
  $("btn-refresh-monitor").addEventListener("click", () => void loadMonitor({ forceRefresh: true }));
  $("btn-monitor-probe").addEventListener("click", () => void runMonitorProbe());

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshActiveTab();
  });

  // Gateway tab
  $("btn-copy-curl").addEventListener("click", () => {
    void copyText($("connect-snippet").textContent, "已复制接入 curl 示例。");
  });

  $("create-key-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("new-key-name");
    const name = input.value.trim();
    if (!name) {
      input.focus();
      return;
    }
    try {
      const res = await api("/api/api-keys", { method: "POST", body: JSON.stringify({ name }) });
      input.value = "";
      $("created-key-value").value = res.plaintext;
      $("key-created-dialog").showModal();
      await loadGatewayTab();
    } catch (err) {
      showBanner(err.message, "error");
    }
  });

  $("btn-copy-created-key").addEventListener("click", () => {
    void copyText($("created-key-value").value, "已复制网关 API Key。");
  });

  $("settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.checkValidity()) {
      form.reportValidity();
      return;
    }
    const fd = new FormData(form);
    const payload = {
      routingStrategy: String(fd.get("routingStrategy") || "smart"),
      stickySession: $("set-stickySession").checked,
      maxConcurrentPerAccount: Number(fd.get("maxConcurrentPerAccount")),
      firstTokenTimeoutSec: Number(fd.get("firstTokenTimeoutSec")),
      nonStreamHeadersTimeoutSec: Number(fd.get("nonStreamHeadersTimeoutSec")),
      logRetentionDays: Number(fd.get("logRetentionDays")),
      defaultReasoningStrategy: String(fd.get("defaultReasoningStrategy") || "high"),
      reasoningOutputMode: String(fd.get("reasoningOutputMode") || "reasoning_content"),
      replayReasoning: $("set-replayReasoning").checked,
      imageCapPolicy: String(fd.get("imageCapPolicy") || "offload"),
      imageMaxImages: Number(fd.get("imageMaxImages")) || 20,
      imageCountQuantum: Number(fd.get("imageCountQuantum")) || 4,
      sendAffinity: $("set-sendAffinity").checked,
      bypassRewrite: $("set-bypassRewrite").checked,
      defaultBaseURL: String(fd.get("defaultBaseURL") || "").trim(),
      budgetFallbackMode: String(fd.get("budgetFallbackMode") || "vibe_then_api"),
      callSource: String(fd.get("callSource") || "").trim(),
      maxFailoverAttempts: Number(fd.get("maxFailoverAttempts")) || 3,
      budgetRefreshIntervalMin: Number(fd.get("budgetRefreshIntervalMin")),
    };
    const btn = $("btn-save-settings");
    btn.disabled = true;
    try {
      const res = await api("/api/settings", { method: "PATCH", body: JSON.stringify(payload) });
      state.settings = res.settings;
      populateSettingsForm(state.settings);
      showBanner("网关设置已保存并立即生效。");
    } catch (err) {
      showBanner(err.message, "error");
    } finally {
      btn.disabled = false;
    }
  });
}

async function boot() {
  wireEvents();
  try {
    const status = await api("/api/auth/status");
    if (status.authenticated) {
      enterAppView();
      switchTab(pageFromPath(window.location.pathname), { historyMode: "replace" });
    } else {
      enterLoginView();
    }
  } catch {
    enterLoginView();
  }
}

void boot();
