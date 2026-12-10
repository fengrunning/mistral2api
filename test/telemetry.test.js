import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractUpstreamLatencyHeaders, PerformanceMonitor } from "../src/telemetry.js";

function makeMockPool({ healthy = 30, coolingDown = 0, inFlight = 10, softCap = 10, outboundIps = [] } = {}) {
  const accounts = [];
  for (let i = 0; i < healthy; i += 1) {
    accounts.push({
      id: `acc-${i}`,
      name: `Acc-${i}`,
      enabled: true,
      snapshotExhausted: false,
      effectiveCooldownUntil: 0,
      inFlight: i < inFlight ? Math.ceil(inFlight / Math.max(1, healthy)) : 0,
      outboundIp: outboundIps.length > 0 ? outboundIps[i % outboundIps.length] : "",
    });
  }
  return {
    pool: {
      getPoolSummary: () => ({
        accounts,
        counts: { total: healthy + coolingDown, enabled: healthy + coolingDown, healthy, coolingDown, quotaExhausted: 0, inFlight },
      }),
    },
    store: {
      getSettings: () => ({ maxConcurrentPerAccount: softCap, routingStrategy: "least_busy", firstTokenTimeoutSec: 60 }),
    },
    config: { outboundIps },
  };
}

describe("PerformanceMonitor telemetry & root-cause diagnosis", () => {
  it("extracts Mistral Kong and Envoy latency headers accurately", () => {
    const parsed = extractUpstreamLatencyHeaders({
      "x-kong-upstream-latency": "4250",
      "x-kong-proxy-latency": "18",
      "x-envoy-upstream-service-time": "840",
    });
    assert.equal(parsed.upstreamKongMs, 4268);
    assert.equal(parsed.upstreamEnvoyMs, 840);

    const envoyOnly = extractUpstreamLatencyHeaders(new Headers({ "x-envoy-upstream-service-time": "620" }));
    assert.equal(envoyOnly.upstreamKongMs, 620);
    assert.equal(envoyOnly.upstreamEnvoyMs, 620);
  });

  it("wraps around in O(1) circular ring buffer without losing newest samples", () => {
    const monitor = new PerformanceMonitor({ maxSamples: 200 });
    const now = Date.now();
    for (let i = 0; i < 350; i += 1) {
      monitor.record({
        at: now - (350 - i) * 100,
        status: 200,
        stream: true,
        ttftMs: 1000 + i,
        winnerTtftMs: 1000 + i,
      });
    }
    const snap = monitor.getSnapshot({ window: "5m", ...makeMockPool() });
    assert.equal(snap.summary.totalRequests, 200);
    assert.equal(snap.summary.ttft.min, 1150);
    assert.equal(snap.summary.ttft.max, 1349);
  });

  it("attributes high Kong latency + healthy pool headroom to Mistral upstream slowness", () => {
    const monitor = new PerformanceMonitor();
    const now = Date.now();
    for (let i = 0; i < 20; i += 1) {
      monitor.record({
        at: now - i * 1000,
        status: 200,
        stream: true,
        accountId: `acc-${i % 10}`,
        accountName: `Acc-${i % 10}`,
        outboundIp: "198.2.222.214",
        ttftMs: 6_200,
        winnerTtftMs: 5_900,
        headersMs: 5_600,
        upstreamKongMs: 5_510,
        upstreamEnvoyMs: 920,
        hedged: i % 5 === 0,
        inputTokens: 12_000,
        cacheReadTokens: 8_000,
      });
    }
    const snap = monitor.getSnapshot({ window: "5m", ...makeMockPool({ healthy: 30, inFlight: 15, softCap: 10 }) });
    assert.equal(snap.diagnosis.code, "upstream_slow");
    assert.equal(snap.diagnosis.owner, "upstream");
    assert.ok(snap.summary.netRttMs.p50 <= 120);
    assert.equal(snap.summary.upstreamKongMs.p50, 5_510);
    assert.equal(snap.summary.hedgeTotalRate, 0.2);
    assert.ok(snap.diagnosis.reasons.some((r) => r.includes("占总请求 20.0%")));
  });

  it("reports hedged rescue percentage of total requests when overall pool is healthy", () => {
    const monitor = new PerformanceMonitor();
    const now = Date.now();
    for (let i = 0; i < 25; i += 1) {
      monitor.record({
        at: now - i * 1000,
        status: 200,
        stream: true,
        ttftMs: i === 0 ? 6_800 : 1_400,
        winnerTtftMs: i === 0 ? 1_200 : 1_400,
        headersMs: 1_200,
        upstreamKongMs: 1_100,
        hedged: i === 0,
      });
    }
    const snap = monitor.getSnapshot({ window: "5m", ...makeMockPool({ healthy: 30, inFlight: 5, softCap: 10 }) });
    assert.equal(snap.diagnosis.code, "healthy");
    assert.equal(snap.summary.hedgedCount, 1);
    assert.equal(snap.summary.hedgeTotalRate, 0.04);
    assert.ok(snap.diagnosis.reasons.some((r) => r.includes("占总请求 4.0%")));
  });

  it("does not false-alarm on high concurrency when latency and reliability are healthy", () => {
    const monitor = new PerformanceMonitor();
    const now = Date.now();
    monitor.recordWorkerHealth(1, { p99Ms: 14, maxMs: 28, at: now });
    for (let i = 0; i < 20; i += 1) {
      monitor.record({
        at: now - i * 1000,
        status: 200,
        stream: true,
        ttftMs: 1_900,
        winnerTtftMs: 1_900,
        headersMs: 1_750,
        gatewayPrepMs: 6,
        upstreamKongMs: 1_560,
      });
    }
    const snap = monitor.getSnapshot({ window: "5m", ...makeMockPool({ healthy: 10, inFlight: 95, softCap: 10 }) });
    assert.equal(snap.diagnosis.code, "healthy");
    assert.equal(snap.diagnosis.owner, "healthy");
    assert.ok(snap.diagnosis.reasons.some((r) => r.includes("并发偏高")));
  });

  it("attributes high local gateway prep or worker event loop lag to gateway_slow", () => {
    const monitor = new PerformanceMonitor();
    const now = Date.now();
    monitor.recordWorkerHealth(1, { p99Ms: 450, maxMs: 920, at: now });
    for (let i = 0; i < 15; i += 1) {
      monitor.record({
        at: now - i * 1000,
        status: 200,
        stream: true,
        ttftMs: 4_200,
        winnerTtftMs: 4_200,
        headersMs: 3_900,
        gatewayPrepMs: 620,
        upstreamKongMs: 1_100,
      });
    }
    const snap = monitor.getSnapshot({ window: "5m", ...makeMockPool({ healthy: 30, inFlight: 20, softCap: 10 }) });
    assert.equal(snap.diagnosis.code, "gateway_slow");
    assert.equal(snap.diagnosis.owner, "gateway");
    assert.equal(snap.workerHealth.maxP99Ms, 450);
    assert.equal(snap.summary.gatewayPrepMs.p50, 620);
  });

  it("attributes account-level 429 rate limits and pool-blocked hedges to pool_bottleneck without counting pure hedges as failover overhead", () => {
    const monitor = new PerformanceMonitor();
    const now = Date.now();
    for (let i = 0; i < 20; i += 1) {
      monitor.record({
        at: now - i * 1000,
        status: i < 2 ? 429 : 200,
        stream: true,
        ttftMs: i >= 2 && i < 5 ? 6_900 : 1_800,
        winnerTtftMs: 1_500,
        headersMs: 1_400,
        gatewayPrepMs: 5,
        upstreamKongMs: 1_200,
        hedged: i >= 2 && i < 5,
        failovers: 0,
        failureKind: i < 2 ? "rate_limit" : "",
      });
    }
    const snap = monitor.getSnapshot({ window: "5m", ...makeMockPool({ healthy: 20, inFlight: 15, softCap: 10 }) });
    assert.equal(snap.diagnosis.code, "pool_bottleneck");
    assert.equal(snap.diagnosis.owner, "pool");
    // Pure 6s hedge rescues (failovers === 0) must not inflate failoverOverheadMs
    assert.equal(snap.summary.failoverOverheadMs.p90, 0);
  });

  it("attributes saturated pool concurrency + degraded latency to pool bottleneck", () => {
    const monitor = new PerformanceMonitor();
    const now = Date.now();
    for (let i = 0; i < 15; i += 1) {
      monitor.record({
        at: now - i * 1000,
        status: 200,
        stream: true,
        ttftMs: 5_000,
        winnerTtftMs: 4_800,
        headersMs: 4_500,
        gatewayPrepMs: 8,
        upstreamKongMs: 4_400,
      });
    }
    const snap = monitor.getSnapshot({ window: "5m", ...makeMockPool({ healthy: 10, inFlight: 95, softCap: 10 }) });
    assert.equal(snap.diagnosis.code, "pool_bottleneck");
    assert.equal(snap.diagnosis.owner, "pool");
  });

  it("pinpoints a single degraded egress IP when another egress IP is healthy", () => {
    const monitor = new PerformanceMonitor();
    const now = Date.now();
    for (let i = 0; i < 10; i += 1) {
      monitor.record({
        at: now - i * 1000,
        status: 200,
        stream: true,
        outboundIp: "198.2.222.214",
        ttftMs: 1_100,
        winnerTtftMs: 1_100,
        headersMs: 950,
        upstreamKongMs: 880,
      });
      monitor.record({
        at: now - i * 1000,
        status: 200,
        stream: true,
        outboundIp: "198.2.210.178",
        ttftMs: 5_200,
        winnerTtftMs: 5_200,
        headersMs: 5_000,
        upstreamKongMs: 1_000,
      });
    }
    const snap = monitor.getSnapshot({
      window: "5m",
      ...makeMockPool({ healthy: 20, inFlight: 6, softCap: 10, outboundIps: ["198.2.222.214", "198.2.210.178"] }),
    });
    assert.equal(snap.diagnosis.code, "egress_ip_degraded");
    assert.equal(snap.diagnosis.owner, "network");
    assert.match(snap.diagnosis.headline, /198\.2\.210\.178/);
  });

  it("distinguishes normal >200K large-context prefill latency from outages", () => {
    const monitor = new PerformanceMonitor();
    const now = Date.now();
    for (let i = 0; i < 12; i += 1) {
      monitor.record({
        at: now - i * 1000,
        status: 200,
        stream: true,
        ttftMs: 1_400,
        winnerTtftMs: 1_400,
        headersMs: 1_200,
        upstreamKongMs: 1_120,
        inputTokens: 10_000,
        cacheReadTokens: 15_000,
      });
    }
    for (let i = 0; i < 4; i += 1) {
      monitor.record({
        at: now - i * 1000,
        status: 200,
        stream: true,
        ttftMs: 16_000,
        winnerTtftMs: 16_000,
        headersMs: 15_000,
        upstreamKongMs: 14_800,
        inputTokens: 260_000,
        cacheReadTokens: 20_000,
      });
    }
    const snap = monitor.getSnapshot({ window: "5m", ...makeMockPool({ healthy: 30, inFlight: 10, softCap: 10 }) });
    assert.equal(snap.diagnosis.code, "large_context_normal");
    assert.equal(snap.contextTiers.small.count, 12);
    assert.equal(snap.contextTiers.large.count, 4);
  });
});
