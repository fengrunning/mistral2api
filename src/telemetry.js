import { upstreamFetch } from "./http-client.js";
import { ATTRIBUTION_UA, DEFAULT_BASE_URL } from "./config.js";

const DEFAULT_MAX_SAMPLES = 30_000;
const MAX_WINDOW_MS = 60 * 60 * 1000; // 1 hour retention
const PROBE_COOLDOWN_MS = 10_000;

export const MONITOR_WINDOWS = Object.freeze({
  "5m": 5 * 60 * 1000,
  "15m": 15 * 60 * 1000,
  "1h": 60 * 60 * 1000,
});

function parseNonNegNumber(raw) {
  if (raw === undefined || raw === null || raw === "") return -1;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : -1;
}

export function extractUpstreamLatencyHeaders(headers) {
  if (!headers) return { upstreamKongMs: -1, upstreamEnvoyMs: -1 };
  const read = (name) => {
    if (typeof headers.get === "function") return headers.get(name);
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
    }
    return undefined;
  };
  const kongUpstream = parseNonNegNumber(read("x-kong-upstream-latency"));
  const kongProxy = parseNonNegNumber(read("x-kong-proxy-latency"));
  const envoyService = parseNonNegNumber(read("x-envoy-upstream-service-time"));
  let upstreamKongMs = -1;
  if (kongUpstream >= 0) {
    upstreamKongMs = kongUpstream + (kongProxy >= 0 ? kongProxy : 0);
  } else if (envoyService >= 0) {
    upstreamKongMs = envoyService;
  }
  return {
    upstreamKongMs,
    upstreamEnvoyMs: envoyService,
  };
}

function quantile(sorted, q) {
  if (!sorted || sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return sorted[idx];
}

function summarizeSeries(values) {
  if (!values || values.length === 0) {
    return { count: 0, min: 0, avg: 0, p50: 0, p75: 0, p90: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i += 1) sum += sorted[i];
  return {
    count: sorted.length,
    min: sorted[0],
    avg: Math.round(sum / sorted.length),
    p50: quantile(sorted, 0.5),
    p75: quantile(sorted, 0.75),
    p90: quantile(sorted, 0.9),
    p95: quantile(sorted, 0.95),
    p99: quantile(sorted, 0.99),
    max: sorted[sorted.length - 1],
  };
}

export function normalizePerfSample(raw = {}) {
  const ttftMs = Math.max(0, Math.round(Number(raw.ttftMs) || 0));
  const winnerTtftMs = Math.max(0, Math.round(Number(raw.winnerTtftMs) || 0));
  const headersMs = Math.max(0, Math.round(Number(raw.headersMs) || 0));
  const upstreamKongMs = parseNonNegNumber(raw.upstreamKongMs);
  const upstreamEnvoyMs = parseNonNegNumber(raw.upstreamEnvoyMs);
  const gatewayPrepMs = parseNonNegNumber(raw.gatewayPrepMs);
  return {
    at: Number(raw.at) || Date.now(),
    status: Number(raw.status) || 0,
    stream: Boolean(raw.stream),
    model: String(raw.model ?? ""),
    accountId: String(raw.accountId ?? ""),
    accountName: String(raw.accountName ?? ""),
    outboundIp: String(raw.outboundIp ?? ""),
    ttftMs,
    winnerTtftMs,
    headersMs,
    gatewayPrepMs,
    upstreamKongMs,
    upstreamEnvoyMs,
    failovers: Math.max(0, Math.round(Number(raw.failovers) || 0)),
    hedged: Boolean(raw.hedged),
    hedgeBlockedByPool: Boolean(raw.hedgeBlockedByPool),
    attempts: Math.max(1, Math.round(Number(raw.attempts) || 1)),
    latencyMs: Math.max(0, Math.round(Number(raw.latencyMs) || 0)),
    inputTokens: Math.max(0, Math.round(Number(raw.inputTokens) || 0)),
    cacheReadTokens: Math.max(0, Math.round(Number(raw.cacheReadTokens) || 0)),
    outputTokens: Math.max(0, Math.round(Number(raw.outputTokens) || 0)),
    failureKind: String(raw.failureKind ?? ""),
    error: String(raw.error ?? "").slice(0, 180),
  };
}

function inferFailureKindFromLog(status, error = "") {
  if (status === 200) return "";
  if (status === 499) return "client_abort";
  if (status === 429) return /capacity|overloaded/i.test(error) ? "capacity_429" : "rate_limit";
  if (status === 402) return "quota_402";
  if (status >= 400 && status < 500) return "client_4xx";
  if (/timeout/i.test(error)) return "timeout";
  if (status >= 500) return "upstream_5xx";
  return "transport";
}

/**
 * In-memory real-time performance monitor with stage-level TTFT breakdown
 * (gateway/failover vs network RTT vs Mistral Kong/Envoy upstream latency) and
 * deterministic root-cause diagnosis ("pool bottleneck" vs "Mistral upstream slow").
 */
export class PerformanceMonitor {
  constructor({ maxSamples = DEFAULT_MAX_SAMPLES } = {}) {
    this.maxSamples = Math.max(200, Number(maxSamples) || DEFAULT_MAX_SAMPLES);
    // Fixed-capacity O(1) circular ring buffer (zero array shifting / splice GC churn)
    this.ring = new Array(this.maxSamples);
    this.ringWriteIdx = 0;
    this.ringCount = 0;
    this.workerHealthMap = new Map();
    this.lastProbe = null;
    this.probeInFlight = null;
  }

  recordWorkerHealth(workerId, health = {}) {
    if (workerId === undefined || workerId === null || !health || typeof health !== "object") return;
    const key = String(workerId);
    const p99Ms = Math.max(0, Math.round(Number(health.p99Ms) || 0));
    const maxMs = Math.max(p99Ms, Math.round(Number(health.maxMs) || 0));
    const at = Number(health.at) || Date.now();
    this.workerHealthMap.set(key, { p99Ms, maxMs, at });
  }

  removeWorkerHealth(workerId) {
    if (workerId === undefined || workerId === null) return;
    this.workerHealthMap.delete(String(workerId));
  }

  getWorkerHealth(now = Date.now()) {
    let workersReporting = 0;
    let sumP99 = 0;
    let maxP99Ms = 0;
    let peakMaxMs = 0;
    for (const [key, item] of this.workerHealthMap) {
      if (now - item.at > 15_000) {
        this.workerHealthMap.delete(key);
        continue;
      }
      workersReporting += 1;
      sumP99 += item.p99Ms;
      if (item.p99Ms > maxP99Ms) maxP99Ms = item.p99Ms;
      if (item.maxMs > peakMaxMs) peakMaxMs = item.maxMs;
    }
    return {
      workersReporting,
      avgP99Ms: workersReporting > 0 ? Math.round(sumP99 / workersReporting) : 0,
      maxP99Ms,
      peakMaxMs,
    };
  }

  record(rawSample) {
    if (!rawSample || typeof rawSample !== "object") return;
    this.ring[this.ringWriteIdx] = normalizePerfSample(rawSample);
    this.ringWriteIdx = (this.ringWriteIdx + 1) % this.maxSamples;
    if (this.ringCount < this.maxSamples) this.ringCount += 1;
  }

  recordBatch(list) {
    if (!Array.isArray(list) || list.length === 0) return;
    for (let i = 0; i < list.length; i += 1) {
      this.record(list[i]);
    }
  }

  /**
   * Warm up the ring buffer from SQLite request_logs on startup so the monitor
   * page immediately reflects the last hour even right after a blue/green cutover.
   */
  seedFromStore(store, { maxRows = 4_000 } = {}) {
    if (!store?.db) return 0;
    const sinceMs = Date.now() - MAX_WINDOW_MS;
    const accIpById = new Map(
      (store.listAccounts?.() ?? []).map((acc) => [acc.id, acc.outboundIp || ""]),
    );
    let rows = [];
    try {
      rows = store.db
        .prepare(
          `SELECT created_at, status, stream, model, account_id, account_name,
                  first_token_ms, latency_ms, input_tokens, cache_read_tokens, output_tokens, error
           FROM request_logs
           WHERE created_at >= ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(sinceMs, maxRows);
    } catch {
      return 0;
    }
    if (rows.length === 0) return 0;
    rows.reverse();
    for (const r of rows) {
      const status = Number(r.status) || 0;
      const ft = Math.max(0, Number(r.first_token_ms) || 0);
      this.record({
        at: Number(r.created_at) || Date.now(),
        status,
        stream: r.stream === 1,
        model: r.model || "",
        accountId: r.account_id || "",
        accountName: r.account_name || "",
        outboundIp: accIpById.get(r.account_id) || "",
        ttftMs: ft,
        winnerTtftMs: ft,
        headersMs: 0,
        upstreamKongMs: -1,
        upstreamEnvoyMs: -1,
        failovers: 0,
        hedged: false,
        attempts: 1,
        latencyMs: Number(r.latency_ms) || 0,
        inputTokens: Number(r.input_tokens) || 0,
        cacheReadTokens: Number(r.cache_read_tokens) || 0,
        outputTokens: Number(r.output_tokens) || 0,
        failureKind: inferFailureKindFromLog(status, r.error || ""),
        error: r.error || "",
      });
    }
    return rows.length;
  }

  #collectWindow(sinceMs) {
    const out = [];
    if (this.ringCount === 0) return out;
    // Walk newest -> oldest from ringWriteIdx - 1; stop early once older than sinceMs
    for (let step = 1; step <= this.ringCount; step += 1) {
      const idx = (this.ringWriteIdx - step + this.maxSamples) % this.maxSamples;
      const sample = this.ring[idx];
      if (!sample) continue;
      if (sample.at < sinceMs) break;
      out.push(sample);
    }
    out.reverse();
    return out;
  }

  /**
   * Build the full monitor report for the requested window ("5m" | "15m" | "1h").
   */
  getSnapshot({ window = "5m", pool, store, config } = {}) {
    const now = Date.now();
    const windowKey = Object.hasOwn(MONITOR_WINDOWS, window) ? window : "5m";
    const windowMs = MONITOR_WINDOWS[windowKey];
    const sinceMs = now - windowMs;
    const inWindow = this.#collectWindow(sinceMs);

    const poolSummary = pool ? pool.getPoolSummary() : { accounts: [], counts: {} };
    const settings = store ? store.getSettings() : {};
    const softCap = Number.isFinite(Number(settings.maxConcurrentPerAccount))
      ? Math.max(0, Number(settings.maxConcurrentPerAccount))
      : 8;

    const activeAccounts = (poolSummary.accounts || []).filter((a) => a.enabled && !a.snapshotExhausted);
    const healthyCount = Number(poolSummary.counts?.healthy) || 0;
    const coolingCount = Number(poolSummary.counts?.coolingDown) || 0;
    const exhaustedCount = Number(poolSummary.counts?.quotaExhausted) || 0;
    const totalInFlight = Number(poolSummary.counts?.inFlight) || 0;
    const softCapacity = softCap > 0 ? healthyCount * softCap : 0;
    const poolUtilization = softCapacity > 0 ? totalInFlight / softCapacity : 0;
    const activeInFlights = activeAccounts.map((a) => Number(a.inFlight) || 0);
    const maxAccountInFlight = activeInFlights.length > 0 ? Math.max(...activeInFlights) : 0;
    const minAccountInFlight = activeInFlights.length > 0 ? Math.min(...activeInFlights) : 0;
    const overCapAccounts = softCap > 0 ? activeAccounts.filter((a) => (Number(a.inFlight) || 0) >= softCap).length : 0;
    const activePoolBase = healthyCount + coolingCount;
    const coolingRatio = activePoolBase > 0 ? coolingCount / activePoolBase : 0;

    // Filter out client-aborted 499s from error rate while still reporting them transparently
    const totalRequests = inWindow.length;
    const ok200 = inWindow.filter((s) => s.status === 200);
    const realErrors = inWindow.filter((s) => s.status >= 400 && s.status !== 499);
    const clientAborts = inWindow.filter((s) => s.status === 499);
    const okStreams = ok200.filter((s) => s.stream && s.ttftMs > 0);

    const ttftStats = summarizeSeries(okStreams.map((s) => s.ttftMs));
    const winnerTtftStats = summarizeSeries(okStreams.filter((s) => s.winnerTtftMs > 0).map((s) => s.winnerTtftMs));
    const headersStats = summarizeSeries(ok200.filter((s) => s.headersMs > 0).map((s) => s.headersMs));

    const kongValues = [];
    const envoyValues = [];
    const netRttValues = [];
    const prepValues = [];
    const postHeadersStreamWaitValues = [];
    const failoverOverheadValues = [];

    for (const s of inWindow) {
      if (s.gatewayPrepMs >= 0) {
        prepValues.push(s.gatewayPrepMs);
      }
    }

    for (const s of ok200) {
      if (s.upstreamKongMs >= 0) {
        kongValues.push(s.upstreamKongMs);
        if (s.headersMs > 0) {
          netRttValues.push(Math.max(0, s.headersMs - s.upstreamKongMs));
        }
      }
      if (s.upstreamEnvoyMs >= 0) {
        envoyValues.push(s.upstreamEnvoyMs);
      }
      if (s.stream && s.ttftMs > 0 && s.winnerTtftMs > 0) {
        // Only count real non-hedge failover retries as pool failover overhead;
        // pure 6s hedge rescues (failovers === 0) reflect upstream stalls.
        const nonHedgeOverhead = s.failovers > 0 && !s.hedged ? Math.max(0, s.ttftMs - s.winnerTtftMs) : 0;
        failoverOverheadValues.push(nonHedgeOverhead);
        if (s.headersMs > 0) {
          postHeadersStreamWaitValues.push(Math.max(0, s.winnerTtftMs - s.headersMs));
        }
      }
    }

    const kongStats = summarizeSeries(kongValues);
    const envoyStats = summarizeSeries(envoyValues);
    const netRttStats = summarizeSeries(netRttValues);
    const prepStats = summarizeSeries(prepValues);
    const postHeadersStats = summarizeSeries(postHeadersStreamWaitValues);
    const failoverOverheadStats = summarizeSeries(failoverOverheadValues);
    const workerHealth = this.getWorkerHealth(now);

    const hedgedCount = okStreams.filter((s) => s.hedged).length;
    const hedgeBlockedCount = okStreams.filter((s) => s.hedgeBlockedByPool).length;
    const failoverReqs = inWindow.filter((s) => s.failovers > 0).length;
    const totalFailovers = inWindow.reduce((sum, s) => sum + s.failovers, 0);
    const timeoutErrors = realErrors.filter((s) => s.failureKind === "timeout").length;
    const rateLimitErrors = realErrors.filter((s) => s.failureKind === "rate_limit").length;
    const capacity429Errors = realErrors.filter((s) => s.failureKind === "capacity_429").length;
    const upstream5xxErrors = realErrors.filter((s) => s.failureKind === "upstream_5xx").length;
    const transportErrors = realErrors.filter((s) => s.failureKind === "transport").length;

    // Context size & cache hit stats
    let sumPromptTokens = 0;
    let sumCachedTokens = 0;
    const tierSmall = []; // < 50k total prompt tokens
    const tierMedium = []; // 50k - 200k
    const tierLarge = []; // > 200k
    for (const s of okStreams) {
      const totalPrompt = s.inputTokens + s.cacheReadTokens;
      sumPromptTokens += totalPrompt;
      sumCachedTokens += s.cacheReadTokens;
      if (totalPrompt > 200_000) tierLarge.push(s.ttftMs);
      else if (totalPrompt >= 50_000) tierMedium.push(s.ttftMs);
      else tierSmall.push(s.ttftMs);
    }

    const buckets = {
      lt3s: 0,
      s3_6: 0,
      s6_10: 0,
      s10_15: 0,
      s15_30: 0,
      gt30s: 0,
    };
    for (const s of okStreams) {
      if (s.ttftMs < 3_000) buckets.lt3s += 1;
      else if (s.ttftMs < 6_000) buckets.s3_6 += 1;
      else if (s.ttftMs < 10_000) buckets.s6_10 += 1;
      else if (s.ttftMs < 15_000) buckets.s10_15 += 1;
      else if (s.ttftMs < 30_000) buckets.s15_30 += 1;
      else buckets.gt30s += 1;
    }

    // Build timeline buckets (1m for 5m/15m, 3m for 1h => clean 5 / 15 / 20 points)
    const bucketStepMs = windowKey === "1h" ? 3 * 60 * 1000 : 60 * 1000;
    const bucketCount = Math.max(1, Math.round(windowMs / bucketStepMs));
    const alignedEnd = Math.floor(now / bucketStepMs) * bucketStepMs + bucketStepMs;
    const alignedStart = alignedEnd - bucketCount * bucketStepMs;
    const timelineRaw = Array.from({ length: bucketCount }, (_, i) => ({
      bucketStart: alignedStart + i * bucketStepMs,
      ttfts: [],
      kongs: [],
      requests: 0,
      errors: 0,
      hedged: 0,
    }));
    for (const s of inWindow) {
      const idx = Math.floor((s.at - alignedStart) / bucketStepMs);
      if (idx < 0 || idx >= bucketCount) continue;
      const b = timelineRaw[idx];
      b.requests += 1;
      if (s.status >= 400 && s.status !== 499) b.errors += 1;
      if (s.status === 200 && s.stream && s.ttftMs > 0) {
        b.ttfts.push(s.ttftMs);
        if (s.hedged) b.hedged += 1;
      }
      if (s.status === 200 && s.upstreamKongMs >= 0) {
        b.kongs.push(s.upstreamKongMs);
      }
    }
    const timeline = timelineRaw.map((b) => {
      const t = summarizeSeries(b.ttfts);
      const k = summarizeSeries(b.kongs);
      return {
        bucketStart: b.bucketStart,
        requests: b.requests,
        errors: b.errors,
        hedged: b.hedged,
        ttftP50: t.p50,
        ttftP90: t.p90,
        kongP50: k.p50,
      };
    });

    // Breakdown by outbound IP
    const configuredIps = Array.isArray(config?.outboundIps) ? config.outboundIps : [];
    const ipStatsMap = new Map();
    const ensureIpRow = (ip) => {
      const key = ip || "default";
      let row = ipStatsMap.get(key);
      if (!row) {
        row = {
          outboundIp: ip || "默认出口",
          rawIp: ip || "",
          activeAccounts: 0,
          inFlight: 0,
          requests: 0,
          errors: 0,
          hedged: 0,
          failovers: 0,
          ttfts: [],
          kongs: [],
          netRtts: [],
        };
        ipStatsMap.set(key, row);
      }
      return row;
    };
    for (const ip of configuredIps) ensureIpRow(ip);
    for (const acc of activeAccounts) {
      const row = ensureIpRow(acc.outboundIp || "");
      row.activeAccounts += 1;
      row.inFlight += Number(acc.inFlight) || 0;
    }
    for (const s of inWindow) {
      const row = ensureIpRow(s.outboundIp || "");
      row.requests += 1;
      if (s.status >= 400 && s.status !== 499) row.errors += 1;
      if (s.hedged) row.hedged += 1;
      if (s.failovers > 0) row.failovers += s.failovers;
      if (s.status === 200 && s.stream && s.ttftMs > 0) row.ttfts.push(s.ttftMs);
      if (s.status === 200 && s.upstreamKongMs >= 0) {
        row.kongs.push(s.upstreamKongMs);
        if (s.headersMs > 0) row.netRtts.push(Math.max(0, s.headersMs - s.upstreamKongMs));
      }
    }
    const byOutboundIp = [...ipStatsMap.values()]
      .filter((r) => r.activeAccounts > 0 || r.requests > 0 || (configuredIps.length > 0 && configuredIps.includes(r.rawIp)))
      .map((r) => {
        const t = summarizeSeries(r.ttfts);
        const k = summarizeSeries(r.kongs);
        const n = summarizeSeries(r.netRtts);
        return {
          outboundIp: r.outboundIp,
          rawIp: r.rawIp,
          activeAccounts: r.activeAccounts,
          inFlight: r.inFlight,
          requests: r.requests,
          errors: r.errors,
          errorRate: r.requests > 0 ? r.errors / r.requests : 0,
          hedged: r.hedged,
          failovers: r.failovers,
          ttftP50: t.p50,
          ttftP90: t.p90,
          kongP50: k.p50,
          netRttP50: n.p50,
        };
      })
      .sort((a, b) => b.ttftP50 - a.ttftP50 || b.requests - a.requests);

    // Breakdown by account (surface slowest / problematic accounts first)
    const accMap = new Map();
    const accMetaById = new Map((poolSummary.accounts || []).map((a) => [a.id, a]));
    for (const s of inWindow) {
      if (!s.accountId && !s.accountName) continue;
      const key = s.accountId || s.accountName;
      let row = accMap.get(key);
      if (!row) {
        const meta = accMetaById.get(s.accountId);
        row = {
          accountId: s.accountId,
          accountName: s.accountName || meta?.name || key,
          outboundIp: s.outboundIp || meta?.outboundIp || "",
          inFlight: Number(meta?.inFlight) || 0,
          cooling: Boolean(meta && !meta.snapshotExhausted && meta.effectiveCooldownUntil > now),
          coolingReason: meta?.cooldownReason || "",
          requests: 0,
          errors: 0,
          hedged: 0,
          failovers: 0,
          ttfts: [],
          kongs: [],
        };
        accMap.set(key, row);
      }
      row.requests += 1;
      if (s.status >= 400 && s.status !== 499) row.errors += 1;
      if (s.hedged) row.hedged += 1;
      if (s.failovers > 0) row.failovers += s.failovers;
      if (s.status === 200 && s.stream && s.ttftMs > 0) row.ttfts.push(s.ttftMs);
      if (s.status === 200 && s.upstreamKongMs >= 0) row.kongs.push(s.upstreamKongMs);
    }
    const byAccount = [...accMap.values()]
      .map((r) => {
        const t = summarizeSeries(r.ttfts);
        const k = summarizeSeries(r.kongs);
        return {
          accountId: r.accountId,
          accountName: r.accountName,
          outboundIp: r.outboundIp,
          inFlight: r.inFlight,
          cooling: r.cooling,
          coolingReason: r.coolingReason,
          requests: r.requests,
          errors: r.errors,
          hedged: r.hedged,
          failovers: r.failovers,
          ttftP50: t.p50,
          ttftP90: t.p90,
          kongP50: k.p50,
        };
      })
      .sort((a, b) => b.errors - a.errors || b.ttftP90 - a.ttftP90 || b.ttftP50 - a.ttftP50 || b.requests - a.requests)
      .slice(0, 25);

    // Recent notable / slow / hedged / failed requests (Top 25)
    const slowRequests = inWindow
      .filter((s) => s.status >= 400 && s.status !== 499 || s.ttftMs >= 6_000 || s.hedged || s.failovers > 0)
      .slice(-25)
      .reverse()
      .map((s) => ({
        at: s.at,
        status: s.status,
        stream: s.stream,
        model: s.model,
        accountName: s.accountName,
        outboundIp: s.outboundIp,
        ttftMs: s.ttftMs,
        winnerTtftMs: s.winnerTtftMs,
        headersMs: s.headersMs,
        upstreamKongMs: s.upstreamKongMs,
        upstreamEnvoyMs: s.upstreamEnvoyMs,
        netRttMs: s.upstreamKongMs >= 0 && s.headersMs > 0 ? Math.max(0, s.headersMs - s.upstreamKongMs) : -1,
        failoverOverheadMs: s.ttftMs > 0 && s.winnerTtftMs > 0 ? Math.max(0, s.ttftMs - s.winnerTtftMs) : 0,
        failovers: s.failovers,
        hedged: s.hedged,
        promptTokens: s.inputTokens + s.cacheReadTokens,
        cacheReadTokens: s.cacheReadTokens,
        outputTokens: s.outputTokens,
        failureKind: s.failureKind,
        error: s.error,
      }));

    const contextTiers = {
      small: summarizeSeries(tierSmall),
      medium: summarizeSeries(tierMedium),
      large: summarizeSeries(tierLarge),
    };

    const nonAbortTotal = Math.max(0, totalRequests - clientAborts.length);
    const successRate = nonAbortTotal > 0 ? ok200.length / nonAbortTotal : 1;
    const errorRate = nonAbortTotal > 0 ? realErrors.length / nonAbortTotal : 0;
    const hedgeRate = okStreams.length > 0 ? hedgedCount / okStreams.length : 0;
    const hedgeTotalRate = totalRequests > 0 ? hedgedCount / totalRequests : 0;
    const hedgeBlockedRate = okStreams.length > 0 ? hedgeBlockedCount / okStreams.length : 0;
    const failoverRate = totalRequests > 0 ? failoverReqs / totalRequests : 0;
    const rpm = Number((totalRequests / (windowMs / 60_000)).toFixed(1));
    const avgPromptTokens = okStreams.length > 0 ? Math.round(sumPromptTokens / okStreams.length) : 0;
    const cacheHitRate = sumPromptTokens > 0 ? sumCachedTokens / sumPromptTokens : 0;

    // --- Deterministic Root-Cause Diagnosis Engine ---
    const diagnosis = this.#diagnose({
      totalRequests,
      okStreamCount: okStreams.length,
      ttftStats,
      kongStats,
      netRttStats,
      prepStats,
      workerHealth,
      failoverOverheadStats,
      contextTiers,
      healthyCount,
      coolingCount,
      coolingRatio,
      totalInFlight,
      softCapacity,
      poolUtilization,
      overCapAccounts,
      maxAccountInFlight,
      minAccountInFlight,
      errorRate,
      hedgeRate,
      hedgeTotalRate,
      hedgedCount,
      hedgeBlockedCount,
      hedgeBlockedRate,
      failoverRate,
      totalFailovers,
      timeoutErrors,
      rateLimitErrors,
      capacity429Errors,
      upstream5xxErrors,
      byOutboundIp,
      byAccount,
    });

    return {
      generatedAt: now,
      window: windowKey,
      windowMs,
      diagnosis,
      summary: {
        totalRequests,
        ok200: ok200.length,
        realErrors: realErrors.length,
        clientAborts: clientAborts.length,
        streamOk: okStreams.length,
        successRate,
        errorRate,
        rpm,
        ttft: ttftStats,
        winnerTtft: winnerTtftStats,
        headersMs: headersStats,
        upstreamKongMs: kongStats,
        upstreamEnvoyMs: envoyStats,
        netRttMs: netRttStats,
        gatewayPrepMs: prepStats,
        postHeadersWaitMs: postHeadersStats,
        failoverOverheadMs: failoverOverheadStats,
        hedgedCount,
        hedgeRate,
        hedgeTotalRate,
        hedgeBlockedCount,
        hedgeBlockedRate,
        failoverReqs,
        totalFailovers,
        failoverRate,
        timeoutErrors,
        rateLimitErrors,
        capacity429Errors,
        upstream5xxErrors,
        transportErrors,
        avgPromptTokens,
        cacheHitRate,
        under6sRate: okStreams.length > 0 ? (buckets.lt3s + buckets.s3_6) / okStreams.length : 1,
      },
      poolHealth: {
        total: Number(poolSummary.counts?.total) || 0,
        enabled: Number(poolSummary.counts?.enabled) || 0,
        healthy: healthyCount,
        coolingDown: coolingCount,
        quotaExhausted: exhaustedCount,
        inFlight: totalInFlight,
        softCapPerAccount: softCap,
        softCapacity,
        utilization: poolUtilization,
        overCapAccounts,
        maxAccountInFlight,
        minAccountInFlight,
        routingStrategy: settings.routingStrategy || "least_busy",
        firstTokenTimeoutSec: Number(settings.firstTokenTimeoutSec ?? 30),
      },
      workerHealth,
      buckets,
      contextTiers,
      timeline,
      byOutboundIp,
      byAccount,
      slowRequests,
      lastProbe: this.lastProbe,
    };
  }

  #diagnose(m) {
    const reasons = [];
    const fmtSec = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`);

    if (m.healthyCount === 0) {
      return {
        code: "pool_empty",
        severity: "danger",
        owner: "pool",
        ownerLabel: "我们号池不可用",
        headline: "当前没有可用的健康账号（号池侧故障）",
        summary: `活跃池中 ${m.coolingCount} 个账号冷却中，其余已停用或额度耗尽。`,
        reasons: ["请到「账号池」查看冷却原因或补充新账号。"],
      };
    }

    if (m.totalRequests < 5) {
      return {
        code: "idle",
        severity: "neutral",
        owner: "idle",
        ownerLabel: "流量观察中",
        headline: "当前窗口请求太少，等待更多流量样本",
        summary: `窗口内仅 ${m.totalRequests} 条请求，当前 ${m.healthyCount} 个健康号在线、并发 ${m.totalInFlight}。`,
        reasons: [
          `号池余量：${m.healthyCount} 个健康号${m.softCapacity > 0 ? `（软上限总并发 ${m.softCapacity}）` : ""}，冷却 ${m.coolingCount} 个。`,
          "可点右上角「探测官方延迟」立刻测试到 Mistral 官方的网络与响应速度（0 Token）。",
        ],
      };
    }

    // Detect single degraded egress IP when >= 2 active IPs have traffic
    const busyIps = m.byOutboundIp.filter((ip) => ip.requests >= 5 && ip.ttftP50 > 0);
    let badIp = null;
    if (busyIps.length >= 2) {
      const sortedByP50 = [...busyIps].sort((a, b) => a.ttftP50 - b.ttftP50);
      const fastest = sortedByP50[0];
      const slowest = sortedByP50[sortedByP50.length - 1];
      if (
        (slowest.ttftP50 >= fastest.ttftP50 * 2 && slowest.ttftP50 - fastest.ttftP50 >= 2_000) ||
        (slowest.errorRate >= 0.15 && fastest.errorRate < 0.05)
      ) {
        badIp = { fastest, slowest };
      }
    }

    // --- Evidence-based root-cause signals (never false-alarm on high concurrency alone) ---
    const prepStats = m.prepStats || { count: 0, p50: 0, p90: 0 };
    const workerHealth = m.workerHealth || { workersReporting: 0, avgP99Ms: 0, maxP99Ms: 0, peakMaxMs: 0 };

    const gatewaySlow =
      (prepStats.count >= 5 && (prepStats.p90 >= 300 || prepStats.p50 >= 150)) ||
      (workerHealth.workersReporting > 0 && (workerHealth.avgP99Ms >= 150 || workerHealth.maxP99Ms >= 250));
    const gatewaySevere =
      (prepStats.count >= 5 && (prepStats.p90 >= 800 || prepStats.p50 >= 350)) ||
      (workerHealth.workersReporting > 0 && (workerHealth.avgP99Ms >= 250 || workerHealth.maxP99Ms >= 450));

    const networkSlow = m.netRttStats.count >= 5 && m.netRttStats.p50 >= 1_500;
    const kongHigh = m.kongStats.count >= 5 && (m.kongStats.p50 >= 3_500 || m.kongStats.p90 >= 8_500);
    const kongDominates =
      m.kongStats.count >= 5 && m.ttftStats.p50 > 0 && m.kongStats.p50 / m.ttftStats.p50 >= 0.65;
    const shortPromptSlow = m.contextTiers.small.count >= 5 && m.contextTiers.small.p50 >= 4_000;
    const shortPromptFast = m.contextTiers.small.count >= 5 && m.contextTiers.small.p50 < 3_500;
    const largePromptHeavy = m.contextTiers.large.count >= 3 && m.contextTiers.large.p50 >= 10_000;

    // Gate 1: Is latency or reliability actually degraded?
    const latencyDegraded = m.ttftStats.p50 >= 3_500 || m.ttftStats.p90 >= 9_000 || shortPromptSlow;
    const accountRateLimitRate = m.totalRequests >= 10 ? m.rateLimitErrors / m.totalRequests : 0;
    const realAccountRateLimitHigh = accountRateLimitRate >= 0.03;
    const failoverPain = m.totalRequests >= 10 && m.failoverRate >= 0.08 && m.failoverOverheadStats.p90 >= 2_500;
    const hedgeBlockedPain = m.hedgeBlockedCount >= 2 && m.hedgeBlockedRate >= 0.05;

    // High concurrency or cooling ratio only counts as a pool bottleneck when it actually causes
    // slow responses, errors, rate limits, failover overhead, or blocks 6s hedge rescues.
    const highPressureWithImpact =
      ((m.softCapacity > 0 && m.poolUtilization >= 0.85) || m.coolingRatio >= 0.35) &&
      (latencyDegraded || m.errorRate >= 0.02 || m.rateLimitErrors > 0 || m.failoverRate >= 0.05) &&
      m.hedgeRate < 0.12;

    const poolBottleneck =
      realAccountRateLimitHigh || failoverPain || hedgeBlockedPain || highPressureWithImpact;

    const upstreamSlowSignals =
      kongHigh ||
      m.hedgeRate >= 0.1 ||
      m.capacity429Errors >= 3 ||
      m.upstream5xxErrors >= 3 ||
      (m.ttftStats.p90 >= 10_000 && !poolBottleneck && !networkSlow && !gatewaySlow);

    const buildLocalHealthNote = () => {
      const parts = [];
      if (prepStats.count >= 3) parts.push(`网关本地处理 P50 = ${fmtSec(prepStats.p50)}（P90 ${fmtSec(prepStats.p90)}）`);
      if (workerHealth.workersReporting > 0) {
        parts.push(`Worker 事件循环 P99 均值 ${workerHealth.avgP99Ms}ms（最高 ${workerHealth.maxP99Ms}ms）`);
      }
      return parts.length > 0 ? `我们网关自身极快：${parts.join("，")}。` : "";
    };

    // 1. Local gateway process / CPU / event-loop bottleneck
    if (gatewaySevere || (gatewaySlow && (latencyDegraded || m.errorRate >= 0.02))) {
      if (prepStats.count >= 5 && (prepStats.p90 >= 300 || prepStats.p50 >= 150)) {
        reasons.push(
          `网关本地准备耗时偏高（P50 = ${fmtSec(prepStats.p50)}，P90 = ${fmtSec(prepStats.p90)}），大请求解析/序列化或 GC 正在拖慢首字。`,
        );
      }
      if (workerHealth.workersReporting > 0 && workerHealth.maxP99Ms >= 200) {
        reasons.push(
          `Worker 进程事件循环阻塞（最大 P99 = ${workerHealth.maxP99Ms}ms，峰值 ${workerHealth.peakMaxMs}ms），本机 CPU 或单进程大包压力过大。`,
        );
      }
      reasons.push(`当前整体首字 P50 = ${fmtSec(m.ttftStats.p50)}，官方 Kong 耗时 P50 = ${fmtSec(m.kongStats.p50)}。`);
      return {
        code: "gateway_slow",
        severity: "danger",
        owner: "gateway",
        ownerLabel: "我们网关进程卡",
        headline: "现在偏卡，主要是【我们网关自身 CPU / 大包解析卡顿】",
        summary: "请求还没发出给官方就已经在我们本机 Node 进程里排队了，建议检查宿主机 CPU、内存 GC 或 Worker 数。",
        reasons,
      };
    }

    // 2. Real pool bottleneck (genuine 429s, failover stalls, hedge blocked, or high load + actual degradation)
    if (poolBottleneck) {
      if (realAccountRateLimitHigh) {
        reasons.push(
          `账号级 429 限流率达 ${(accountRateLimitRate * 100).toFixed(1)}%（共 ${m.rateLimitErrors} 次），单号请求密度已触发官方限速。`,
        );
      }
      if (failoverPain) {
        reasons.push(
          `故障切号率达 ${(m.failoverRate * 100).toFixed(1)}%（切号白等 P90 = ${fmtSec(m.failoverOverheadStats.p90)}），请求频繁踩雷重连。`,
        );
      }
      if (hedgeBlockedPain) {
        reasons.push(
          `窗口内有 ${m.hedgeBlockedCount} 条慢请求因号池没有空闲余量而被迫关闭 6s 对冲救回，无法及时换号。`,
        );
      }
      if (highPressureWithImpact) {
        if (m.softCapacity > 0 && m.poolUtilization >= 0.85) {
          reasons.push(
            `当前已变慢（首字 P50 = ${fmtSec(m.ttftStats.p50)}，P90 = ${fmtSec(m.ttftStats.p90)}），且号池并发利用率高达 ${(m.poolUtilization * 100).toFixed(0)}%（${m.totalInFlight} / ${m.softCapacity}，${m.overCapAccounts} 个号达单号上限）。`,
          );
        }
        if (m.coolingRatio >= 0.35) {
          reasons.push(`当前 ${m.coolingCount} 个号处于冷却（占活跃池 ${(m.coolingRatio * 100).toFixed(0)}%），实际可用承载力明显不足。`);
        }
      }
      return {
        code: "pool_bottleneck",
        severity: "danger",
        owner: "pool",
        ownerLabel: "我们号池卡",
        headline: "现在偏卡，主要是【我们号池触发限流 / 切号拥堵】",
        summary: "已经出现真实的单号限流、切号白等或容量见顶拖慢首字，建议补充健康账号或适当分流。",
        reasons,
      };
    }

    // 3. Single degraded egress IP
    if (badIp) {
      reasons.push(
        `出口 IP ${badIp.slowest.outboundIp} 首字 P50 达 ${fmtSec(badIp.slowest.ttftP50)}（错误率 ${(badIp.slowest.errorRate * 100).toFixed(1)}%），明显慢于同池 ${badIp.fastest.outboundIp}（${fmtSec(badIp.fastest.ttftP50)}）。`,
      );
      if (badIp.slowest.netRttP50 > 0) {
        reasons.push(`该出口 IP 本机网络往返 P50 为 ${fmtSec(badIp.slowest.netRttP50)}。`);
      }
      reasons.push("建议先点击「探测官方延迟」复核，若持续慢可从 OUTBOUND_IPS 暂时摘除该 IP。");
      return {
        code: "egress_ip_degraded",
        severity: "warn",
        owner: "network",
        ownerLabel: "我们单条出口 IP 卡",
        headline: `部分请求偏卡，主要是【我们出口 IP ${badIp.slowest.outboundIp} 劣化】`,
        summary: "不是官方整体卡，而是这条出口 IP 明显慢于其他出口。",
        reasons,
      };
    }

    // 4. Network link slow (high net RTT, low Kong latency)
    if (networkSlow && !kongDominates) {
      reasons.push(`本机到 Mistral 的网络往返 P50 达 ${fmtSec(m.netRttStats.p50)}，而官方处理仅 ${fmtSec(m.kongStats.p50)}。`);
      const localNote = buildLocalHealthNote();
      if (localNote) reasons.push(localNote);
      reasons.push(`号池本身健康（${m.healthyCount} 个可用号，0 拥堵），主要卡在服务器出海线路。`);
      return {
        code: "network_slow",
        severity: "warn",
        owner: "network",
        ownerLabel: "我们出口网络卡",
        headline: "现在偏卡，主要是【我们服务器到官方的网络慢】",
        summary: "网关、号池和 Mistral 官方处理都正常，但服务器海外线路延迟偏高。",
        reasons,
      };
    }

    // 5. Large context workload only (short prompts fast, >200k slow)
    if (shortPromptFast && largePromptHeavy && m.kongStats.p50 < 3_500 && m.hedgeRate < 0.12 && m.ttftStats.p50 < 4_000) {
      reasons.push(`常规上下文（<50K Token）首字 P50 仅 ${fmtSec(m.contextTiers.small.p50)}，非常流畅。`);
      reasons.push(
        `超长上下文（>200K Token，共 ${m.contextTiers.large.count} 条）首字 P50 为 ${fmtSec(m.contextTiers.large.p50)}，属于正常大上下文计算时间。`,
      );
      const localNote = buildLocalHealthNote();
      if (localNote) reasons.push(localNote);
      if (m.hedgedCount > 0) {
        reasons.push(
          `6s 智能对冲自动救回 ${m.hedgedCount} 条偶发慢请求（占总请求 ${(m.hedgeTotalRate * 100).toFixed(1)}%），没让首字变深红。`,
        );
      }
      return {
        code: "large_context_normal",
        severity: "info",
        owner: "workload",
        ownerLabel: "常规不卡 · 仅超长上下文慢",
        headline: "整体不卡，慢请求只是因为输入超过了 20 万 Token",
        summary: "我们网关、号池和官方都正常，长尾耗时来自超大上下文的正常计算。",
        reasons,
      };
    }

    // 6. Mistral upstream slow / flaky
    if ((upstreamSlowSignals && (latencyDegraded || m.hedgeRate >= 0.1 || m.capacity429Errors >= 3 || m.upstream5xxErrors >= 3)) || shortPromptSlow) {
      const localNote = buildLocalHealthNote();
      if (localNote) reasons.push(localNote);
      reasons.push(
        `我们号池无拥堵：账号级 429 为 ${m.rateLimitErrors} 次、非对冲切号损耗 P90 = ${fmtSec(m.failoverOverheadStats.p90)}（${m.healthyCount} 号可用，当前并发 ${m.totalInFlight}${m.softCapacity > 0 ? ` / ${m.softCapacity}` : ""}）。`,
      );
      if (m.kongStats.count >= 3) {
        reasons.push(
          `Mistral 官方自己处理就要 P50 = ${fmtSec(m.kongStats.p50)} / P90 = ${fmtSec(m.kongStats.p90)}，我们本机网络往返仅 ${fmtSec(m.netRttStats.p50)}。`,
        );
      }
      if (m.hedgedCount > 0) {
        reasons.push(
          `窗口内 6s 对冲救回 ${m.hedgedCount} 条官方卡死请求（占总请求 ${(m.hedgeTotalRate * 100).toFixed(1)}%）。`,
        );
      }
      if (m.capacity429Errors > 0 || m.upstream5xxErrors > 0) {
        reasons.push(`官方返回 ${m.capacity429Errors} 次算力拥塞 429、${m.upstream5xxErrors} 次 5xx 错误。`);
      }
      if (shortPromptSlow) {
        reasons.push(`连 <50K 短上下文首字 P50 都到了 ${fmtSec(m.contextTiers.small.p50)}，确认是官方整体变慢。`);
      }
      return {
        code: "upstream_slow",
        severity: "warn",
        owner: "upstream",
        ownerLabel: "Mistral 官方卡",
        headline: "现在偏卡，是【Mistral 官方慢 / 偶发抽风】，不是我们卡",
        summary: "我们网关处理、账号池和本机网络均无瓶颈，慢耗时主要出在 Mistral 官方那边。",
        reasons,
      };
    }

    // 7. All healthy! (Even if concurrency is high — fast means NOT slow!)
    reasons.push(
      `当前不卡：整体首字 P50 = ${fmtSec(m.ttftStats.p50)}，P90 = ${fmtSec(m.ttftStats.p90)}，成功率 ${((1 - m.errorRate) * 100).toFixed(1)}%。`,
    );
    const localNote = buildLocalHealthNote();
    if (localNote) reasons.push(localNote);
    if (m.kongStats.count >= 3) {
      reasons.push(`Mistral 官方耗时 P50 = ${fmtSec(m.kongStats.p50)}，我们本机网络往返仅 ${fmtSec(m.netRttStats.p50)}。`);
    }
    if (m.softCapacity > 0 && m.poolUtilization >= 0.8) {
      reasons.push(
        `当前并发偏高（${m.totalInFlight} / ${m.softCapacity}，利用率 ${(m.poolUtilization * 100).toFixed(0)}%），但首字依然流畅、账号 429 为 ${m.rateLimitErrors} 次，留意后续余量即可。`,
      );
    } else {
      reasons.push(
        `我们号池健康：${m.healthyCount} 个健康号（${m.coolingCount} 冷却），账号 429 为 ${m.rateLimitErrors} 次，并发 ${m.totalInFlight}${m.softCapacity > 0 ? ` / ${m.softCapacity}` : ""}。`,
      );
    }
    if (m.hedgedCount > 0) {
      reasons.push(
        `6s 智能对冲自动救回 ${m.hedgedCount} 条官方偶发慢请求（占总请求 ${(m.hedgeTotalRate * 100).toFixed(1)}%），没让首字变深红。`,
      );
    }

    return {
      code: "healthy",
      severity: "success",
      owner: "healthy",
      ownerLabel: "不卡 · 整体流畅",
      headline: "当前不卡，我们网关、号池和 Mistral 官方都很流畅",
      summary: `首字 P50 ${fmtSec(m.ttftStats.p50)}、P90 ${fmtSec(m.ttftStats.p90)}，各环节无阻塞。`,
      reasons: reasons.filter(Boolean),
    };
  }

  /**
   * Zero-token live probe of `GET /v1/models` across every active egress IP
   * (picking one healthy account per IP) to measure direct network vs Kong RTT.
   */
  async probeEgressIps({ store, pool, config, force = false } = {}) {
    if (this.probeInFlight) return this.probeInFlight;
    if (!force && this.lastProbe && Date.now() - this.lastProbe.probedAt < PROBE_COOLDOWN_MS) {
      return { ...this.lastProbe, cached: true };
    }
    const run = this.#runProbeEgressIps({ store, pool, config }).finally(() => {
      if (this.probeInFlight === run) this.probeInFlight = null;
    });
    this.probeInFlight = run;
    return run;
  }

  async #runProbeEgressIps({ store, pool, config } = {}) {
    const accounts = store.listAccounts({ includeSecrets: true }).filter((a) => a.enabled && a.apiKey);
    const summary = pool.getPoolSummary();
    const healthyIds = new Set(
      (summary.accounts || [])
        .filter((a) => a.enabled && !a.snapshotExhausted && !(a.effectiveCooldownUntil > Date.now()))
        .map((a) => a.id),
    );
    const preferred = accounts.filter((a) => healthyIds.has(a.id));
    const source = preferred.length > 0 ? preferred : accounts;

    const configuredIps = Array.isArray(config?.outboundIps) ? config.outboundIps : [];
    const byIp = new Map();
    for (const acc of source) {
      const ip = configuredIps.length > 0 && configuredIps.includes(acc.outboundIp) ? acc.outboundIp : "";
      if (!byIp.has(ip)) byIp.set(ip, acc);
    }
    // If any configured IP currently has no account assigned, still probe it via the first available key
    if (source.length > 0) {
      for (const ip of configuredIps) {
        if (!byIp.has(ip)) byIp.set(ip, source[0]);
      }
    }

    const targets = [...byIp.entries()].slice(0, 8);
    const settings = store.getSettings();
    const results = await Promise.all(
      targets.map(async ([ip, acc]) => {
        const baseURL = (acc.baseURL || settings.defaultBaseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");
        const startedAt = Date.now();
        try {
          const res = await upstreamFetch(`${baseURL}/models`, {
            method: "GET",
            headers: {
              accept: "application/json",
              "user-agent": ATTRIBUTION_UA,
              authorization: `Bearer ${acc.apiKey}`,
            },
            signal: AbortSignal.timeout(10_000),
            localAddress: ip,
          });
          const totalMs = Date.now() - startedAt;
          const { upstreamKongMs, upstreamEnvoyMs } = extractUpstreamLatencyHeaders(res.headers);
          await res.body?.cancel?.().catch(() => {});
          return {
            outboundIp: ip || "默认出口",
            accountName: acc.name,
            ok: res.ok,
            status: res.status,
            totalMs,
            upstreamKongMs,
            upstreamEnvoyMs,
            netRttMs: upstreamKongMs >= 0 ? Math.max(0, totalMs - upstreamKongMs) : -1,
            error: res.ok ? "" : `HTTP ${res.status}`,
          };
        } catch (err) {
          return {
            outboundIp: ip || "默认出口",
            accountName: acc.name,
            ok: false,
            status: 0,
            totalMs: Date.now() - startedAt,
            upstreamKongMs: -1,
            upstreamEnvoyMs: -1,
            netRttMs: -1,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    const probeResult = { probedAt: Date.now(), results };
    this.lastProbe = probeResult;
    return probeResult;
  }
}
