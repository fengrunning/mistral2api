import { LRUCache } from "lru-cache";
import { discoverModelsFromAccount, RETIRED_MODEL_IDS } from "./catalogue.js";
import { ATTRIBUTION_UA, DEFAULT_BASE_URL } from "./config.js";
import { resolveAccountOutboundIp, upstreamFetch } from "./http-client.js";

const BILLING_SUBSCRIPTION_PATH = "billing/subscription";
const BILLING_BUDGET_PATH = "billing/budget";
const SESSION_AFFINITY_TTL_MS = 2 * 60 * 60 * 1000;
const SESSION_AFFINITY_MAX = 10_000;
const PRUNE_INTERVAL_MS = 2 * 60 * 1000;
const PRUNE_DRAIN_DELAY_MS = 250;
const LIMIT_REPORT_THROTTLE_MS = 2_000;
const TRANSIENT_STREAK_WINDOW_MS = 60_000;
const TRANSIENT_COOLDOWN_MS = 30_000;
const BUCKET_402_COOLDOWN_MS = 60 * 60 * 1000;
const MODEL_TIER_BLOCK_MS = 10 * 60 * 1000;
const REGULAR_BUDGET_REFRESH_CONCURRENCY = 4;
export const EXHAUSTED_BUDGET_PROBE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const EXHAUSTED_BUDGET_PROBE_STAGGER_MS = 10_000;
const EXHAUSTED_BUDGET_PROBE_CHECK_MS = 60 * 1000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") {
    const val = headers.get(name);
    if (val !== null && val !== undefined) return val;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function resetInstant(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (text.length === 0) return undefined;
  const num = Number(text);
  if (Number.isFinite(num) && num >= 0) {
    return num > 1e7 ? num * 1000 : Date.now() + num * 1000;
  }
  const parsedDate = Date.parse(text);
  if (Number.isFinite(parsedDate) && parsedDate > Date.now()) {
    return parsedDate;
  }
  return undefined;
}

function parseNum(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (text.length === 0) return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

function firstHeader(headers, names) {
  for (const name of names) {
    const value = headerValue(headers, name);
    if (value !== undefined && value !== null && String(value).trim() !== "") return value;
  }
  return undefined;
}

function readLimitPair(headers, limitNames, remainingNames, resetNames) {
  const limit = firstHeader(headers, limitNames);
  const remaining = firstHeader(headers, remainingNames);
  const reset = firstHeader(headers, resetNames);
  if (limit === undefined && remaining === undefined && reset === undefined) return undefined;
  return {
    limit: parseNum(limit),
    remaining: parseNum(remaining),
    resetAt: resetInstant(reset),
  };
}

export function meterOf(budget) {
  if (!budget || typeof budget !== "object") return null;
  const percent = typeof budget.usage_percentage === "number" ? budget.usage_percentage : undefined;
  const total = typeof budget.initial_budget === "number" ? budget.initial_budget : undefined;
  return {
    percent,
    total,
    used: percent === undefined || total === undefined ? undefined : (percent / 100) * total,
    currency: typeof budget.currency === "string" ? budget.currency : "USD",
    resetAt: typeof budget.reset_at === "string" ? budget.reset_at : undefined,
    paygEnabled: budget.payg_enabled === true,
  };
}

export function describeFetchError(err) {
  const message = err instanceof Error ? err.message : String(err);
  const cause = err?.cause;
  const code = typeof cause?.code === "string" ? cause.code : "";
  const causeMessage = cause instanceof Error ? cause.message : "";
  const details = [code, causeMessage].filter(
    (value, index, values) => value && value !== message && values.indexOf(value) === index,
  );
  return details.length > 0 ? `${message} (${details.join(": ")})` : message;
}

async function fetchJson(url, headers = {}, timeoutMs = 15000, localAddress = "") {
  const response = await upstreamFetch(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    localAddress,
    headers: {
      accept: "application/json",
      "user-agent": ATTRIBUTION_UA,
      ...headers,
    },
  });
  const text = await response.text();
  let payload;
  try {
    payload = text.length > 0 ? JSON.parse(text) : {};
  } catch {
    payload = { raw: text.slice(0, 200) };
  }
  return { status: response.status, ok: response.ok, payload, headers: response.headers };
}

function modelAliases(modelId) {
  const set = new Set([modelId]);
  if (RETIRED_MODEL_IDS[modelId]) set.add(RETIRED_MODEL_IDS[modelId]);
  for (const [alias, canonical] of Object.entries(RETIRED_MODEL_IDS)) {
    if (canonical === modelId) set.add(alias);
  }
  return [...set];
}

export class AccountPool {
  constructor(config, store, options = {}) {
    this.config = config;
    this.store = store;
    this.clusterBridge = options.clusterBridge ?? null;
    this.limitsByAccount = new Map();
    this.bucketCooldowns = new Map();
    this.modelBlockUntil = new Map();
    this.transientStreak = new Map();
    this.inFlightByAccount = new Map();
    this.peerInFlightByAccount = new Map();
    this.lastLimitReportAt = new Map();
    this.sessionAffinity = new LRUCache({
      max: SESSION_AFFINITY_MAX,
      ttl: SESSION_AFFINITY_TTL_MS,
    });
    this.rrCursor = Number.isInteger(options.initialRrCursor) && options.initialRrCursor >= 0 ? options.initialRrCursor : 0;
    this.refreshTimer = null;
    this.pruneTimer = null;
    this.initialPruneTimer = null;
    this.pruneDrainTimer = null;
    this.exhaustedProbeTimer = null;
    this.budgetRefreshAllInFlight = null;
    this.accountBudgetRefreshesInFlight = new Map();
  }

  startBackgroundRefresh() {
    this.stopBackgroundRefresh();
    const settings = this.store.getSettings();
    const minutes = settings.budgetRefreshIntervalMin;
    if (Number.isFinite(minutes) && minutes > 0) {
      this.refreshTimer = setInterval(() => {
        this.refreshAllBudgets().catch(() => {});
      }, minutes * 60 * 1000);
      if (typeof this.refreshTimer.unref === "function") this.refreshTimer.unref();
    }

    // Exhausted accounts get their own scheduler so the normal budget refresh can
    // still be disabled with 0 while the 6-hour exhausted-account probe remains active.
    this.exhaustedProbeTimer = setInterval(() => {
      this.refreshAllBudgets({ includeRegular: false }).catch(() => {});
    }, EXHAUSTED_BUDGET_PROBE_CHECK_MS);
    if (typeof this.exhaustedProbeTimer.unref === "function") this.exhaustedProbeTimer.unref();

    this.#scheduleLogPruning();
  }

  #scheduleLogPruning() {
    const runPrune = () => {
      try {
        const s = this.store.getSettings();
        const maxRows = this.config.logMaxRows ?? 200_000;
        if (s.logRetentionDays <= 0 && maxRows <= 0) return;
        if (typeof this.store.pruneRequestLogsBatch === "function") {
          const { hasMore } = this.store.pruneRequestLogsBatch({
            retentionDays: s.logRetentionDays,
            maxRows,
            batchSize: 5_000,
            maxBatches: 1,
          });
          if (hasMore && !this.pruneDrainTimer) {
            this.pruneDrainTimer = setTimeout(() => {
              this.pruneDrainTimer = null;
              runPrune();
            }, PRUNE_DRAIN_DELAY_MS);
            if (typeof this.pruneDrainTimer.unref === "function") this.pruneDrainTimer.unref();
          }
        } else if (s.logRetentionDays > 0 && typeof this.store.pruneRequestLogs === "function") {
          this.store.pruneRequestLogs({ retentionDays: s.logRetentionDays, maxRows });
        }
      } catch {
        // Best effort background housekeeping
      }
    };
    this.initialPruneTimer = setTimeout(runPrune, 10_000);
    if (typeof this.initialPruneTimer.unref === "function") this.initialPruneTimer.unref();
    this.pruneTimer = setInterval(runPrune, PRUNE_INTERVAL_MS);
    if (typeof this.pruneTimer.unref === "function") this.pruneTimer.unref();
  }

  stopBackgroundRefresh() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.exhaustedProbeTimer) {
      clearInterval(this.exhaustedProbeTimer);
      this.exhaustedProbeTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.initialPruneTimer) {
      clearTimeout(this.initialPruneTimer);
      this.initialPruneTimer = null;
    }
    if (this.pruneDrainTimer) {
      clearTimeout(this.pruneDrainTimer);
      this.pruneDrainTimer = null;
    }
  }

  acquireAccount(accountId) {
    if (!accountId) return 0;
    const next = (this.inFlightByAccount.get(accountId) || 0) + 1;
    this.inFlightByAccount.set(accountId, next);
    return next;
  }

  releaseAccount(accountId) {
    if (!accountId) return 0;
    const prev = this.inFlightByAccount.get(accountId) || 0;
    if (prev <= 1) {
      this.inFlightByAccount.delete(accountId);
      return 0;
    }
    const next = prev - 1;
    this.inFlightByAccount.set(accountId, next);
    return next;
  }

  getAccountInFlight(accountId) {
    return (this.inFlightByAccount.get(accountId) || 0) + (this.peerInFlightByAccount.get(accountId) || 0);
  }

  getTotalInFlight() {
    let total = 0;
    for (const count of this.inFlightByAccount.values()) total += count;
    for (const count of this.peerInFlightByAccount.values()) total += count;
    return total;
  }

  getLocalInFlightSnapshot() {
    const out = {};
    for (const [id, count] of this.inFlightByAccount) {
      if (count > 0) out[id] = count;
    }
    return out;
  }

  applyPeerInFlight(countsObj) {
    this.peerInFlightByAccount.clear();
    if (!countsObj || typeof countsObj !== "object") return;
    for (const [id, count] of Object.entries(countsObj)) {
      const n = Number(count);
      if (Number.isFinite(n) && n > 0) {
        this.peerInFlightByAccount.set(id, Math.round(n));
      }
    }
  }

  clearSessions() {
    this.sessionAffinity.clear();
    this.clusterBridge?.onClearSessions?.();
  }

  applyRemoteClearSessions() {
    this.sessionAffinity.clear();
  }

  #enabledAccountCount() {
    if (typeof this.store.getEnabledAccountCount === "function") {
      return this.store.getEnabledAccountCount();
    }
    return this.store.listAccounts().filter((a) => a.enabled).length;
  }

  /**
   * Capture RPM, TPM, and standalone Retry-After headers for one account.
   */
  captureLimits(accountId, headers, status = 200, { ignoreRetryAfter = false } = {}) {
    if (!accountId || !headers) return;
    const prev = this.limitsByAccount.get(accountId) ?? {
      rpm: null,
      tpm: null,
      retryUntil: 0,
      status: 200,
      at: 0,
    };
    const rpm = readLimitPair(
      headers,
      ["x-ratelimit-limit-req-minute", "ratelimit-limit", "x-ratelimit-limit-requests"],
      ["x-ratelimit-remaining-req-minute", "ratelimit-remaining", "x-ratelimit-remaining-requests"],
      ["x-ratelimit-reset-req-minute", "ratelimit-reset", "x-ratelimit-reset-requests"],
    );
    const tpm = readLimitPair(
      headers,
      ["x-ratelimit-limit-tokens-minute", "x-ratelimit-limit-tokens", "ratelimit-limit-tokens"],
      ["x-ratelimit-remaining-tokens-minute", "x-ratelimit-remaining-tokens", "ratelimit-remaining-tokens"],
      ["x-ratelimit-reset-tokens-minute", "x-ratelimit-reset-tokens", "ratelimit-reset-tokens"],
    );
    // Only treat Retry-After as a rate-limit signal on HTTP 429 (and not when
    // ignoring cluster-level capacity congestion headers on a healthy account).
    const retryAfter = status === 429 && !ignoreRetryAfter ? headerValue(headers, "retry-after") : undefined;
    const retryUntil = resetInstant(retryAfter);

    if (!rpm && !tpm && !retryUntil) return;

    const next = {
      rpm: rpm ?? prev.rpm,
      tpm: tpm ?? prev.tpm,
      retryUntil:
        status === 429 && !ignoreRetryAfter
          ? (retryUntil ?? prev.retryUntil)
          : prev.retryUntil > Date.now()
            ? prev.retryUntil
            : 0,
      status,
      at: Date.now(),
    };
    this.limitsByAccount.set(accountId, next);

    // Proactively steer traffic away from a 0-remaining account only when another
    // enabled account is available; a sole account should not self-block on header hints.
    let exhaustedReset = 0;
    if (!ignoreRetryAfter && (status === 429 || this.#enabledAccountCount() > 1)) {
      exhaustedReset = this.#exhaustedResetAt(next);
      if (exhaustedReset > Date.now()) {
        this.store.setAccountCooldown(accountId, {
          until: exhaustedReset,
          reason: "RATE_LIMIT",
          lastError: "Rate limit budget exhausted (from response headers).",
        });
      }
    }

    if (this.clusterBridge?.onRateLimits) {
      const now = next.at;
      const lastReported = this.lastLimitReportAt.get(accountId) || 0;
      if (status === 429 || exhaustedReset > now || now - lastReported >= LIMIT_REPORT_THROTTLE_MS) {
        this.lastLimitReportAt.set(accountId, now);
        this.clusterBridge.onRateLimits(accountId, next);
      }
    }
  }

  applyRemoteRateLimits(accountId, limits) {
    if (!accountId) return;
    if (!limits) {
      this.limitsByAccount.delete(accountId);
      return;
    }
    const prev = this.limitsByAccount.get(accountId);
    if (!prev || (limits.at || 0) >= (prev.at || 0)) {
      this.limitsByAccount.set(accountId, limits);
    }
  }

  #exhaustedResetAt(limits) {
    if (!limits) return 0;
    const now = Date.now();
    let maxReset = 0;
    if (limits.retryUntil > now) maxReset = Math.max(maxReset, limits.retryUntil);
    for (const bucket of [limits.rpm, limits.tpm]) {
      if (bucket && bucket.remaining !== undefined && bucket.remaining <= 0 && Number.isFinite(bucket.resetAt) && bucket.resetAt > now) {
        maxReset = Math.max(maxReset, bucket.resetAt);
      }
    }
    return maxReset;
  }

  getAccountLimits(accountId) {
    return this.limitsByAccount.get(accountId) ?? null;
  }

  clearBucketCooldowns(accountId) {
    this.bucketCooldowns.delete(accountId);
    this.transientStreak.delete(accountId);
    this.limitsByAccount.delete(accountId);
    this.#clearModelBlocksForAccount(accountId);
    this.clusterBridge?.onClearBucketCooldowns?.(accountId);
  }

  applyRemoteClearBucketCooldowns(accountId) {
    this.bucketCooldowns.delete(accountId);
    this.transientStreak.delete(accountId);
    this.limitsByAccount.delete(accountId);
    this.#clearModelBlocksForAccount(accountId);
  }

  applyRemoteBucketCooldown(accountId, bucket, until) {
    this.#setBucketCooldown(accountId, bucket, until);
  }

  applyRemoteModelBlock(accountId, modelId, until) {
    this.#setModelBlock(accountId, modelId, until);
  }

  applyRemoteTransientFailure(accountId, { reason = "TRANSPORT", detail = "", at = Date.now(), triggerCooldown = false } = {}) {
    if (!accountId) return 0;
    const now = Number(at) || Date.now();
    const prev = this.transientStreak.get(accountId);
    const withinWindow = prev && now - prev.lastAt <= TRANSIENT_STREAK_WINDOW_MS;
    const count = withinWindow ? prev.count + 1 : 1;
    this.transientStreak.set(accountId, { count, lastAt: now });
    if (triggerCooldown && this.#enabledAccountCount() > 1 && count >= 3) {
      const cooldownUntil = Date.now() + TRANSIENT_COOLDOWN_MS;
      this.transientStreak.delete(accountId);
      this.store.setAccountCooldown(accountId, {
        until: cooldownUntil,
        reason,
        lastError: detail,
      });
      return cooldownUntil;
    }
    return 0;
  }

  applyRemoteClearTransientStreak(accountId) {
    if (accountId) this.transientStreak.delete(accountId);
  }

  recordAccountSuccess(accountId) {
    if (!accountId) return;
    if (this.transientStreak.delete(accountId)) {
      this.clusterBridge?.onClearTransientStreak?.(accountId);
    }
    const limits = this.limitsByAccount.get(accountId);
    if (limits && limits.retryUntil > 0) {
      limits.retryUntil = 0;
    }
    // Only clear stored cooldown/error when the account actually had a stale failure,
    // avoiding an unconditional DB write on every successful 200 response.
    const acc = this.store.getAccount(accountId);
    if (acc && (acc.cooldownUntil > 0 || acc.cooldownReason !== "" || acc.lastError !== "")) {
      this.store.clearAccountCooldown(accountId);
    }
  }

  #setModelBlock(accountId, modelId, until) {
    if (!accountId || !modelId || !Number.isFinite(until) || until <= Date.now()) return;
    const key = `${accountId}:${modelId}`;
    const prev = this.modelBlockUntil.get(key) || 0;
    if (until > prev) this.modelBlockUntil.set(key, until);
  }

  #clearModelBlocksForAccount(accountId) {
    if (!accountId || this.modelBlockUntil.size === 0) return;
    const prefix = `${accountId}:`;
    for (const key of this.modelBlockUntil.keys()) {
      if (key.startsWith(prefix)) this.modelBlockUntil.delete(key);
    }
  }

  #isModelBlocked(accountId, aliases, now) {
    if (!accountId || !Array.isArray(aliases) || aliases.length === 0 || this.modelBlockUntil.size === 0) {
      return false;
    }
    for (const alias of aliases) {
      const key = `${accountId}:${alias}`;
      const until = this.modelBlockUntil.get(key);
      if (until === undefined) continue;
      if (until > now) return true;
      this.modelBlockUntil.delete(key);
    }
    return false;
  }

  #recentTransientPenalty(accountId, now) {
    const entry = this.transientStreak.get(accountId);
    if (!entry) return 0;
    if (now - entry.lastAt > TRANSIENT_STREAK_WINDOW_MS) {
      this.transientStreak.delete(accountId);
      return 0;
    }
    return entry.count;
  }

  #getBucketCooldownUntil(accountId, bucket) {
    const entry = this.bucketCooldowns.get(accountId);
    if (!entry) return 0;
    return bucket === "api" ? entry.apiUntil || 0 : entry.vibeUntil || 0;
  }

  #setBucketCooldown(accountId, bucket, until) {
    const prev = this.bucketCooldowns.get(accountId) ?? { vibeUntil: 0, apiUntil: 0 };
    if (bucket === "api") prev.apiUntil = Math.max(prev.apiUntil || 0, until);
    else prev.vibeUntil = Math.max(prev.vibeUntil || 0, until);
    this.bucketCooldowns.set(accountId, prev);
  }

  #isBucketSnapshotExhausted(acc, bucket) {
    if (bucket === "api") {
      if (acc.apiMeter?.paygEnabled || acc.payg) return false;
      if (!acc.apiMeter) {
        return Boolean(acc.budgetUpdatedAt > 0 && !acc.budgetError && !acc.studioApiKey);
      }
      if (typeof acc.apiMeter.total === "number" && acc.apiMeter.total <= 0) return true;
      const pct = acc.apiMeter.percent;
      if (typeof pct !== "number") return false;
      return pct >= 99.9;
    }
    const pct = acc.vibe?.percent;
    if (typeof pct !== "number") return false;
    if (acc.vibe?.paygEnabled || acc.vibePayg) return false;
    if (typeof acc.vibe?.total === "number" && acc.vibe.total <= 0) return true;
    return pct >= 99.9;
  }

  #isMeterPastReset(meter, now, lastReadAt) {
    if (!meter || typeof meter.resetAt !== "string") return false;
    const resetMs = Date.parse(meter.resetAt);
    return Number.isFinite(resetMs) && resetMs <= now && lastReadAt < resetMs;
  }

  #isAccountSnapshotExhausted(acc) {
    const bucketOrder = this.#bucketOrderFor(this.store.getSettings());
    return bucketOrder.length > 0 && bucketOrder.every((bucket) => this.#isBucketSnapshotExhausted(acc, bucket));
  }

  #isAccountQuotaExhausted(acc, now = Date.now()) {
    const bucketOrder = this.#bucketOrderFor(this.store.getSettings());
    return (
      bucketOrder.length > 0 &&
      bucketOrder.every(
        (bucket) =>
          this.#getBucketCooldownUntil(acc.id, bucket) > now || this.#isBucketSnapshotExhausted(acc, bucket),
      )
    );
  }

  #isExhaustedBudgetProbeDue(acc, now = Date.now()) {
    if (!this.#isAccountSnapshotExhausted(acc)) return false;
    const lastReadAt = Number(acc.budgetUpdatedAt) || 0;
    if (lastReadAt <= 0 || now - lastReadAt >= EXHAUSTED_BUDGET_PROBE_INTERVAL_MS) return true;
    return (
      this.#isMeterPastReset(acc.vibe, now, lastReadAt) ||
      this.#isMeterPastReset(acc.apiMeter, now, lastReadAt)
    );
  }

  #bucketOrderFor(settings) {
    if (settings.budgetFallbackMode === "vibe_only") return ["vibe"];
    if (settings.budgetFallbackMode === "api_only") return ["api"];
    return ["vibe", "api"];
  }

  pinSession(sessionId, accountId) {
    if (!sessionId || !accountId) return;
    const now = Date.now();
    const prev = this.sessionAffinity.get(sessionId);
    const expiresAt = now + SESSION_AFFINITY_TTL_MS;
    this.sessionAffinity.set(sessionId, { accountId, expiresAt }, { ttl: SESSION_AFFINITY_TTL_MS });
    // Only propagate new or changed session bindings (or after 10 min renewal)
    if (
      this.clusterBridge?.onPinSession &&
      (!prev || prev.accountId !== accountId || expiresAt - prev.expiresAt >= 10 * 60_000)
    ) {
      this.clusterBridge.onPinSession(sessionId, accountId, expiresAt);
    }
  }

  applyRemotePinSession(sessionId, accountId, expiresAt) {
    if (!sessionId || !accountId) return;
    const now = Date.now();
    const safeExp = Number(expiresAt) || now + SESSION_AFFINITY_TTL_MS;
    const remainingTtl = safeExp - now;
    if (remainingTtl <= 0) return;
    this.sessionAffinity.set(sessionId, { accountId, expiresAt: safeExp }, { ttl: remainingTtl });
  }

  #getPinnedAccountId(sessionId) {
    if (!sessionId) return undefined;
    const entry = this.sessionAffinity.get(sessionId);
    return entry?.accountId;
  }

  /**
   * Select an ordered list of `{ account, bucket }` candidates for a request.
   * Each account independently chooses its active bucket (`vibe` while available,
   * automatically switching to `api` once its own Vibe budget is exhausted) and
   * participates equally in whole-pool routing.
   */
  selectCandidates({ modelId = "", sessionId = "", excludeIds = new Set() } = {}) {
    const now = Date.now();
    const settings = this.store.getSettings();
    const bucketOrder = this.#bucketOrderFor(settings);
    const allAccounts = this.store.listAccounts({ includeSecrets: true });
    const enabled = allAccounts.filter((acc) => acc.enabled && acc.apiKey && !excludeIds.has(acc.id));

    if (enabled.length === 0) {
      return { candidates: [], soonestRetryAt: 0, totalAccounts: allAccounts.length };
    }

    let soonestRetryAt = 0;
    let blockedReason = "rate_limit";
    const ready = [];
    const hasSiblings = enabled.length > 1;
    for (const acc of enabled) {
      const limits = this.limitsByAccount.get(acc.id);
      const headerReset = hasSiblings
        ? this.#exhaustedResetAt(limits)
        : (limits?.retryUntil > now ? limits.retryUntil : 0);
      const blockedUntil = Math.max(acc.cooldownUntil || 0, headerReset);
      if (blockedUntil > now) {
        if (soonestRetryAt === 0 || blockedUntil < soonestRetryAt) {
          soonestRetryAt = blockedUntil;
          const r = String(acc.cooldownReason || "").toUpperCase();
          if (headerReset > now || r.includes("RATE_LIMIT") || r.includes("429")) blockedReason = "rate_limit";
          else if (r.includes("QUOTA") || r.includes("402")) blockedReason = "quota";
          else if (r.includes("AUTH") || r.includes("401") || r.includes("403")) blockedReason = "auth";
          else blockedReason = "server";
        }
        continue;
      }
      ready.push(acc);
    }

    if (ready.length === 0) {
      return { candidates: [], soonestRetryAt, blockedReason, totalAccounts: allAccounts.length };
    }

    const aliases = modelId ? modelAliases(modelId) : [];
    const servesModel = (acc) => {
      if (this.#isModelBlocked(acc.id, aliases, now)) return false;
      if (aliases.length === 0) return true;
      if (!Array.isArray(acc.servedModels) || acc.servedModels.length === 0) return true;
      const set =
        typeof this.store.getAccountServedModelsSet === "function"
          ? this.store.getAccountServedModelsSet(acc.id)
          : new Set(acc.servedModels);
      if (!set || set.size === 0) return true;
      return aliases.some((id) => set.has(id));
    };

    const usagePctFor = (acc, bucket) => {
      const meter = bucket === "api" ? acc.apiMeter : acc.vibe;
      return typeof meter?.percent === "number" ? meter.percent : 50;
    };

    const softCap = Number.isFinite(settings.maxConcurrentPerAccount) ? settings.maxConcurrentPerAccount : 0;
    const rrOffset = this.rrCursor;
    this.rrCursor = (this.rrCursor + 1) % 1_000_000;

    const inFlightOf = (acc) => this.getAccountInFlight(acc.id);
    const isOverCap = (acc) => softCap > 0 && inFlightOf(acc) >= softCap;
    const usagePctOf = (entry) => usagePctFor(entry.account, entry.primaryBucket);
    const penaltyOf = (acc) => this.#recentTransientPenalty(acc.id, now);

    const buildRotatedRank = (group) => {
      const copy = [...group];
      copy.sort((a, b) => a.account.priority - b.account.priority || a.account.createdAt - b.account.createdAt);
      const offset = rrOffset % copy.length;
      const rotated = [...copy.slice(offset), ...copy.slice(0, offset)];
      const rank = new Map(rotated.map((entry, idx) => [entry.account.id, idx]));
      return { rotated, rank };
    };

    const sortByLeastBusyRr = (group) => {
      if (group.length <= 1) return [...group];
      const { rotated, rank } = buildRotatedRank(group);
      return rotated.sort(
        (a, b) =>
          penaltyOf(a.account) - penaltyOf(b.account) ||
          inFlightOf(a.account) - inFlightOf(b.account) ||
          a.account.priority - b.account.priority ||
          (rank.get(a.account.id) ?? 0) - (rank.get(b.account.id) ?? 0) ||
          usagePctOf(a) - usagePctOf(b),
      );
    };

    const sortWithinTier = (group) => {
      if (group.length <= 1) return [...group];
      if (settings.routingStrategy === "least_busy") {
        return sortByLeastBusyRr(group);
      }
      const { rotated, rank } = buildRotatedRank(group);
      if (settings.routingStrategy === "round_robin") {
        return rotated.sort((a, b) => penaltyOf(a.account) - penaltyOf(b.account));
      }
      if (settings.routingStrategy === "lowest_usage") {
        return rotated.sort(
          (a, b) =>
            penaltyOf(a.account) - penaltyOf(b.account) ||
            usagePctOf(a) - usagePctOf(b) ||
            a.account.priority - b.account.priority ||
            inFlightOf(a.account) - inFlightOf(b.account) ||
            (rank.get(a.account.id) ?? 0) - (rank.get(b.account.id) ?? 0),
        );
      }
      // smart: demote recently-failing poison-pill accounts, respect priority, spread across
      // idle accounts via inFlight, then prefer lower usage and break ties with per-worker rr rank.
      return rotated.sort(
        (a, b) =>
          penaltyOf(a.account) - penaltyOf(b.account) ||
          a.account.priority - b.account.priority ||
          inFlightOf(a.account) - inFlightOf(b.account) ||
          usagePctOf(a) - usagePctOf(b) ||
          (rank.get(a.account.id) ?? 0) - (rank.get(b.account.id) ?? 0),
      );
    };

    const sortGroup = (group) => {
      if (group.length <= 1) return [...group];
      if (softCap <= 0) return sortWithinTier(group);
      const underCap = group.filter((entry) => !isOverCap(entry.account));
      const overCap = sortByLeastBusyRr(group.filter((entry) => isOverCap(entry.account)));
      return [...sortWithinTier(underCap), ...overCap];
    };

    const pinnedId = settings.stickySession && sessionId ? this.#getPinnedAccountId(sessionId) : undefined;
    const candidates = [];
    const addedKeys = new Set();
    const pushCandidate = (account, bucket) => {
      const key = `${account.id}:${bucket}`;
      if (addedKeys.has(key)) return;
      addedKeys.add(key);
      candidates.push({ account, bucket });
    };

    // Pass 1: Determine each account's active bucket independently (vibe -> api),
    // then schedule all accounts with available budget together across the whole pool.
    const activeEntries = [];
    for (const acc of ready) {
      const availBuckets = [];
      for (const bucket of bucketOrder) {
        const bCooldown = this.#getBucketCooldownUntil(acc.id, bucket);
        if (bCooldown > now) {
          soonestRetryAt = soonestRetryAt === 0 ? bCooldown : Math.min(soonestRetryAt, bCooldown);
          continue;
        }
        if (this.#isBucketSnapshotExhausted(acc, bucket)) continue;
        availBuckets.push(bucket);
      }
      if (availBuckets.length > 0) {
        activeEntries.push({
          account: acc,
          primaryBucket: availBuckets[0],
          fallbackBuckets: availBuckets.slice(1),
        });
      }
    }

    const preferred = sortGroup(activeEntries.filter((entry) => servesModel(entry.account)));
    const tierFallback = sortGroup(
      activeEntries.filter((entry) => !servesModel(entry.account) && !this.#isModelBlocked(entry.account.id, aliases, now)),
    );
    const blockedFallback =
      preferred.length === 0 && tierFallback.length === 0
        ? sortGroup(activeEntries.filter((entry) => this.#isModelBlocked(entry.account.id, aliases, now)))
        : [];

    if (pinnedId) {
      const idx = preferred.findIndex((entry) => entry.account.id === pinnedId);
      if (idx > 0) {
        const pinnedEntry = preferred[idx];
        const pinnedInFlight = inFlightOf(pinnedEntry.account);
        const pinnedHasPenalty = penaltyOf(pinnedEntry.account) > 0;
        const hasCleanAlternative = preferred.some(
          (entry) => entry.account.id !== pinnedId && penaltyOf(entry.account) === 0,
        );
        const hasLessBusyAlternative = preferred.some(
          (entry) => entry.account.id !== pinnedId && inFlightOf(entry.account) < pinnedInFlight,
        );
        // Keep sticky session pinned for cache hits unless the pinned account recently failed
        // or hit its soft concurrency cap while a healthier / less-busy alternative exists.
        if (!(pinnedHasPenalty && hasCleanAlternative) && (!isOverCap(pinnedEntry.account) || !hasLessBusyAlternative)) {
          preferred.splice(idx, 1);
          preferred.unshift(pinnedEntry);
        }
      }
    }

    for (const entry of [...preferred, ...tierFallback, ...blockedFallback]) {
      pushCandidate(entry.account, entry.primaryBucket);
      for (const fallbackBucket of entry.fallbackBuckets) {
        pushCandidate(entry.account, fallbackBucket);
      }
    }

    const maxAttempts = Math.max(bucketOrder.length, settings.maxFailoverAttempts || 3);
    const maxCandidates = Math.min(candidates.length, maxAttempts * Math.max(1, bucketOrder.length));
    return {
      candidates: candidates.slice(0, maxCandidates),
      maxAttempts,
      soonestRetryAt,
      blockedReason: candidates.length === 0 ? "quota" : "",
      totalAccounts: allAccounts.length,
    };
  }

  /**
   * Classify an upstream failure, apply appropriate cooldown, and decide whether to failover.
   */
  recordAccountFailure(
    accountId,
    { status = 0, headers = null, bodyText = "", transportError = "", bucket = "vibe", modelId = "" } = {},
  ) {
    const now = Date.now();
    const detail = (transportError || bodyText || `HTTP ${status}`).slice(0, 300);

    // Detect upstream model-cluster capacity congestion BEFORE captureLimits so a
    // Retry-After header on a healthy-quota account does not trigger a 30-60s ban avalanche.
    let isClusterCapacityWithoutQuotaExhaustion = false;
    if (status === 429 && this.#enabledAccountCount() > 1) {
      const isClusterCapacity = /not enough capacity|capacity exceeded|overloaded|try again shortly/i.test(bodyText);
      if (isClusterCapacity) {
        const hdrRpm = headers
          ? readLimitPair(
              headers,
              ["x-ratelimit-limit-req-minute", "ratelimit-limit", "x-ratelimit-limit-requests"],
              ["x-ratelimit-remaining-req-minute", "ratelimit-remaining", "x-ratelimit-remaining-requests"],
              ["x-ratelimit-reset-req-minute", "ratelimit-reset", "x-ratelimit-reset-requests"],
            )
          : null;
        const hdrTpm = headers
          ? readLimitPair(
              headers,
              ["x-ratelimit-limit-tokens-minute", "x-ratelimit-limit-tokens", "ratelimit-limit-tokens"],
              ["x-ratelimit-remaining-tokens-minute", "x-ratelimit-remaining-tokens", "ratelimit-remaining-tokens"],
              ["x-ratelimit-reset-tokens-minute", "x-ratelimit-reset-tokens", "ratelimit-reset-tokens"],
            )
          : null;
        const cachedLimits = this.limitsByAccount.get(accountId);
        const rpmRem = hdrRpm?.remaining ?? cachedLimits?.rpm?.remaining;
        const tpmRem = hdrTpm?.remaining ?? cachedLimits?.tpm?.remaining;
        const hasHealthyAccountQuota =
          (typeof rpmRem === "number" && rpmRem > 0) || (typeof tpmRem === "number" && tpmRem > 0);
        isClusterCapacityWithoutQuotaExhaustion = hasHealthyAccountQuota;
      }
    }

    if (headers) {
      this.captureLimits(accountId, headers, status, {
        ignoreRetryAfter: isClusterCapacityWithoutQuotaExhaustion,
      });
    }
    const retryAfterMs = resetInstant(headerValue(headers, "retry-after"));
    const limits = this.limitsByAccount.get(accountId);
    const headerReset = this.#exhaustedResetAt(limits);

    // 403 tier_not_allowed: model-specific, block only (account, model) for 10 min without global lockout
    if (status === 403 && /tier_not_allowed|"code"\s*:\s*"?1910"?/i.test(bodyText)) {
      if (modelId) {
        const blockUntil = now + MODEL_TIER_BLOCK_MS;
        this.#setModelBlock(accountId, modelId, blockUntil);
        this.clusterBridge?.onModelBlock?.(accountId, modelId, blockUntil);
      }
      return { failover: true, sameAccountBucketFailover: false, reason: "403 TIER_NOT_ALLOWED", cooldownUntil: 0 };
    }

    if (status === 429) {
      if (isClusterCapacityWithoutQuotaExhaustion) {
        return {
          failover: true,
          sameAccountBucketFailover: false,
          reason: "429 CAPACITY_CONGESTION",
          cooldownUntil: 0,
        };
      }
      const explicitUntil = Math.max(retryAfterMs || 0, headerReset || 0);
      const enabledCount = this.#enabledAccountCount();
      const fallbackMs = enabledCount > 1 ? 30_000 : 10_000;
      const until = explicitUntil > now ? explicitUntil : now + fallbackMs;
      this.store.setAccountCooldown(accountId, { until, reason: "429 RATE_LIMIT", lastError: detail });
      return { failover: true, sameAccountBucketFailover: false, reason: "429 RATE_LIMIT", cooldownUntil: until };
    }

    if (status === 402) {
      const until = now + BUCKET_402_COOLDOWN_MS;
      const settings = this.store.getSettings();
      const bucketOrder = this.#bucketOrderFor(settings);
      const account = this.store.getAccount(accountId);
      this.#setBucketCooldown(accountId, bucket, until);
      this.clusterBridge?.onBucketCooldown?.(accountId, bucket, until);
      // Force-refresh live budget immediately after 402 so snapshots catch up to 100%
      // instead of being skipped due to the newly set bucket cooldown.
      if (this.clusterBridge?.onRefreshBudget) {
        this.clusterBridge.onRefreshBudget(accountId);
      } else {
        this.refreshAccountBudget(accountId, { force: true }).catch(() => {});
      }

      const otherBucket = bucketOrder.find((b) => b !== bucket);
      const canFallbackSameAccount =
        otherBucket !== undefined &&
        this.#getBucketCooldownUntil(accountId, otherBucket) <= now &&
        !(account && this.#isBucketSnapshotExhausted(account, otherBucket));

      if (!canFallbackSameAccount) {
        this.store.setAccountCooldown(accountId, { until, reason: "402 QUOTA_EXCEEDED", lastError: detail });
      }

      return {
        failover: true,
        sameAccountBucketFailover: canFallbackSameAccount,
        reason: bucket === "vibe" ? "402 VIBE_BUDGET_EXHAUSTED" : "402 API_BUDGET_EXHAUSTED",
        cooldownUntil: until,
      };
    }

    if (status === 401 || status === 403) {
      const until = now + 10 * 60_000;
      this.store.setAccountCooldown(accountId, { until, reason: `${status} AUTH`, lastError: detail });
      return { failover: true, sameAccountBucketFailover: false, reason: `${status} AUTH`, cooldownUntil: until };
    }

    if (status === 0 || status === 408 || status >= 500) {
      const reason = status === 0 ? "TRANSPORT" : `${status} SERVER`;
      const prev = this.transientStreak.get(accountId);
      const withinWindow = prev && now - prev.lastAt <= TRANSIENT_STREAK_WINDOW_MS;
      const count = withinWindow ? prev.count + 1 : 1;
      this.transientStreak.set(accountId, { count, lastAt: now });
      this.clusterBridge?.onTransientFailure?.(accountId, { reason, detail, at: now });

      // Never lock out the sole enabled account on transient network/5xx blips:
      // one slow/dropped connection must not block healthy concurrent traffic.
      // With multiple enabled accounts, apply a 30s cooldown after >= 3 consecutive
      // transient failures (synchronized across cluster workers via Primary).
      const enabledCount = this.#enabledAccountCount();
      let cooldownUntil = 0;
      if (enabledCount > 1 && count >= 3) {
        cooldownUntil = now + TRANSIENT_COOLDOWN_MS;
        this.transientStreak.delete(accountId);
        this.store.setAccountCooldown(accountId, {
          until: cooldownUntil,
          reason,
          lastError: detail,
        });
      }
      return {
        failover: true,
        sameAccountBucketFailover: false,
        reason,
        cooldownUntil,
      };
    }

    // 400 / 422 / other 4xx are client request errors — do not failover or penalize the account
    return { failover: false, sameAccountBucketFailover: false, reason: `${status} INVALID_REQUEST`, cooldownUntil: 0 };
  }

  /**
   * Read subscription & budget meters from Mistral for one account.
   */
  refreshAccountBudget(accountId, options = {}) {
    const key = String(accountId ?? "");
    if (!key) return Promise.reject(new Error("Account not found."));
    const existing = this.accountBudgetRefreshesInFlight.get(key);
    if (existing) return existing;

    let operation;
    operation = this.#refreshAccountBudget(key, options).finally(() => {
      if (this.accountBudgetRefreshesInFlight.get(key) === operation) {
        this.accountBudgetRefreshesInFlight.delete(key);
      }
    });
    this.accountBudgetRefreshesInFlight.set(key, operation);
    return operation;
  }

  async #refreshAccountBudget(accountId, { force = false } = {}) {
    const account = this.store.getAccount(accountId, { includeSecrets: true });
    if (!account) throw new Error("Account not found.");
    if (!force && this.#isAccountSnapshotExhausted(account) && !this.#isExhaustedBudgetProbeDue(account)) {
      return account;
    }
    const key = account.studioApiKey || account.apiKey;
    if (!key) throw new Error("Account has no API key.");
    const base = (account.baseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");

    const localAddress = resolveAccountOutboundIp(account, this.config);
    const readEndpoint = async (subpath) => {
      try {
        // Do NOT feed /billing/* management endpoint headers into chat captureLimits()
        // because management rate limits are much stricter and can falsely cool down chat accounts.
        const res = await fetchJson(`${base}/${subpath}`, { authorization: `Bearer ${key}` }, 15000, localAddress);
        if (res.ok) return res.payload;
        return { error: `HTTP ${res.status}` };
      } catch (err) {
        return { error: describeFetchError(err) };
      }
    };

    const [subscription, budget] = await Promise.all([
      readEndpoint(BILLING_SUBSCRIPTION_PATH),
      readEndpoint(BILLING_BUDGET_PATH),
    ]);

    const subscriptionSucceeded = Boolean(subscription) && !subscription.error;
    const budgetSucceeded = Boolean(budget) && !budget.error;
    const readMeter = (field) => {
      if (!budgetSucceeded || !Object.prototype.hasOwnProperty.call(budget, field)) return undefined;
      return meterOf(budget[field]);
    };

    // A failed quota read must not erase the last known exhausted snapshot. Undefined
    // fields are preserved by updateAccountBudget; only an explicit null clears them.
    const updated = this.store.updateAccountBudget(account.id, {
      at: Date.now(),
      plan: typeof subscription?.plan_name === "string" ? subscription.plan_name : undefined,
      payg:
        subscriptionSucceeded && Object.prototype.hasOwnProperty.call(subscription, "payg_enabled")
          ? subscription.payg_enabled === true
          : undefined,
      vibePayg:
        subscriptionSucceeded && Object.prototype.hasOwnProperty.call(subscription, "vibe_payg_enabled")
          ? subscription.vibe_payg_enabled === true
          : undefined,
      vibe: readMeter("vibe_budget"),
      apiMeter: readMeter("api_budget"),
      subscriptionError: subscription?.error,
      budgetError: budget?.error,
    });

    // Clear stale bucket cooldowns if a live read shows remaining budget (e.g. after monthly reset).
    // Conversely, once snapshots confirm full exhaustion across all configured buckets, clear any
    // temporary 402 QUOTA_EXCEEDED cooldown so the account transitions cleanly to "quotaExhausted".
    const entry = this.bucketCooldowns.get(account.id);
    if (entry) {
      if (updated.vibe && !this.#isBucketSnapshotExhausted(updated, "vibe")) entry.vibeUntil = 0;
      if (updated.apiMeter && !this.#isBucketSnapshotExhausted(updated, "api")) entry.apiUntil = 0;
    }
    if (
      this.#isAccountSnapshotExhausted(updated) &&
      (updated.cooldownUntil > 0 || updated.cooldownReason || updated.lastError) &&
      /402|QUOTA/i.test(String(updated.cooldownReason || ""))
    ) {
      return this.store.clearAccountCooldown(updated.id) ?? updated;
    }
    return updated;
  }

  refreshAllBudgets(options = {}) {
    const includeRegular = options.includeRegular !== false;
    const existing = this.budgetRefreshAllInFlight;
    if (existing) {
      if (!includeRegular || existing.includeRegular) return existing.promise;
      // An exhausted-only probe must not swallow a simultaneous regular refresh.
      // Queue one full refresh after it; additional callers reuse that queued refresh.
      return existing.promise.catch(() => {}).then(() => this.refreshAllBudgets(options));
    }

    let operation;
    operation = this.#refreshAllBudgets(options).finally(() => {
      if (this.budgetRefreshAllInFlight?.promise === operation) this.budgetRefreshAllInFlight = null;
    });
    this.budgetRefreshAllInFlight = { includeRegular, promise: operation };
    return operation;
  }

  async #refreshAllBudgets({
    includeRegular = true,
    includeExhausted = false,
    exhaustedProbeStaggerMs = EXHAUSTED_BUDGET_PROBE_STAGGER_MS,
    regularConcurrency = REGULAR_BUDGET_REFRESH_CONCURRENCY,
  } = {}) {
    const now = Date.now();
    const accounts = this.store.listAccounts().filter((a) => a.enabled);
    const skippedIds = new Set();
    const regularAccounts = [];
    const exhaustedProbes = [];

    for (const account of accounts) {
      if (this.#isAccountSnapshotExhausted(account)) {
        if (includeExhausted || this.#isExhaustedBudgetProbeDue(account, now)) exhaustedProbes.push(account);
        else skippedIds.add(account.id);
      } else if (includeRegular) {
        regularAccounts.push(account);
      } else {
        skippedIds.add(account.id);
      }
    }

    // Probe exhausted accounts from oldest to newest, one at a time, so a large pool
    // never bursts the quota API all at once. Each account's next 6-hour window starts
    // from its most recent quota read in updateAccountBudget().
    exhaustedProbes.sort(
      (a, b) => (a.budgetUpdatedAt || 0) - (b.budgetUpdatedAt || 0) || a.createdAt - b.createdAt,
    );

    const resultsById = new Map();
    const workerCount = Math.max(1, Math.min(regularAccounts.length, Math.floor(Number(regularConcurrency) || REGULAR_BUDGET_REFRESH_CONCURRENCY)));
    let nextRegularIdx = 0;
    const runRegularWorker = async () => {
      while (nextRegularIdx < regularAccounts.length) {
        const account = regularAccounts[nextRegularIdx];
        nextRegularIdx += 1;
        try {
          const updated = await this.refreshAccountBudget(account.id);
          resultsById.set(account.id, {
            accountId: account.id,
            ok: true,
            skipped: false,
            account: updated,
          });
        } catch (err) {
          resultsById.set(account.id, {
            accountId: account.id,
            ok: false,
            skipped: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };
    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => runRegularWorker()));
    }

    for (let i = 0; i < exhaustedProbes.length; i += 1) {
      const account = exhaustedProbes[i];
      try {
        const updated = await this.refreshAccountBudget(
          account.id,
          includeExhausted ? { force: true } : undefined,
        );
        resultsById.set(account.id, { accountId: account.id, ok: true, skipped: false, account: updated });
      } catch (err) {
        resultsById.set(account.id, {
          accountId: account.id,
          ok: false,
          skipped: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (i < exhaustedProbes.length - 1 && exhaustedProbeStaggerMs > 0) {
        await delay(exhaustedProbeStaggerMs);
      }
    }

    return accounts.map((account) => {
      if (skippedIds.has(account.id)) {
        return { accountId: account.id, ok: true, skipped: true, reason: "both_budgets_exhausted", account };
      }
      return resultsById.get(account.id);
    });
  }

  /**
   * Discover live models from one account and persist served surface + discovered rows.
   */
  async discoverAccountModels(accountId) {
    const account = this.store.getAccount(accountId, { includeSecrets: true });
    if (!account) throw new Error("Account not found.");
    const settings = this.store.getSettings();
    const { discovered, servedModels } = await discoverModelsFromAccount(
      { ...account, outboundIp: resolveAccountOutboundIp(account, this.config) },
      {
        bypassRewrite: settings.bypassRewrite,
        modelsDevUrl: this.config.modelsDevUrl,
      },
    );
    if (discovered.length > 0) this.store.upsertModels(discovered);
    const updatedAccount = this.store.updateAccountServedModels(account.id, servedModels);
    return {
      account: updatedAccount,
      discoveredCount: discovered.length,
      servedCount: servedModels.length,
    };
  }

  async discoverAllModels() {
    const accounts = this.store.listAccounts().filter((a) => a.enabled);
    const results = [];
    for (const acc of accounts) {
      try {
        const res = await this.discoverAccountModels(acc.id);
        results.push({ accountId: acc.id, accountName: acc.name, ok: true, ...res });
      } catch (err) {
        results.push({
          accountId: acc.id,
          accountName: acc.name,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }

  /**
   * Aggregate pool status and combined Vibe/Studio budgets for the dashboard overview.
   */
  getPoolSummary() {
    const now = Date.now();
    const accounts = this.store.listAccounts();
    let enabled = 0;
    let healthy = 0;
    let coolingDown = 0;
    let quotaExhausted = 0;
    let vibeUsed = 0;
    let vibeTotal = 0;
    let apiUsed = 0;
    let apiTotal = 0;
    let currency = "USD";

    const settings = this.store.getSettings();
    const bucketOrder = this.#bucketOrderFor(settings);
    for (const acc of accounts) {
      const limits = this.limitsByAccount.get(acc.id);
      const blockedUntil = Math.max(acc.cooldownUntil || 0, this.#exhaustedResetAt(limits));
      const vibeCooldownUntil = this.#getBucketCooldownUntil(acc.id, "vibe");
      const apiCooldownUntil = this.#getBucketCooldownUntil(acc.id, "api");
      acc.effectiveCooldownUntil = blockedUntil > now ? blockedUntil : 0;
      acc.vibeCooldownUntil = vibeCooldownUntil > now ? vibeCooldownUntil : 0;
      acc.apiCooldownUntil = apiCooldownUntil > now ? apiCooldownUntil : 0;
      acc.rateLimits = limits ?? null;
      acc.inFlight = this.getAccountInFlight(acc.id);

      const vibeSnapshotExhausted = this.#isBucketSnapshotExhausted(acc, "vibe");
      const apiSnapshotExhausted = this.#isBucketSnapshotExhausted(acc, "api");
      const snapshotExhausted =
        bucketOrder.length > 0 &&
        bucketOrder.every((b) => (b === "vibe" ? vibeSnapshotExhausted : apiSnapshotExhausted));
      const vibeAvailable = acc.vibeCooldownUntil === 0 && !vibeSnapshotExhausted;
      const apiAvailable = acc.apiCooldownUntil === 0 && !apiSnapshotExhausted;
      acc.activeBucket =
        bucketOrder.find((b) => (b === "vibe" ? vibeAvailable : apiAvailable)) ?? "exhausted";
      acc.snapshotExhausted = snapshotExhausted;

      if (!acc.enabled) continue;
      enabled += 1;
      if (snapshotExhausted) quotaExhausted += 1;
      else if (blockedUntil > now) coolingDown += 1;
      else if (acc.activeBucket === "exhausted") quotaExhausted += 1;
      else healthy += 1;

      if (acc.vibe && typeof acc.vibe.used === "number" && typeof acc.vibe.total === "number") {
        vibeUsed += acc.vibe.used;
        vibeTotal += acc.vibe.total;
        if (acc.vibe.currency) currency = acc.vibe.currency;
      }
      if (acc.apiMeter && typeof acc.apiMeter.used === "number" && typeof acc.apiMeter.total === "number") {
        apiUsed += acc.apiMeter.used;
        apiTotal += acc.apiMeter.total;
      }
    }

    const combinedUsed = vibeUsed + apiUsed;
    const combinedTotal = vibeTotal + apiTotal;

    return {
      accounts,
      counts: {
        total: accounts.length,
        enabled,
        healthy,
        coolingDown,
        quotaExhausted,
        inFlight: this.getTotalInFlight(),
      },
      aggregatedBudget: {
        currency,
        vibe: vibeTotal > 0 ? { used: vibeUsed, total: vibeTotal, percent: (vibeUsed / vibeTotal) * 100 } : null,
        apiMeter: apiTotal > 0 ? { used: apiUsed, total: apiTotal, percent: (apiUsed / apiTotal) * 100 } : null,
        combined:
          combinedTotal > 0
            ? { used: combinedUsed, total: combinedTotal, percent: (combinedUsed / combinedTotal) * 100 }
            : null,
      },
    };
  }
}
