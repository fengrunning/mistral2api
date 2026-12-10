import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { GatewayStore } from "../src/db.js";
import { AccountPool, describeFetchError } from "../src/pool.js";

describe("AccountPool scheduling, dual-bucket fallback, and failure handling", () => {
  it("includes the underlying transport cause in budget fetch errors", () => {
    const err = new TypeError("fetch failed", {
      cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
    });
    assert.equal(describeFetchError(err), "fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error)");
  });

  let store;

  afterEach(() => {
    store?.close();
    store = null;
  });

  function setupPool() {
    const config = loadConfig({ dbPath: ":memory:", seedApiKey: "" });
    store = new GatewayStore(config);
    const pool = new AccountPool(config, store);
    return { store, pool };
  }

  it("selects by priority and lowest budget usage in smart mode and honors session stickiness", () => {
    const { store, pool } = setupPool();
    const a1 = store.createAccount({ name: "HighUsage", apiKey: "key-1", priority: 10 });
    const a2 = store.createAccount({ name: "LowUsage", apiKey: "key-2", priority: 10 });

    store.updateAccountBudget(a1.id, { vibe: { percent: 80, used: 8, total: 10, currency: "USD" } });
    store.updateAccountBudget(a2.id, { vibe: { percent: 20, used: 2, total: 10, currency: "USD" } });

    const first = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017", sessionId: "sess-A" });
    assert.equal(first.candidates[0].account.id, a2.id);
    assert.equal(first.candidates[0].bucket, "vibe");

    // Pin session to a1 and verify stickiness overrides lowest-usage for that session
    pool.pinSession("sess-A", a1.id);
    const sticky = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017", sessionId: "sess-A" });
    assert.equal(sticky.candidates[0].account.id, a1.id);
    assert.equal(sticky.candidates[0].bucket, "vibe");
  });

  it("switches automatically from Vibe Code to Studio/API when Vibe budget is exhausted", () => {
    const { store, pool } = setupPool();
    const a1 = store.createAccount({ name: "Single", apiKey: "key-1", priority: 10 });

    // Before exhaustion: vibe first, then api fallback
    store.updateAccountBudget(a1.id, {
      vibe: { percent: 40, used: 120, total: 300, currency: "USD" },
      apiMeter: { percent: 5, used: 1.5, total: 30, currency: "USD" },
    });
    const normal = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" });
    assert.deepEqual(
      normal.candidates.map((c) => `${c.account.id}:${c.bucket}`),
      [`${a1.id}:vibe`, `${a1.id}:api`],
    );

    // When Vibe reaches 100%, automatically switches directly to Studio/API bucket
    store.updateAccountBudget(a1.id, {
      vibe: { percent: 100, used: 300, total: 300, currency: "USD" },
      apiMeter: { percent: 10, used: 3, total: 30, currency: "USD" },
    });
    const switched = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" });
    assert.equal(switched.candidates.length, 1);
    assert.equal(switched.candidates[0].account.id, a1.id);
    assert.equal(switched.candidates[0].bucket, "api");
    assert.equal(pool.getPoolSummary().accounts[0].activeBucket, "api");
  });

  it("treats an account as unavailable when both budget buckets are exhausted", () => {
    const { store, pool } = setupPool();
    const account = store.createAccount({ name: "DoubleExhausted", apiKey: "key-double" });

    store.updateAccountBudget(account.id, {
      vibe: { percent: 100, used: 300, total: 300, currency: "USD" },
      apiMeter: { percent: 100, used: 30, total: 30, currency: "USD" },
    });

    const selected = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" });
    assert.deepEqual(selected.candidates, []);
    assert.equal(selected.blockedReason, "quota");
    const summary = pool.getPoolSummary();
    assert.equal(summary.accounts[0].activeBucket, "exhausted");
    assert.equal(summary.counts.healthy, 0);
    assert.equal(summary.counts.quotaExhausted, 1);
  });

  it("keeps the last exhausted budget snapshot when a quota read fails", () => {
    const { store } = setupPool();
    const account = store.createAccount({ name: "BudgetSnapshot", apiKey: "key-snapshot" });

    store.updateAccountBudget(account.id, {
      vibe: { percent: 100, used: 300, total: 300, currency: "USD" },
      apiMeter: { percent: 100, used: 30, total: 30, currency: "USD" },
      payg: true,
      vibePayg: true,
      at: Date.now() - 1_000,
    });
    store.updateAccountBudget(account.id, { budgetError: "fetch failed" });

    const preserved = store.getAccount(account.id);
    assert.equal(preserved.vibe.percent, 100);
    assert.equal(preserved.apiMeter.percent, 100);
    assert.equal(preserved.payg, true);
    assert.equal(preserved.vibePayg, true);
    assert.match(preserved.budgetError, /fetch failed/);

    store.updateAccountBudget(account.id, { vibe: null });
    assert.equal(store.getAccount(account.id).vibe, null);
  });

  it("probes double-exhausted accounts every six hours sequentially and keeps manual refresh available", async () => {
    const { store, pool } = setupPool();
    const active = store.createAccount({ name: "Active", apiKey: "key-active" });
    const exhaustedA = store.createAccount({ name: "Exhausted A", apiKey: "key-exhausted-a" });
    const exhaustedB = store.createAccount({ name: "Exhausted B", apiKey: "key-exhausted-b" });
    const exhaustedBudget = {
      vibe: { percent: 100, used: 300, total: 300, currency: "USD" },
      apiMeter: { percent: 100, used: 30, total: 30, currency: "USD" },
    };
    const oldReadAt = Date.now() - 6 * 60 * 60 * 1000 - 1;
    store.updateAccountBudget(exhaustedA.id, { ...exhaustedBudget, at: oldReadAt });
    store.updateAccountBudget(exhaustedB.id, { ...exhaustedBudget, at: oldReadAt });

    const calls = [];
    const callOptions = [];
    let activeCalls = 0;
    let maxConcurrent = 0;
    pool.refreshAccountBudget = async (accountId, options = {}) => {
      calls.push(accountId);
      callOptions.push(options);
      activeCalls += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCalls);
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeCalls -= 1;
      return store.getAccount(accountId);
    };

    const automatic = await pool.refreshAllBudgets({ exhaustedProbeStaggerMs: 0 });
    assert.deepEqual(new Set(calls), new Set([active.id, exhaustedA.id, exhaustedB.id]));
    assert.equal(calls[calls.length - 1], exhaustedB.id);
    assert.equal(maxConcurrent, 1);
    assert.equal(automatic.every((row) => row.skipped === false), true);

    store.updateAccountBudget(exhaustedA.id, { ...exhaustedBudget, at: Date.now() });
    store.updateAccountBudget(exhaustedB.id, { ...exhaustedBudget, at: Date.now() });
    calls.length = 0;
    const recent = await pool.refreshAllBudgets();
    assert.deepEqual(calls, [active.id]);
    assert.equal(recent.find((row) => row.accountId === exhaustedA.id).skipped, true);
    assert.equal(recent.find((row) => row.accountId === exhaustedB.id).skipped, true);

    calls.length = 0;
    callOptions.length = 0;
    await pool.refreshAccountBudget(exhaustedA.id, { force: true });
    assert.deepEqual(calls, [exhaustedA.id]);
    assert.equal(callOptions[0].force, true);
  });

  it("schedules per-account Studio/API fallback accounts alongside Vibe accounts across the pool", () => {
    const { store, pool } = setupPool();
    const a1 = store.createAccount({ name: "Acc1-Studio", apiKey: "key-1", priority: 1 });
    const a2 = store.createAccount({ name: "Acc2-Vibe", apiKey: "key-2", priority: 2 });

    store.updateAccountBudget(a1.id, {
      vibe: { percent: 100, used: 300, total: 300, currency: "USD" },
      apiMeter: { percent: 0, used: 0, total: 30, currency: "USD" },
    });
    store.updateAccountBudget(a2.id, {
      vibe: { percent: 30, used: 90, total: 300, currency: "USD" },
      apiMeter: { percent: 0, used: 0, total: 30, currency: "USD" },
    });

    // In smart mode, higher-priority Acc1 uses its Studio/API bucket immediately instead of idling behind Acc2's Vibe
    const selected = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" });
    assert.equal(selected.candidates[0].account.id, a1.id);
    assert.equal(selected.candidates[0].bucket, "api");
    assert.equal(selected.candidates[1].account.id, a2.id);
    assert.equal(selected.candidates[1].bucket, "vibe");
    assert.equal(selected.candidates[2].account.id, a2.id);
    assert.equal(selected.candidates[2].bucket, "api");

    // In least_busy mode with equal priority, idle Studio/API account (0% api) is chosen over busy Vibe account
    store.updateAccount(a1.id, { priority: 10 });
    store.updateAccount(a2.id, { priority: 10 });
    store.updateSettings({ routingStrategy: "least_busy", stickySession: false });
    pool.acquireAccount(a2.id);
    const leastBusy = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" });
    assert.equal(leastBusy.candidates[0].account.id, a1.id);
    assert.equal(leastBusy.candidates[0].bucket, "api");
    pool.releaseAccount(a2.id);
  });

  it("handles live 402 on Vibe bucket by allowing immediate same-account Studio/API fallback", () => {
    const { store, pool } = setupPool();
    const a1 = store.createAccount({ name: "Acc1", apiKey: "key-1" });

    const outcome = pool.recordAccountFailure(a1.id, {
      status: 402,
      bodyText: "vibe budget exhausted",
      bucket: "vibe",
    });
    assert.equal(outcome.failover, true);
    assert.equal(outcome.sameAccountBucketFailover, true);
    // Whole account is NOT locked out; only vibe bucket is cooled down
    assert.equal(store.getAccount(a1.id).cooldownUntil, 0);

    const next = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" });
    assert.equal(next.candidates.length, 1);
    assert.equal(next.candidates[0].bucket, "api");
  });

  it("rotates across accounts in round_robin mode", () => {
    const { store, pool } = setupPool();
    store.updateSettings({ routingStrategy: "round_robin", stickySession: false });
    const a1 = store.createAccount({ name: "One", apiKey: "key-1", priority: 10 });
    const a2 = store.createAccount({ name: "Two", apiKey: "key-2", priority: 10 });

    const r1 = pool.selectCandidates({ modelId: "mistral-large-4" }).candidates[0].account.id;
    const r2 = pool.selectCandidates({ modelId: "mistral-large-4" }).candidates[0].account.id;
    assert.notEqual(r1, r2);
    assert.ok([a1.id, a2.id].includes(r1));
  });

  it("prefers accounts whose live servedModels cover the requested model", () => {
    const { store, pool } = setupPool();
    const freeAcc = store.createAccount({ name: "Free", apiKey: "key-free", priority: 1 });
    const proAcc = store.createAccount({ name: "Pro", apiKey: "key-pro", priority: 10 });

    store.updateAccountServedModels(freeAcc.id, ["mistral-small-2603"]);
    store.updateAccountServedModels(proAcc.id, ["mistral-small-2603", "deepseek-v4-1-flash-1017"]);

    const selected = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" });
    assert.equal(selected.candidates[0].account.id, proAcc.id);
    assert.equal(selected.candidates[0].bucket, "vibe");
  });

  it("captures standalone Retry-After on 429 and skips cooled-down accounts", () => {
    const { store, pool } = setupPool();
    const a1 = store.createAccount({ name: "First", apiKey: "key-1", priority: 1 });
    const a2 = store.createAccount({ name: "Second", apiKey: "key-2", priority: 2 });

    // Standalone Retry-After with NO ratelimit-* headers
    const outcome = pool.recordAccountFailure(a1.id, {
      status: 429,
      headers: { "retry-after": "120" },
      bodyText: "rate limited",
      bucket: "vibe",
    });
    assert.equal(outcome.failover, true);
    assert.equal(outcome.sameAccountBucketFailover, false);
    assert.ok(outcome.cooldownUntil > Date.now() + 60_000);

    const next = pool.selectCandidates({ modelId: "mistral-large-4" });
    assert.ok(next.candidates.every((c) => c.account.id === a2.id));
  });

  it("captures minute RPM and TPM headers returned by the upstream", () => {
    const { store, pool } = setupPool();
    const account = store.createAccount({ name: "Minute Limits", apiKey: "key-minute" });

    pool.captureLimits(account.id, {
      "x-ratelimit-limit-req-minute": "1333",
      "x-ratelimit-remaining-req-minute": "1264",
      "x-ratelimit-limit-tokens-minute": "10000000",
      "x-ratelimit-remaining-tokens-minute": "9975000",
      "x-ratelimit-tokens-query-cost": "13",
    });

    const limits = pool.getAccountLimits(account.id);
    assert.equal(limits.rpm.limit, 1333);
    assert.equal(limits.rpm.remaining, 1264);
    assert.equal(limits.tpm.limit, 10_000_000);
    assert.equal(limits.tpm.remaining, 9_975_000);
    assert.equal(limits.status, 200);
  });

  it("clears stale account errors and cooldown after a successful request", () => {
    const { store, pool } = setupPool();
    const account = store.createAccount({ name: "Recovering", apiKey: "key-recovering" });

    pool.recordAccountFailure(account.id, {
      status: 429,
      headers: { "retry-after": "60" },
      bodyText: '{"message":"Not enough capacity available for this request"}',
      bucket: "vibe",
    });

    const failed = store.getAccount(account.id);
    assert.equal(failed.cooldownReason, "429 RATE_LIMIT");
    assert.ok(failed.cooldownUntil > Date.now());
    assert.match(failed.lastError, /Not enough capacity/);

    pool.recordAccountSuccess(account.id);

    const recovered = store.getAccount(account.id);
    assert.equal(recovered.cooldownUntil, 0);
    assert.equal(recovered.cooldownReason, "");
    assert.equal(recovered.lastError, "");
  });

  it("does not globally cool down an account on 403 tier_not_allowed or 400 client error", () => {
    const { store, pool } = setupPool();
    const a1 = store.createAccount({ name: "Acc1", apiKey: "key-1" });

    const tierOutcome = pool.recordAccountFailure(a1.id, {
      status: 403,
      bodyText: '{"type":"tier_not_allowed","code":"1910"}',
    });
    assert.equal(tierOutcome.failover, true);
    assert.equal(tierOutcome.sameAccountBucketFailover, false);
    assert.equal(tierOutcome.cooldownUntil, 0);
    assert.equal(store.getAccount(a1.id).cooldownUntil, 0);

    const badReqOutcome = pool.recordAccountFailure(a1.id, {
      status: 400,
      bodyText: "invalid args",
    });
    assert.equal(badReqOutcome.failover, false);
    assert.equal(store.getAccount(a1.id).cooldownUntil, 0);
  });

  it("never globally locks out a sole account on transient transport or 5xx errors", () => {
    const { store, pool } = setupPool();
    const sole = store.createAccount({ name: "Sole", apiKey: "key-sole" });

    for (let i = 0; i < 5; i += 1) {
      const outcome = pool.recordAccountFailure(sole.id, {
        status: 0,
        transportError: "fetch failed (UND_ERR_HEADERS_TIMEOUT)",
      });
      assert.equal(outcome.failover, true);
      assert.equal(outcome.cooldownUntil, 0);
    }
    assert.equal(store.getAccount(sole.id).cooldownUntil, 0);
    const next = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" });
    assert.ok(next.candidates.length > 0);
    assert.equal(next.candidates[0].account.id, sole.id);
  });

  it("cools down one account in a multi-account pool only after 3 consecutive transient failures", () => {
    const { store, pool } = setupPool();
    const a1 = store.createAccount({ name: "Acc1", apiKey: "key-1", priority: 1 });
    const a2 = store.createAccount({ name: "Acc2", apiKey: "key-2", priority: 2 });

    // 1st and 2nd transient errors fail over for that request without locking out a1
    assert.equal(pool.recordAccountFailure(a1.id, { status: 0, transportError: "fetch failed" }).cooldownUntil, 0);
    assert.equal(pool.recordAccountFailure(a1.id, { status: 502, bodyText: "bad gateway" }).cooldownUntil, 0);

    // A single success resets the streak
    pool.recordAccountSuccess(a1.id);
    assert.equal(pool.recordAccountFailure(a1.id, { status: 0, transportError: "fetch failed" }).cooldownUntil, 0);
    assert.equal(pool.recordAccountFailure(a1.id, { status: 0, transportError: "fetch failed" }).cooldownUntil, 0);
    // 3rd consecutive transient failure cools down a1 briefly (15s) so traffic shifts to a2
    const third = pool.recordAccountFailure(a1.id, { status: 503, bodyText: "unavailable" });
    assert.ok(third.cooldownUntil > Date.now());
    const next = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" });
    assert.ok(next.candidates.every((c) => c.account.id === a2.id));
  });

  it("ignores Retry-After header on non-429 Cloudflare/origin 520 errors", () => {
    const { store, pool } = setupPool();
    const sole = store.createAccount({ name: "Sole", apiKey: "key-sole" });

    pool.captureLimits(sole.id, { "retry-after": "60" }, 520);
    const outcome = pool.recordAccountFailure(sole.id, {
      status: 520,
      headers: { "retry-after": "60" },
      bodyText: "<html><title>mistral.ai | 520: Web server is returning an unknown error</title></html>",
    });
    assert.equal(outcome.cooldownUntil, 0);
    assert.equal(store.getAccount(sole.id).cooldownUntil, 0);
    const next = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" });
    assert.ok(next.candidates.length > 0);
    assert.equal(next.candidates[0].account.id, sole.id);
  });

  it("routes by lowest inFlight in least_busy mode and overflows sticky sessions past maxConcurrentPerAccount", () => {
    const { store, pool } = setupPool();
    store.updateSettings({ routingStrategy: "least_busy", stickySession: true, maxConcurrentPerAccount: 2 });
    const a1 = store.createAccount({ name: "Acc1", apiKey: "key-1", priority: 10 });
    const a2 = store.createAccount({ name: "Acc2", apiKey: "key-2", priority: 10 });

    pool.acquireAccount(a1.id);
    pool.acquireAccount(a1.id); // a1 at soft cap (2)
    pool.acquireAccount(a2.id); // a2 below cap (1)

    const summary = pool.getPoolSummary();
    assert.equal(summary.counts.inFlight, 3);
    assert.equal(summary.accounts.find((a) => a.id === a1.id).inFlight, 2);
    assert.equal(summary.accounts.find((a) => a.id === a2.id).inFlight, 1);

    // Unpinned session goes to least-busy account (a2)
    const fresh = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017", sessionId: "sess-new" });
    assert.equal(fresh.candidates[0].account.id, a2.id);

    // Sticky session pinned to a1 overflows to a2 because a1 hit soft cap (2) while a2 has room (1 < 2)
    pool.pinSession("sess-hot", a1.id);
    const overflow = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017", sessionId: "sess-hot" });
    assert.equal(overflow.candidates[0].account.id, a2.id);

    // Once a1 drops below soft cap (1 < 2), sticky session stays pinned to a1 for prompt cache hits
    pool.releaseAccount(a1.id);
    const stickyBack = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017", sessionId: "sess-hot" });
    assert.equal(stickyBack.candidates[0].account.id, a1.id);

    // Even when ALL accounts exceed maxConcurrentPerAccount (e.g. a1=5, a2=2, softCap=2),
    // sticky session MUST still overflow to the less-busy account (a2) instead of locking onto a1!
    for (let i = 0; i < 4; i += 1) pool.acquireAccount(a1.id); // a1=5
    pool.acquireAccount(a2.id); // a2=2 (also >= softCap)
    const highLoadOverflow = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017", sessionId: "sess-hot" });
    assert.equal(highLoadOverflow.candidates[0].account.id, a2.id);

    // When all accounts are over cap AND tied at the exact same inFlight (a1=2, a2=2), sticky session stays on a1
    for (let i = 0; i < 3; i += 1) pool.releaseAccount(a1.id); // a1=2, a2=2
    const tiedOverCap = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017", sessionId: "sess-hot" });
    assert.equal(tiedOverCap.candidates[0].account.id, a1.id);

    // Equal-inFlight accounts in least_busy mode rotate via rrCursor even with different budget usage %
    store.updateAccountBudget(a1.id, { vibe: { percent: 12.14, used: 36.42, total: 300, currency: "USD" } });
    store.updateAccountBudget(a2.id, { vibe: { percent: 15.87, used: 47.61, total: 300, currency: "USD" } });
    const pick1 = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" }).candidates[0].account.id;
    const pick2 = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" }).candidates[0].account.id;
    assert.notEqual(pick1, pick2);

    // Clean up in-flight counters
    pool.releaseAccount(a1.id);
    pool.releaseAccount(a1.id);
    pool.releaseAccount(a2.id);
    pool.releaseAccount(a2.id);
    assert.equal(pool.getTotalInFlight(), 0);
  });

  it("prunes expired and excessive request_logs rows cleanly", () => {
    const { store } = setupPool();
    const now = Date.now();
    const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;
    store.recordRequest({ createdAt: tenDaysAgo, model: "deepseek-v4-1-flash-1017", status: 200, latencyMs: 100 });
    store.recordRequest({ createdAt: tenDaysAgo + 1000, model: "deepseek-v4-1-flash-1017", status: 200, latencyMs: 100 });
    for (let i = 0; i < 5; i += 1) {
      store.recordRequest({ createdAt: now - (5 - i) * 1000, model: "deepseek-v4-1-flash-1017", status: 200, latencyMs: 100 });
    }

    const deletedByAge = store.pruneRequestLogs({ retentionDays: 7, maxRows: 1000 });
    assert.equal(deletedByAge, 2);
    assert.equal(store.getUsageSummary().totals.requests, 5);

    const deletedByCap = store.pruneRequestLogs({ retentionDays: 7, maxRows: 3 });
    assert.equal(deletedByCap, 2);
    // Raw request_logs is capped to 3 rows, while usage_hourly preserves 7d aggregate totals
    assert.equal(store.getRecentRequests().total, 3);
    assert.equal(store.getUsageSummary().totals.requests, 5);
  });

  it("backfills usage_hourly and usage_sessions from legacy request_logs on upgrade", () => {
    const { store } = setupPool();
    const now = Date.now();
    // Simulate a legacy DB that has request_logs rows but no rollup migration marker yet
    store.db.exec("DELETE FROM usage_hourly; DELETE FROM usage_sessions; DELETE FROM settings WHERE key = 'usage_rollups_v1';");
    store.db
      .prepare(
        `INSERT INTO request_logs (
          created_at, session_id, account_id, account_name, proxy_key_id,
          model, stream, status, latency_ms, first_token_ms,
          input_tokens, cache_read_tokens, output_tokens, total_tokens,
          cost_usd, unpriced_tokens, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(now, "legacy-sess", "acc_legacy", "LegacyAcc", "key_legacy", "deepseek-v4-1-flash-1017", 1, 200, 250, 80, 600, 400, 100, 1100, 0.05, 0, "");

    store.migrate();
    const summary = store.getUsageSummary({ sinceMs: now - 3_600_000 });
    assert.equal(summary.totals.requests, 1);
    assert.equal(summary.totals.cacheReadTokens, 400);
    assert.equal(summary.byModel[0].model, "deepseek-v4-1-flash-1017");
    const sess = store.getSessionCost("legacy-sess");
    assert.equal(sess.requests, 1);
    assert.deepEqual(sess.models, ["deepseek-v4-1-flash-1017"]);
  });

  it("preserves hourly usage analytics when logErrorsOnly is enabled", () => {
    const config = loadConfig({ dbPath: ":memory:", seedApiKey: "", logErrorsOnly: true });
    store = new GatewayStore(config);
    store.recordRequest({
      model: "deepseek-v4-1-flash-1017",
      status: 200,
      latencyMs: 120,
      inputTokens: 500,
      outputTokens: 100,
      totalTokens: 600,
      costUsd: 0.002,
    });
    store.recordRequest({
      model: "deepseek-v4-1-flash-1017",
      status: 502,
      latencyMs: 40,
      error: "bad gateway",
    });

    assert.equal(store.getUsageTotals().totals.requests, 2);
    assert.equal(store.getUsageTotals().totals.successRequests, 1);
    assert.equal(store.getUsageTotals().totals.errorRequests, 1);
    // Raw request_logs only persisted the error row
    assert.equal(store.getRecentRequests().total, 1);
    assert.equal(store.getRecentRequests().items[0].status, 502);
  });

  it("reports token usage and estimated cost for every gateway API key", () => {
    const { store } = setupPool();
    const usedKey = store.createProxyKey({ name: "Cursor 个人" }).record;
    const unusedKey = store.createProxyKey({ name: "备用客户端" }).record;

    store.recordRequest({
      proxyKeyId: usedKey.id,
      model: "deepseek-v4-1-flash-1017",
      status: 200,
      latencyMs: 120,
      inputTokens: 700,
      cacheReadTokens: 300,
      outputTokens: 200,
      totalTokens: 1200,
      costUsd: 0.0123,
    });

    const summary = store.getUsageSummary();
    const used = summary.byApiKey.find((row) => row.keyId === usedKey.id);
    const unused = summary.byApiKey.find((row) => row.keyId === unusedKey.id);

    assert.ok(used);
    assert.equal(used.name, "Cursor 个人");
    assert.equal(used.requests, 1);
    assert.equal(used.inputTokens, 700);
    assert.equal(used.cacheReadTokens, 300);
    assert.equal(used.outputTokens, 200);
    assert.equal(used.totalTokens, 1200);
    assert.equal(used.cacheHitRate, 0.3);
    assert.equal(used.costUsd, 0.0123);
    assert.ok(used.lastAt > 0);

    assert.ok(unused);
    assert.equal(unused.name, "备用客户端");
    assert.equal(unused.requests, 0);
    assert.equal(unused.totalTokens, 0);
    assert.equal(unused.costUsd, 0);
  });

  it("returns lightweight usage totals and paginated recent request logs", () => {
    const { store } = setupPool();
    const now = Date.now();
    for (let i = 0; i < 12; i += 1) {
      store.recordRequest({
        createdAt: now - i * 1000,
        model: "deepseek-v4-1-flash-1017",
        status: 200,
        latencyMs: 100 + i,
        firstTokenMs: 50 + i,
        inputTokens: 700,
        cacheReadTokens: 300,
        totalTokens: 1000,
      });
    }

    const totals = store.getUsageTotals();
    assert.equal(totals.totals.requests, 12);
    assert.equal(totals.totals.totalTokens, 12_000);
    assert.equal(totals.totals.cacheHitRate, 0.3);

    const firstPage = store.getRecentRequests({ page: 1, pageSize: 10 });
    assert.equal(firstPage.total, 12);
    assert.equal(firstPage.items.length, 10);
    assert.equal(firstPage.totalPages, 2);
    assert.equal(firstPage.hasPrev, false);
    assert.equal(firstPage.hasNext, true);
    assert.equal(firstPage.items[0].cacheHitRate, 0.3);
    assert.equal(firstPage.items[0].firstTokenMs, 50);

    const secondPage = store.getRecentRequests({ page: 2, pageSize: 10 });
    assert.equal(secondPage.items.length, 2);
    assert.equal(secondPage.page, 2);
    assert.equal(secondPage.hasPrev, true);
    assert.equal(secondPage.hasNext, false);
  });

  it("skips dual-exhausted accounts during refreshAllBudgets unless past reset or PAYG", async () => {
    const { store, pool } = setupPool();
    const futureReset = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const pastReset = new Date(Date.now() - 60_000).toISOString();

    const bothExhausted = store.createAccount({ name: "BothExhausted", apiKey: "k-both" });
    const vibeOnlyExhausted = store.createAccount({ name: "VibeOnlyExhausted", apiKey: "k-vibe" });
    const activeNormal = store.createAccount({ name: "ActiveNormal", apiKey: "k-active" });
    const paygExhausted = store.createAccount({ name: "PaygExhausted", apiKey: "k-payg" });
    const pastResetExhausted = store.createAccount({ name: "PastResetExhausted", apiKey: "k-reset" });
    const neverFetched = store.createAccount({ name: "NeverFetched", apiKey: "k-new" });
    const disabledAcc = store.createAccount({ name: "DisabledAcc", apiKey: "k-disabled", enabled: false });

    store.updateAccountBudget(bothExhausted.id, {
      at: Date.now(),
      vibe: { percent: 100, used: 300, total: 300, currency: "USD", resetAt: futureReset },
      apiMeter: { percent: 100, used: 30, total: 30, currency: "USD", resetAt: futureReset },
    });
    store.updateAccountBudget(vibeOnlyExhausted.id, {
      at: Date.now(),
      vibe: { percent: 100, used: 300, total: 300, currency: "USD", resetAt: futureReset },
      apiMeter: { percent: 25, used: 7.5, total: 30, currency: "USD", resetAt: futureReset },
    });
    store.updateAccountBudget(activeNormal.id, {
      at: Date.now(),
      vibe: { percent: 40, used: 120, total: 300, currency: "USD", resetAt: futureReset },
      apiMeter: { percent: 0, used: 0, total: 30, currency: "USD", resetAt: futureReset },
    });
    store.updateAccountBudget(paygExhausted.id, {
      at: Date.now(),
      payg: true,
      vibe: { percent: 100, used: 300, total: 300, currency: "USD", resetAt: futureReset },
      apiMeter: { percent: 100, used: 30, total: 30, currency: "USD", resetAt: futureReset },
    });
    store.updateAccountBudget(pastResetExhausted.id, {
      at: Date.now() - 120_000,
      vibe: { percent: 100, used: 300, total: 300, currency: "USD", resetAt: pastReset },
      apiMeter: { percent: 100, used: 30, total: 30, currency: "USD", resetAt: futureReset },
    });

    const refreshedIds = [];
    pool.refreshAccountBudget = async (id) => {
      refreshedIds.push(id);
      return store.getAccount(id);
    };

    const results = await pool.refreshAllBudgets();
    assert.equal(refreshedIds.includes(bothExhausted.id), false);
    assert.equal(refreshedIds.includes(disabledAcc.id), false);
    assert.deepEqual(
      new Set(refreshedIds),
      new Set([vibeOnlyExhausted.id, activeNormal.id, paygExhausted.id, pastResetExhausted.id, neverFetched.id]),
    );

    const skippedRow = results.find((r) => r.accountId === bothExhausted.id);
    assert.equal(skippedRow?.ok, true);
    assert.equal(skippedRow?.skipped, true);
    assert.equal(skippedRow?.reason, "both_budgets_exhausted");
    assert.equal(results.filter((r) => !r.skipped).length, 5);

    // Explicit includeExhausted override still refreshes dual-exhausted accounts
    refreshedIds.length = 0;
    await pool.refreshAllBudgets({ includeExhausted: true, exhaustedProbeStaggerMs: 0 });
    assert.equal(refreshedIds.includes(bothExhausted.id), true);

    // Pool summary must NOT count dual-exhausted accounts as healthy/available
    const summary = pool.getPoolSummary();
    assert.equal(summary.counts.total, 7);
    assert.equal(summary.counts.enabled, 6);
    assert.equal(summary.counts.quotaExhausted, 2); // bothExhausted + pastResetExhausted (snapshot still 100% until refreshed)
    assert.equal(summary.counts.healthy, 4); // vibeOnlyExhausted + activeNormal + paygExhausted + neverFetched
    assert.equal(summary.counts.coolingDown, 0);
  });

  it("assigns and permanently pins one fixed outbound IP per account across pool growth", async () => {
    const { closeHttpClient, getUpstreamDispatcher, upstreamFetch } = await import("../src/http-client.js");
    const http = await import("node:http");

    const ips = ["198.2.222.214", "198.2.210.178", "198.2.210.188"];
    const config = loadConfig({ dbPath: ":memory:", seedApiKey: "", outboundIps: ips });
    store = new GatewayStore(config);

    // 6 new accounts auto-balance 2 / 2 / 2 across the 3 outbound IPs
    const created = [];
    for (let i = 1; i <= 6; i += 1) {
      created.push(store.createAccount({ name: `Acc-${i}`, apiKey: `key-${i}` }));
    }
    const counts = new Map(ips.map((ip) => [ip, 0]));
    for (const acc of created) {
      assert.ok(ips.includes(acc.outboundIp), `expected assigned IP for ${acc.name}`);
      counts.set(acc.outboundIp, (counts.get(acc.outboundIp) || 0) + 1);
    }
    assert.deepEqual([...counts.values()], [2, 2, 2]);

    // Adding a 4th IP later must NEVER reassign existing accounts' pinned IPs; only new accounts use it
    const originalIps = new Map(created.map((acc) => [acc.id, acc.outboundIp]));
    config.outboundIps = [...ips, "198.2.210.189"];
    assert.equal(store.ensureAccountOutboundIps(), 0);
    for (const acc of created) {
      assert.equal(store.getAccount(acc.id).outboundIp, originalIps.get(acc.id));
    }
    const seventh = store.createAccount({ name: "Acc-7", apiKey: "key-7" });
    assert.equal(seventh.outboundIp, "198.2.210.189");

    // Per-IP dispatchers are cached separately and localAddress binding works cleanly
    const d1 = getUpstreamDispatcher("127.0.0.1");
    const d2 = getUpstreamDispatcher("127.0.0.1");
    const dDefault = getUpstreamDispatcher("");
    assert.equal(d1, d2);
    assert.notEqual(d1, dDefault);

    const server = http.createServer((req, res) => res.end(req.socket.remoteAddress || ""));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address();
      const resp = await upstreamFetch(`http://127.0.0.1:${addr.port}/`, { localAddress: "127.0.0.1" });
      assert.equal(await resp.text(), "127.0.0.1");
      // Binding an unassigned non-local IP must fail strictly rather than silently falling back
      await assert.rejects(
        () => upstreamFetch(`http://127.0.0.1:${addr.port}/`, { localAddress: "192.0.2.1" }),
        (err) => err?.cause?.code === "EADDRNOTAVAIL" || err?.code === "EADDRNOTAVAIL",
      );
    } finally {
      await closeHttpClient();
      server.close();
    }
  });

  it("demotes poison-pill accounts in smart mode, blocks 403 tier_not_allowed per model, syncs transient streaks, and bounds regular budget refresh concurrency", async () => {
    const { store, pool } = setupPool();
    store.updateSettings({ routingStrategy: "smart", stickySession: false });
    const a1 = store.createAccount({ name: "PoisonAcc", apiKey: "key-1", priority: 10 });
    const a2 = store.createAccount({ name: "HealthyAcc", apiKey: "key-2", priority: 10 });
    const a3 = store.createAccount({ name: "ZeroStudioAcc", apiKey: "key-3", priority: 10 });

    store.updateAccountBudget(a1.id, { vibe: { percent: 0, used: 0, total: 300, currency: "USD" } });
    store.updateAccountBudget(a2.id, { vibe: { percent: 40, used: 120, total: 300, currency: "USD" } });
    // Vibe exhausted + zero Studio allocation (total: 0) -> must be treated as api-exhausted
    store.updateAccountBudget(a3.id, {
      vibe: { percent: 100, used: 300, total: 300, currency: "USD" },
      apiMeter: { percent: 0, used: 0, total: 0, currency: "USD" },
    });

    // Zero-Studio account is skipped completely once Vibe is exhausted
    const initial = pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" });
    assert.equal(initial.candidates.some((c) => c.account.id === a3.id), false);
    assert.equal(initial.candidates[0].account.id, a1.id);

    // In smart mode, acquiring a1 shifts next concurrent request to idle a2 instead of hammering a1
    pool.acquireAccount(a1.id);
    assert.equal(pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" }).candidates[0].account.id, a2.id);
    pool.releaseAccount(a1.id);

    // One transient failure immediately demotes a1 behind clean a2 even though a1 has 0% usage!
    pool.recordAccountFailure(a1.id, { status: 0, transportError: "first-token timeout" });
    assert.equal(pool.selectCandidates({ modelId: "deepseek-v4-1-flash-1017" }).candidates[0].account.id, a2.id);

    // Remote transient failures across workers accumulate to trigger global cooldown on 3rd strike
    pool.applyRemoteTransientFailure(a1.id, { reason: "TRANSPORT", detail: "timeout-2", triggerCooldown: true });
    assert.equal(store.getAccount(a1.id).cooldownUntil, 0);
    const cd = pool.applyRemoteTransientFailure(a1.id, { reason: "TRANSPORT", detail: "timeout-3", triggerCooldown: true });
    assert.ok(cd > Date.now());
    assert.ok(store.getAccount(a1.id).cooldownUntil > Date.now());
    pool.recordAccountSuccess(a1.id);

    // 403 tier_not_allowed blocks ONLY (a1, blocked-model) without locking a1 out of other models
    const tierOutcome = pool.recordAccountFailure(a1.id, {
      status: 403,
      bodyText: '{"type":"tier_not_allowed","code":"1910"}',
      modelId: "pro-only-model",
    });
    assert.equal(tierOutcome.cooldownUntil, 0);
    assert.equal(pool.selectCandidates({ modelId: "pro-only-model" }).candidates.some((c) => c.account.id === a1.id), false);
    assert.equal(pool.selectCandidates({ modelId: "other-model" }).candidates[0].account.id, a1.id);

    // 402 on vibe bucket when api bucket is already snapshot-exhausted must NOT attempt same-account api fallback
    store.updateAccountBudget(a2.id, {
      vibe: { percent: 50, used: 150, total: 300, currency: "USD" },
      apiMeter: { percent: 100, used: 30, total: 30, currency: "USD" },
    });
    const out402 = pool.recordAccountFailure(a2.id, { status: 402, bodyText: "vibe exhausted", bucket: "vibe" });
    assert.equal(out402.sameAccountBucketFailover, false);
    assert.ok(store.getAccount(a2.id).cooldownUntil > Date.now());
    store.clearAccountCooldown(a2.id);

    // Bounded concurrency for refreshAllBudgets regular accounts
    for (let i = 0; i < 6; i += 1) {
      const extra = store.createAccount({ name: `Conc-${i}`, apiKey: `key-c-${i}` });
      store.updateAccountBudget(extra.id, { vibe: { percent: 10, used: 30, total: 300, currency: "USD" } });
    }
    let active = 0;
    let peak = 0;
    pool.refreshAccountBudget = async (id) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return store.getAccount(id);
    };
    await pool.refreshAllBudgets({ regularConcurrency: 2, exhaustedProbeStaggerMs: 0 });
    assert.equal(peak, 2);
  });

  it("reassigns stale removed outbound IPs, isolates billing headers from chat cooldowns, and avoids 429 capacity avalanches", async () => {
    const { resolveAccountOutboundIp } = await import("../src/http-client.js");
    const http = await import("node:http");

    // 1. Removing a bad IP from config.outboundIps reassigns ONLY accounts pinned to the removed IP
    const config = loadConfig({
      dbPath: ":memory:",
      seedApiKey: "",
      outboundIps: ["198.2.222.214", "198.2.210.178", "198.2.210.188"],
    });
    store = new GatewayStore(config);
    const pool = new AccountPool(config, store);
    const accs = [
      store.createAccount({ name: "IP-1", apiKey: "k-1" }),
      store.createAccount({ name: "IP-2", apiKey: "k-2" }),
      store.createAccount({ name: "IP-3", apiKey: "k-3" }),
    ];
    const removedIp = accs[1].outboundIp;
    const keptIp0 = accs[0].outboundIp;
    const keptIp2 = accs[2].outboundIp;

    config.outboundIps = config.outboundIps.filter((ip) => ip !== removedIp);
    // Before migration runs, resolveAccountOutboundIp must already reject stale removed IP
    assert.equal(resolveAccountOutboundIp({ outboundIp: removedIp }, config), "");
    assert.equal(resolveAccountOutboundIp({ outboundIp: keptIp0 }, config), keptIp0);
    assert.equal(resolveAccountOutboundIp({ outboundIp: keptIp0 }, { outboundIps: [] }), "");

    assert.equal(store.ensureAccountOutboundIps(), 1);
    assert.equal(store.getAccount(accs[0].id).outboundIp, keptIp0);
    assert.equal(store.getAccount(accs[2].id).outboundIp, keptIp2);
    assert.notEqual(store.getAccount(accs[1].id).outboundIp, removedIp);
    assert.ok(config.outboundIps.includes(store.getAccount(accs[1].id).outboundIp));

    // 2. Billing / models management endpoints returning ratelimit-remaining: 0 must NOT cool down chat accounts
    const mgmtServer = http.createServer((req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "x-ratelimit-limit-req-minute": "10",
        "x-ratelimit-remaining-req-minute": "0",
        "retry-after": "60",
      });
      if (req.url === "/v1/billing/subscription") {
        res.end(JSON.stringify({ plan_name: "Vibe Pro" }));
      } else if (req.url === "/v1/billing/budget") {
        res.end(JSON.stringify({ vibe_budget: { usage_percentage: 10, initial_budget: 300, currency: "USD" } }));
      } else {
        res.end(JSON.stringify({ data: [{ id: "deepseek-v4-1-flash-1017", capabilities: { completion_chat: true } }] }));
      }
    });
    await new Promise((resolve) => mgmtServer.listen(0, "127.0.0.1", resolve));
    const mgmtBase = `http://127.0.0.1:${mgmtServer.address().port}/v1`;
    try {
      const mgmtAcc = store.createAccount({ name: "MgmtTest", apiKey: "k-mgmt", baseURL: mgmtBase });
      config.outboundIps = [];
      await pool.refreshAccountBudget(mgmtAcc.id);
      await pool.discoverAccountModels(mgmtAcc.id);
      assert.equal(pool.getAccountLimits(mgmtAcc.id), null);
      assert.equal(store.getAccount(mgmtAcc.id).cooldownUntil, 0);
    } finally {
      mgmtServer.close();
    }

    // 3. Upstream cluster capacity 429 when account's own RPM quota is healthy fails over without global ban
    const capOutcome = pool.recordAccountFailure(accs[0].id, {
      status: 429,
      headers: {
        "x-ratelimit-limit-req-minute": "1333",
        "x-ratelimit-remaining-req-minute": "1250",
        "retry-after": "30",
      },
      bodyText: '{"message":"Not enough capacity available for this request"}',
      bucket: "vibe",
    });
    assert.equal(capOutcome.failover, true);
    assert.equal(capOutcome.cooldownUntil, 0);
    assert.equal(capOutcome.reason, "429 CAPACITY_CONGESTION");
    assert.equal(store.getAccount(accs[0].id).cooldownUntil, 0);

    // Whereas true per-account RPM exhaustion (remaining=0) still cools down the account
    const realRlOutcome = pool.recordAccountFailure(accs[0].id, {
      status: 429,
      headers: {
        "x-ratelimit-limit-req-minute": "1333",
        "x-ratelimit-remaining-req-minute": "0",
        "retry-after": "30",
      },
      bodyText: '{"message":"Not enough capacity available for this request"}',
      bucket: "vibe",
    });
    assert.equal(realRlOutcome.failover, true);
    assert.ok(realRlOutcome.cooldownUntil > Date.now());
  });

  it("force-refreshes budget after 402 exhaustion and reports dual-100% accounts as quotaExhausted instead of coolingDown", async () => {
    const http = await import("node:http");
    let budgetReads = 0;
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/v1/billing/subscription") {
        res.end(JSON.stringify({ plan_name: "INDIVIDUAL", payg_enabled: false, vibe_payg_enabled: false }));
        return;
      }
      if (req.url === "/v1/billing/budget") {
        budgetReads += 1;
        res.end(
          JSON.stringify({
            vibe_budget: { usage_percentage: 100, initial_budget: 300, currency: "USD", reset_at: "2027-01-01T00:00:00Z" },
            api_budget: { usage_percentage: 100, initial_budget: 30, currency: "USD", reset_at: "2027-01-01T00:00:00Z" },
          }),
        );
        return;
      }
      res.end("{}");
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const baseURL = `http://127.0.0.1:${srv.address().port}/v1`;

    try {
      const { store, pool } = setupPool();
      const acc = store.createAccount({ name: "AlmostDone", apiKey: "k-almost", baseURL });
      store.updateAccountBudget(acc.id, {
        at: Date.now(),
        vibe: { percent: 100, used: 300, total: 300, currency: "USD", resetAt: "2027-01-01T00:00:00Z" },
        apiMeter: { percent: 99.2, used: 29.75, total: 30, currency: "USD", resetAt: "2027-01-01T00:00:00Z" },
      });

      // Live 402 on api bucket must trigger a forced budget read instead of skipping due to bucketCooldown
      const out = pool.recordAccountFailure(acc.id, {
        status: 402,
        bodyText: '{"object":"error","message":"API budget exhausted.","code":"2303"}',
        bucket: "api",
      });
      assert.equal(out.sameAccountBucketFailover, false);

      // Wait for the background force-refresh triggered by 402 to finish
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(budgetReads, 1);

      const refreshed = store.getAccount(acc.id);
      assert.equal(refreshed.apiMeter.percent, 100);
      assert.equal(refreshed.cooldownUntil, 0);
      assert.equal(refreshed.cooldownReason, "");

      // Even if a leftover 402 cooldown_until exists alongside dual-100% snapshots, summary reports quotaExhausted
      store.setAccountCooldown(acc.id, {
        until: Date.now() + 60_000,
        reason: "402 QUOTA_EXCEEDED",
        lastError: "stale 402",
      });
      const summary = pool.getPoolSummary();
      assert.equal(summary.counts.quotaExhausted, 1);
      assert.equal(summary.counts.coolingDown, 0);
      assert.equal(summary.accounts[0].snapshotExhausted, true);
    } finally {
      srv.close();
    }
  });
});
