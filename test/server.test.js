import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createGatewayApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

/**
 * Full end-to-end integration test:
 * - Real SQLite persistence in a temp directory
 * - Mock Mistral API + Mock Mistral Console PKCE server
 * - Verifies admin auth, PKCE flow, account CRUD, budget/model sync,
 *   proxy API keys, OpenAI non-stream & stream chat, automatic 429 failover,
 *   and SQLite usage/session-cost recording.
 */
describe("Mistral Vibe Gateway end-to-end server", () => {
  let tmpDir;
  let mockServer;
  let mockBase;
  let app;
  let appBase;
  const ADMIN_TOKEN = "test-admin-secret-123";

  let mockState = {
    rateLimitKey: "vibe-key-1",
    stallStreamKey: "",
    stallNonStreamKey: "",
    empty200StreamKey: "",
    slowStreamKey: "",
    slowStreamDelayMs: 600,
    exhaustVibe: false,
    chatHits: [],
    pkceApproved: false,
  };

  before(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "mvg-e2e-"));

    // Start mock upstream Mistral API + Console PKCE server
    mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const jsonBody = rawBody ? JSON.parse(rawBody) : {};

      // Mock PKCE Console endpoints
      if (url.pathname === "/api/vibe/sign-in" && req.method === "POST") {
        assert.equal(jsonBody.code_challenge_method, "S256");
        assert.ok(typeof jsonBody.code_challenge === "string" && jsonBody.code_challenge.length > 20);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            process_id: "proc_e2e_1",
            sign_in_url: `${mockBase}/approve/proc_e2e_1`,
            poll_url: `${mockBase}/api/vibe/sign-in/proc_e2e_1/poll`,
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          }),
        );
        return;
      }

      if (url.pathname === "/api/vibe/sign-in/proc_e2e_1/poll") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            mockState.pkceApproved
              ? { status: "completed", exchange_token: "exch_tok_123" }
              : { status: "pending" },
          ),
        );
        return;
      }

      if (url.pathname === "/api/vibe/sign-in/proc_e2e_1/exchange" && req.method === "POST") {
        assert.equal(jsonBody.exchange_token, "exch_tok_123");
        assert.ok(typeof jsonBody.code_verifier === "string" && jsonBody.code_verifier.length > 20);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ api_key: "vibe-key-pkce-minted" }));
        return;
      }

      // Mock Mistral Billing endpoints
      if (url.pathname === "/v1/billing/subscription") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ plan_name: "Vibe Pro", payg_enabled: false, vibe_payg_enabled: false }));
        return;
      }

      if (url.pathname === "/v1/billing/budget") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            vibe_budget: { usage_percentage: 25.5, initial_budget: 20, currency: "USD", reset_at: "2027-01-01T00:00:00Z" },
            api_budget: { usage_percentage: 5.0, initial_budget: 10, currency: "USD", reset_at: "2027-01-01T00:00:00Z" },
          }),
        );
        return;
      }

      // Mock /v1/models
      if (url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "deepseek-v4-1-flash-1017", capabilities: { completion_chat: true, vision: true, reasoning: true } },
              { id: "mistral-brand-new-2612", name: "Mistral Brand New", max_context_length: 131072, capabilities: { completion_chat: true, vision: false } },
              { id: "mistral-embed", capabilities: { completion_chat: false } },
            ],
          }),
        );
        return;
      }

      // Mock /v1/chat/completions
      if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        const auth = String(req.headers.authorization || "");
        const key = auth.replace(/^Bearer\s+/i, "");
        mockState.chatHits.push({ key, body: jsonBody, headers: req.headers });

        // Force 429 on first key to verify automatic multi-account failover
        if (key === mockState.rateLimitKey) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "120" });
          res.end(JSON.stringify({ error: { message: "Rate limit exceeded on account 1" } }));
          return;
        }

        // Simulate a streaming account that sends HTTP 200 + an empty leading role chunk, then hangs before token #1
        if (mockState.stallStreamKey && key === mockState.stallStreamKey && jsonBody.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.flushHeaders();
          res.write(
            'data: {"id":"chatcmpl-stall","object":"chat.completion.chunk","model":"deepseek-v4-1-flash-1017","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n',
          );
          const timer = setTimeout(() => {
            if (!res.writableEnded) res.end();
          }, 15_000);
          timer.unref?.();
          res.on("close", () => clearTimeout(timer));
          return;
        }

        // Simulate a streaming account that delays meaningful output (for hedged race testing)
        if (mockState.slowStreamKey && key === mockState.slowStreamKey && jsonBody.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.flushHeaders();
          res.write(
            'data: {"id":"chatcmpl-slow","object":"chat.completion.chunk","model":"deepseek-v4-1-flash-1017","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n',
          );
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              res.write(
                'data: {"id":"chatcmpl-slow","object":"chat.completion.chunk","model":"deepseek-v4-1-flash-1017","choices":[{"index":0,"delta":{"content":"Slow leg reply"},"finish_reason":"stop"}]}\n\n',
              );
              res.write("data: [DONE]\n\n");
              res.end();
            }
          }, mockState.slowStreamDelayMs);
          timer.unref?.();
          res.on("close", () => clearTimeout(timer));
          return;
        }

        // Simulate an upstream HTTP 200 streaming endpoint that closes with 0 bytes (empty EOF)
        if (mockState.empty200StreamKey && key === mockState.empty200StreamKey && jsonBody.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end();
          return;
        }

        // Simulate a non-streaming endpoint that sends HTTP 200 headers then stalls mid-body
        if (mockState.stallNonStreamKey && key === mockState.stallNonStreamKey && !jsonBody.stream) {
          res.writeHead(200, { "content-type": "application/json" });
          res.flushHeaders();
          const timer = setTimeout(() => {
            if (!res.writableEnded) res.end();
          }, 15_000);
          timer.unref?.();
          res.on("close", () => clearTimeout(timer));
          return;
        }

        // Simulate Vibe Code budget exhaustion (402 when metadata.call_source is sent)
        if (mockState.exhaustVibe && jsonBody?.metadata?.call_source === "vibe_code") {
          res.writeHead(402, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Vibe Code budget exhausted" } }));
          return;
        }

        if (jsonBody.stream) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "x-kong-upstream-latency": "42",
            "x-kong-proxy-latency": "3",
            "x-envoy-upstream-service-time": "28",
          });
          res.write(
            'data: {"id":"chatcmpl-s1","object":"chat.completion.chunk","model":"deepseek-v4-1-flash-1017","choices":[{"index":0,"delta":{"role":"assistant","content":[{"type":"thinking","thinking":[{"type":"text","text":"thinking..."}]}]}}]}\n\n',
          );
          res.write(
            'data: {"id":"chatcmpl-s1","object":"chat.completion.chunk","model":"deepseek-v4-1-flash-1017","choices":[{"index":0,"delta":{"content":[{"type":"text","text":"Hello from stream!"}]},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":500,"total_tokens":1500,"prompt_tokens_details":{"cached_tokens":600}}}\n\n',
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-n1",
            object: "chat.completion",
            model: jsonBody.model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: [
                    { type: "thinking", thinking: [{ type: "text", text: "brief thought" }] },
                    { type: "text", text: "Hello from non-stream!" },
                  ],
                },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 2000,
              completion_tokens: 1000,
              total_tokens: 3000,
              prompt_tokens_details: { cached_tokens: 1000 },
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    mockBase = `http://127.0.0.1:${mockServer.address().port}`;

    const config = loadConfig({
      host: "127.0.0.1",
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "gateway.db"),
      adminToken: ADMIN_TOKEN,
      seedBaseURL: `${mockBase}/v1`,
      modelsDevUrl: `${mockBase}/no-models-dev`,
    });

    app = createGatewayApp(config, {
      pkceConsoleBase: mockBase,
      enableBackgroundRefresh: false,
    });
    const addr = await app.start();
    appBase = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await app?.stop();
    mockServer?.closeAllConnections?.();
    await new Promise((resolve) => mockServer?.close(resolve));
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves /health and Web UI assets with strict CSP", async () => {
    const health = await fetch(`${appBase}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.pool.total, 0);

    for (const routePath of ["/", "/accounts", "/accounts/", "/monitor", "/monitor/", "/models", "/usage", "/gateway"]) {
      const htmlRes = await fetch(`${appBase}${routePath}`);
      assert.equal(htmlRes.status, 200, `expected 200 for ${routePath}`);
      assert.match(htmlRes.headers.get("content-security-policy") || "", /script-src 'self'/);
      const html = await htmlRes.text();
      assert.ok(html.includes("Mistral Vibe Gateway"));
      assert.ok(html.includes('id="toast-region"'));
      assert.ok(html.includes('href="/accounts"') && html.includes('href="/monitor"') && html.includes('href="/models"') && html.includes('href="/usage"') && html.includes('href="/gateway"'));
    }
  });

  it("enforces admin auth, supports cookie login, PKCE account binding, and failover proxy calls", async () => {
    // 1. Unauthenticated admin access is rejected
    const unauth = await fetch(`${appBase}/api/overview`);
    assert.equal(unauth.status, 401);

    // 2. Cookie login with ADMIN_TOKEN
    const loginRes = await fetch(`${appBase}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie").split(";")[0];
    const adminHeaders = { cookie, "content-type": "application/json", origin: appBase };

    // 3. Add two manual accounts (Account #1 will return 429, Account #2 will succeed)
    const acc1Res = await fetch(`${appBase}/api/accounts`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "主账号-1", apiKey: "vibe-key-1", baseURL: `${mockBase}/v1`, priority: 10 }),
    });
    assert.equal(acc1Res.status, 201);
    const acc1 = (await acc1Res.json()).account;
    assert.equal(acc1.plan, "Vibe Pro");
    assert.equal(acc1.vibe.percent, 25.5);

    const acc2Res = await fetch(`${appBase}/api/accounts`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Backup-2", apiKey: "vibe-key-2", baseURL: `${mockBase}/v1`, priority: 20 }),
    });
    assert.equal(acc2Res.status, 201);
    const acc2 = (await acc2Res.json()).account;

    // 4. Full PKCE flow adds a third account automatically
    const pkceStart = await fetch(`${appBase}/api/pkce/start`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "PKCE Account", baseURL: `${mockBase}/v1`, priority: 30 }),
    }).then((r) => r.json());
    assert.equal(pkceStart.processId, "proc_e2e_1");

    const pending = await fetch(`${appBase}/api/pkce/status?processId=proc_e2e_1`, { headers: { cookie } }).then((r) => r.json());
    assert.equal(pending.status, "pending");

    mockState.pkceApproved = true;
    const completed = await fetch(`${appBase}/api/pkce/status?processId=proc_e2e_1`, { headers: { cookie } }).then((r) => r.json());
    assert.equal(completed.status, "done");
    assert.equal(completed.account.name, "PKCE Account");

    // 5. Discover live models across pool
    const disc = await fetch(`${appBase}/api/models/discover`, { method: "POST", headers: adminHeaders }).then((r) => r.json());
    assert.equal(disc.ok, true);
    assert.ok(disc.models.some((m) => m.id === "mistral-brand-new-2612"));

    // 5b. Per-account stream test bypasses pool routing and only hits the selected account.
    app.store.setAccountCooldown(acc2.id, {
      until: Date.now() + 60_000,
      reason: "520 SERVER",
      lastError: "temporary upstream error",
    });
    const testHitsBefore = mockState.chatHits.length;
    const accountTest = await fetch(
      `${appBase}/api/accounts/${encodeURIComponent(acc2.id)}/test-stream`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ model: "deepseek-v4-1-flash-1017" }),
      },
    ).then((r) => r.json());
    assert.equal(accountTest.ok, true);
    assert.equal(accountTest.status, 200);
    assert.equal(accountTest.accountId, acc2.id);
    assert.equal(accountTest.bucket, "vibe");
    assert.equal(accountTest.prompt, "hi");
    assert.ok(accountTest.firstTokenMs > 0);
    assert.ok(accountTest.latencyMs > 0);
    assert.match(accountTest.preview, /Hello from stream!/);
    const testHits = mockState.chatHits.slice(testHitsBefore);
    assert.equal(testHits.length, 1);
    assert.equal(testHits[0].key, "vibe-key-2");
    assert.equal(testHits[0].body.stream, true);
    assert.equal(testHits[0].body.messages[0].content, "hi");
    const recoveredTestAccount = app.store.getAccount(acc2.id);
    assert.equal(recoveredTestAccount.cooldownUntil, 0);
    assert.equal(recoveredTestAccount.cooldownReason, "");
    assert.equal(recoveredTestAccount.lastError, "");

    // 6. Create a Gateway Proxy API Key and verify it remains copyable from list
    const keyCreated = await fetch(`${appBase}/api/api-keys`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "E2E Client" }),
    }).then((r) => r.json());
    assert.ok(keyCreated.plaintext.startsWith("mvg-"));
    const proxyKey = keyCreated.plaintext;

    const keysListed = await fetch(`${appBase}/api/api-keys`, { headers: { cookie } }).then((r) => r.json());
    assert.equal(keysListed.keys.length, 1);
    assert.equal(keysListed.keys[0].canCopy, true);
    assert.equal(keysListed.keys[0].secret, proxyKey);

    // Proxy rejected without key
    assert.equal((await fetch(`${appBase}/v1/models`)).status, 401);

    // GET /v1/models works with proxy key
    const modelsRes = await fetch(`${appBase}/v1/models`, {
      headers: { authorization: `Bearer ${proxyKey}` },
    }).then((r) => r.json());
    assert.equal(modelsRes.object, "list");
    assert.ok(modelsRes.data.some((m) => m.id === "deepseek-v4-1-flash-1017"));

    // 7. Non-streaming chat completion: Account #1 hits 429 -> seamless failover to Account #2!
    const chatRes = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxyKey}`,
        "content-type": "application/json",
        "x-session-id": "sess-e2e-42",
      },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-1017",
        messages: [{ role: "user", content: "Say hello" }],
      }),
    });
    assert.equal(chatRes.status, 200);
    assert.equal(chatRes.headers.get("x-mistral-vibe-failovers"), "1");
    assert.equal(chatRes.headers.get("x-mistral-vibe-account"), "Backup-2");
    assert.equal(chatRes.headers.get("x-mistral-vibe-bucket"), "vibe");
    const chatJson = await chatRes.json();
    assert.equal(chatJson.choices[0].message.reasoning_content, "brief thought");
    assert.equal(chatJson.choices[0].message.content, "Hello from non-stream!");
    // The overview must carry the 429 cooldown deadline and combined Vibe+Studio aggregated budget.
    const overviewAfter429 = await fetch(`${appBase}/api/overview`, { headers: { cookie } }).then((r) => r.json());
    const cooledAccount = overviewAfter429.pool.accounts.find((account) => account.id === acc1.id);
    assert.equal(cooledAccount.cooldownReason, "429 RATE_LIMIT");
    assert.ok(cooledAccount.effectiveCooldownUntil > Date.now());
    const aggBudget = overviewAfter429.pool.aggregatedBudget;
    assert.ok(aggBudget.vibe && aggBudget.apiMeter && aggBudget.combined);
    assert.ok(Math.abs(aggBudget.combined.total - (aggBudget.vibe.total + aggBudget.apiMeter.total)) < 1e-6);
    assert.ok(Math.abs(aggBudget.combined.used - (aggBudget.vibe.used + aggBudget.apiMeter.used)) < 1e-6);
    assert.ok(
      Math.abs(aggBudget.combined.percent - (aggBudget.combined.used / aggBudget.combined.total) * 100) < 1e-6,
    );

    // 8. Streaming SSE chat completion (should hit Backup-2 directly via session stickiness & cooled-down acc1)
    const streamRes = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxyKey}`,
        "content-type": "application/json",
        "x-session-id": "sess-e2e-42",
      },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-1017",
        messages: [{ role: "user", content: "Stream please" }],
        stream: true,
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.headers.get("x-mistral-vibe-failovers"), "0");
    const sseText = await streamRes.text();
    assert.ok(sseText.includes('"reasoning_content":"thinking..."'));
    assert.ok(sseText.includes('"content":"Hello from stream!"'));
    assert.ok(sseText.includes("data: [DONE]"));

    // 9. Verify SQLite usage & session cost analytics
    const usage = await fetch(`${appBase}/api/usage?range=24h`, { headers: { cookie } }).then((r) => r.json());
    assert.equal(usage.totals.requests, 2);
    assert.equal(usage.totals.successRequests, 2);
    assert.equal(usage.totals.cacheReadTokens, 1600);
    assert.ok(Math.abs(usage.totals.cacheHitRate - 1600 / 3000) < 1e-9);
    assert.ok(Math.abs(usage.byModel[0].cacheHitRate - 1600 / 3000) < 1e-9);
    assert.ok(Math.abs(usage.byAccount[0].cacheHitRate - 1600 / 3000) < 1e-9);
    assert.ok(Math.abs(usage.bySession[0].cacheHitRate - 1600 / 3000) < 1e-9);
    assert.ok(usage.totals.costUsd > 0);
    assert.equal(usage.byApiKey.length, 1);
    assert.equal(usage.byApiKey[0].name, "E2E Client");
    assert.equal(usage.byApiKey[0].requests, 2);
    assert.equal(usage.byApiKey[0].inputTokens, 1400);
    assert.equal(usage.byApiKey[0].cacheReadTokens, 1600);
    assert.equal(usage.byApiKey[0].outputTokens, 1500);
    assert.equal(usage.byApiKey[0].totalTokens, 4500);
    assert.ok(usage.byApiKey[0].costUsd > 0);

    const recentPage = await fetch(`${appBase}/api/usage/recent?range=24h&page=1&pageSize=10`, {
      headers: { cookie },
    }).then((r) => r.json());
    assert.equal(recentPage.total, 2);
    assert.equal(recentPage.items.length, 2);
    assert.equal(recentPage.page, 1);
    assert.equal(recentPage.totalPages, 1);
    assert.deepEqual(recentPage.items.map((item) => item.cacheHitRate).sort((a, b) => a - b), [0.5, 0.6]);
    const nonStreamLog = recentPage.items.find((item) => !item.stream);
    const streamLog = recentPage.items.find((item) => item.stream);
    assert.equal(nonStreamLog.firstTokenMs, 0);
    assert.ok(streamLog.firstTokenMs > 0);

    const sessCost = await fetch(`${appBase}/api/session-cost?sessionId=sess-e2e-42`, { headers: { cookie } }).then((r) => r.json());
    assert.equal(sessCost.requests, 2);
    assert.ok(Math.abs(sessCost.cacheHitRate - 1600 / 3000) < 1e-9);
    assert.deepEqual(sessCost.models, ["deepseek-v4-1-flash-1017"]);

    // 9b. Verify /api/overview usageToday respects caller-supplied todayStartMs boundary
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const overviewToday = await fetch(
      `${appBase}/api/overview?todayStartMs=${todayStart.getTime()}&refresh=1`,
      { headers: { cookie } },
    ).then((r) => r.json());
    assert.equal(overviewToday.usageToday.requests, 2);
    assert.equal(overviewToday.usageToday.totalTokens, 4500);
    assert.ok(overviewToday.usageToday.costUsd > 0);

    const overviewFutureWindow = await fetch(
      `${appBase}/api/overview?todayStartMs=${Date.now() + 2 * 60 * 60 * 1000}&refresh=1`,
      { headers: { cookie } },
    ).then((r) => r.json());
    assert.equal(overviewFutureWindow.usageToday.requests, 0);
    assert.equal(overviewFutureWindow.usageToday.totalTokens, 0);

    // 10. Simulate live 402 on Vibe Code -> automatic fallback to Studio/API bucket (no metadata.call_source)
    mockState.exhaustVibe = true;
    const fallbackRes = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxyKey}`,
        "content-type": "application/json",
        "x-session-id": "sess-e2e-42",
      },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-1017",
        messages: [{ role: "user", content: "Fallback to Studio/API" }],
      }),
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.headers.get("x-mistral-vibe-bucket"), "api");
    const lastHit = mockState.chatHits[mockState.chatHits.length - 1];
    assert.equal("metadata" in lastHit.body, false);

    // 11. Batch-import accounts (with duplicate detection and automatic budget/model sync)
    const batchRes = await fetch(`${appBase}/api/accounts/batch-import`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        text: [
          "batch1@example.com----pass1----mstrl_batch_vibe_1----mstrl_batch_studio_1",
          "Backup-2----pass2----vibe-key-2----mstrl_batch_dup",
          "batch2@example.com----pass3----mstrl_batch_vibe_2",
        ].join("\n"),
        baseURL: `${mockBase}/v1`,
        priority: 50,
      }),
    }).then((r) => r.json());
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.counts.imported, 2);
    assert.equal(batchRes.counts.skipped, 1);
    assert.equal(batchRes.counts.failed, 0);
    assert.equal(batchRes.imported[0].plan, "Vibe Pro");
    assert.equal(batchRes.imported[0].hasStudioKey, true);
    assert.equal(batchRes.imported[1].hasStudioKey, false);

    // 11b. Export full account backup, then restore one account from JSON text
    //      while preserving baseURL, priority, enabled state and Studio key.
    const exportRes = await fetch(`${appBase}/api/accounts/export`, { headers: { cookie } });
    assert.equal(exportRes.status, 200);
    assert.match(exportRes.headers.get("content-disposition") || "", /attachment; filename=/);
    const exported = await exportRes.json();
    assert.equal(exported.format, "mistral-vibe-gateway-accounts");
    assert.equal(exported.version, 1);
    assert.equal(exported.accounts.length, 5);
    const exportedBatch = exported.accounts.find((item) => item.name === "batch1@example.com");
    assert.equal(exportedBatch.apiKey, "mstrl_batch_vibe_1");
    assert.equal(exportedBatch.studioApiKey, "mstrl_batch_studio_1");
    assert.equal(exportedBatch.baseURL, `${mockBase}/v1`);
    assert.equal(exportedBatch.priority, 50);
    assert.equal(exportedBatch.enabled, true);

    const restoreRes = await fetch(`${appBase}/api/accounts/batch-import`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        text: JSON.stringify({
          format: "mistral-vibe-gateway-accounts",
          version: 1,
          accounts: [
            {
              name: "JSON Restore",
              apiKey: "mstrl_json_restore_vibe",
              studioApiKey: "mstrl_json_restore_studio",
              baseURL: `${mockBase}/v1`,
              enabled: false,
              priority: 7,
            },
          ],
        }),
      }),
    }).then((r) => r.json());
    assert.equal(restoreRes.counts.imported, 1);
    assert.equal(restoreRes.imported[0].name, "JSON Restore");
    assert.equal(restoreRes.imported[0].priority, 7);
    assert.equal(restoreRes.imported[0].enabled, false);
    assert.equal(restoreRes.imported[0].baseURL, `${mockBase}/v1`);
    assert.equal(restoreRes.imported[0].hasStudioKey, true);

    // 12. Streaming pre-first-chunk timeout failover: stall pinned account (Backup-2) past 1s ->
    //     gateway aborts before committing HTTP 200 and seamlessly fails over to another healthy account!
    mockState.exhaustVibe = false;
    mockState.stallStreamKey = "vibe-key-2";
    await fetch(`${appBase}/api/settings`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ firstTokenTimeoutSec: 1, routingStrategy: "least_busy", stickySession: true }),
    });

    const stallRes = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxyKey}`,
        "content-type": "application/json",
        "x-session-id": "sess-e2e-42",
      },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-1017",
        messages: [{ role: "user", content: "Trigger pre-first-token failover" }],
        stream: true,
      }),
    });
    assert.equal(stallRes.status, 200);
    assert.equal(stallRes.headers.get("x-mistral-vibe-failovers"), "1");
    assert.notEqual(stallRes.headers.get("x-mistral-vibe-account"), "Backup-2");
    const stallBody = await stallRes.text();
    assert.ok(stallBody.includes('"content":"Hello from stream!"'));
    mockState.stallStreamKey = "";

    // 13. Pre-body auth guard: invalid API key is rejected 401 BEFORE parsing malformed JSON body
    const badAuthRes = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: "Bearer invalid-key-xyz",
        "content-type": "application/json",
      },
      body: "{not-valid-json",
    });
    assert.equal(badAuthRes.status, 401);

    // 14. Empty HTTP 200 stream EOF fails over to a healthy account instead of returning empty 200
    app.store.clearAccountCooldown(acc1.id);
    app.pool.recordAccountSuccess(acc2.id);
    mockState.rateLimitKey = "";
    mockState.empty200StreamKey = "vibe-key-2";
    app.pool.pinSession("sess-empty-eof", acc2.id);
    const emptyEofRes = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxyKey}`,
        "content-type": "application/json",
        "x-session-id": "sess-empty-eof",
      },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-1017",
        messages: [{ role: "user", content: "Handle empty 200 EOF" }],
        stream: true,
      }),
    });
    assert.equal(emptyEofRes.status, 200);
    assert.equal(emptyEofRes.headers.get("x-mistral-vibe-failovers"), "1");
    assert.notEqual(emptyEofRes.headers.get("x-mistral-vibe-account"), "Backup-2");
    assert.ok((await emptyEofRes.text()).includes('"content":"Hello from stream!"'));
    mockState.empty200StreamKey = "";

    // 15. Non-stream HTTP 200 body stall still honors nonStreamHeadersTimeoutSec and fails over
    app.pool.recordAccountSuccess(acc2.id);
    mockState.stallNonStreamKey = "vibe-key-2";
    app.pool.pinSession("sess-nonstream-stall", acc2.id);
    await fetch(`${appBase}/api/settings`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ nonStreamHeadersTimeoutSec: 1 }),
    });
    const nonStreamStallRes = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxyKey}`,
        "content-type": "application/json",
        "x-session-id": "sess-nonstream-stall",
      },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-1017",
        messages: [{ role: "user", content: "Recover from stalled 200 JSON body" }],
      }),
    });
    assert.equal(nonStreamStallRes.status, 200);
    assert.equal(nonStreamStallRes.headers.get("x-mistral-vibe-failovers"), "1");
    assert.notEqual(nonStreamStallRes.headers.get("x-mistral-vibe-account"), "Backup-2");
    assert.equal((await nonStreamStallRes.json()).choices[0].message.content, "Hello from non-stream!");
    mockState.stallNonStreamKey = "";

    // 16. Stateless short single-turn probe ("hi") skips sticky pinning & x-mistral-vibe-session
    const probe1 = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxyKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-1017",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    });
    assert.equal(probe1.status, 200);
    assert.equal(probe1.headers.get("x-mistral-vibe-session"), null);
    await probe1.text();

    // 17. Dynamic candidate reselection during failover skips an account that cooled down mid-flight
    const allAccs = app.store.listAccounts().filter((a) => a.enabled);
    const targetAccs = allAccs.slice(0, 3);
    for (const a of allAccs.slice(3)) {
      app.store.updateAccount(a.id, { enabled: false });
    }
    app.store.updateAccount(targetAccs[0].id, { priority: 1 });
    app.store.updateAccount(targetAccs[1].id, { priority: 2 });
    app.store.updateAccount(targetAccs[2].id, { priority: 3 });
    for (const acc of targetAccs) {
      app.pool.clearBucketCooldowns(acc.id);
      app.store.clearAccountCooldown(acc.id);
    }
    await fetch(`${appBase}/api/settings`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ firstTokenTimeoutSec: 1, routingStrategy: "smart", stickySession: false }),
    });
    const secret0 = app.store.getAccount(targetAccs[0].id, { includeSecrets: true }).apiKey;
    mockState.stallStreamKey = secret0;
    const dynPromise = fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxyKey}`,
        "content-type": "application/json",
        "x-session-id": "sess-dyn-reselect",
      },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-1017",
        messages: [{ role: "user", content: "Verify dynamic candidate reselection" }],
        stream: true,
      }),
    });
    // Cool down candidate #2 AFTER request starts but BEFORE candidate #1 times out at 1s
    await new Promise((resolve) => setTimeout(resolve, 150));
    app.store.setAccountCooldown(targetAccs[1].id, {
      until: Date.now() + 60_000,
      reason: "429 RATE_LIMIT",
      lastError: "cooled down mid-flight",
    });
    const dynRes = await dynPromise;
    assert.equal(dynRes.status, 200);
    assert.equal(dynRes.headers.get("x-mistral-vibe-account-id"), targetAccs[2].id);
    assert.equal(dynRes.headers.get("x-mistral-vibe-failovers"), "1");
    await dynRes.text();
    mockState.stallStreamKey = "";

    // 18. Real-time Performance Monitor endpoint & 0-token egress probe
    const mon = await fetch(`${appBase}/api/monitor?window=5m&refresh=1`, { headers: { cookie } }).then((r) => r.json());
    assert.equal(mon.ok, true);
    assert.equal(mon.window, "5m");
    assert.ok(mon.diagnosis && typeof mon.diagnosis.headline === "string");
    assert.ok(mon.summary.totalRequests >= 4);
    assert.equal(mon.summary.upstreamKongMs.p50, 45);
    assert.equal(mon.summary.upstreamEnvoyMs.p50, 28);
    assert.ok(Array.isArray(mon.timeline) && mon.timeline.length >= 5);

    const probe1Res = await fetch(`${appBase}/api/monitor/probe`, { method: "POST", headers: adminHeaders }).then((r) => r.json());
    assert.equal(probe1Res.ok, true);
    assert.ok(Array.isArray(probe1Res.results) && probe1Res.results.length >= 1);
    assert.equal(probe1Res.results[0].ok, true);
    const probe2Res = await fetch(`${appBase}/api/monitor/probe`, { method: "POST", headers: adminHeaders }).then((r) => r.json());
    assert.equal(probe2Res.cached, true);
  });

  it("races hedged streaming legs cleanly and disables hedging when pool is saturated", async () => {
    const hedgeDir = mkdtempSync(path.join(os.tmpdir(), "mvg-hedge-"));
    const hedgeCfg = loadConfig({
      host: "127.0.0.1",
      port: 0,
      dataDir: hedgeDir,
      dbPath: path.join(hedgeDir, "gateway.db"),
      adminToken: ADMIN_TOKEN,
      seedBaseURL: `${mockBase}/v1`,
      modelsDevUrl: `${mockBase}/no-models-dev`,
    });
    const hedgeApp = createGatewayApp(hedgeCfg, {
      enableBackgroundRefresh: false,
      hedgeDelayMs: 80,
    });
    const addr = await hedgeApp.start();
    const hedgeBase = `http://127.0.0.1:${addr.port}`;

    try {
      const a1 = hedgeApp.store.createAccount({ name: "Slow-1", apiKey: "hedge-slow-1", baseURL: `${mockBase}/v1`, priority: 1 });
      const a2 = hedgeApp.store.createAccount({ name: "Fast-2", apiKey: "hedge-fast-2", baseURL: `${mockBase}/v1`, priority: 2 });
      const { plaintext: proxyKey } = hedgeApp.store.createProxyKey({ name: "Hedge Client" });
      hedgeApp.store.updateSettings({
        firstTokenTimeoutSec: 5,
        routingStrategy: "smart",
        stickySession: true,
        maxConcurrentPerAccount: 2,
      });

      // 1. Slow-1 delays 700ms -> at 80ms hedge launches Fast-2 -> Fast-2 wins well under 500ms,
      //    Slow-1 is canceled cleanly with zero inFlight leak and no false penalty!
      mockState.slowStreamKey = "hedge-slow-1";
      mockState.slowStreamDelayMs = 700;
      const t0 = Date.now();
      const hedgedRes = await fetch(`${hedgeBase}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${proxyKey}`,
          "content-type": "application/json",
          "x-session-id": "sess-hedge-race",
        },
        body: JSON.stringify({
          model: "deepseek-v4-1-flash-1017",
          messages: [{ role: "user", content: "Trigger 80ms smart hedged race" }],
          stream: true,
        }),
      });
      const elapsed = Date.now() - t0;
      assert.equal(hedgedRes.status, 200);
      assert.equal(hedgedRes.headers.get("x-mistral-vibe-account"), "Fast-2");
      assert.equal(hedgedRes.headers.get("x-mistral-vibe-hedged"), "1");
      assert.equal(hedgedRes.headers.get("x-mistral-vibe-failovers"), "0");
      assert.ok(elapsed < 500, `expected hedged race to finish well under 500ms, took ${elapsed}ms`);
      assert.ok((await hedgedRes.text()).includes('"content":"Hello from stream!"'));
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(hedgeApp.pool.getTotalInFlight(), 0);
      assert.equal(hedgeApp.store.getAccount(a1.id).cooldownUntil, 0);

      // 2. Pool saturation safeguard: when all backup accounts are at/above maxConcurrentPerAccount,
      //    hedging auto-disables so it does NOT spawn parallel load; Slow-1 finishes on its own.
      hedgeApp.pool.pinSession("sess-hedge-sat", a1.id);
      hedgeApp.pool.acquireAccount(a2.id);
      hedgeApp.pool.acquireAccount(a2.id); // a2 is now at softCap (2/2)
      mockState.slowStreamDelayMs = 180;
      const hitsBefore = mockState.chatHits.length;
      const satRes = await fetch(`${hedgeBase}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${proxyKey}`,
          "content-type": "application/json",
          "x-session-id": "sess-hedge-sat",
        },
        body: JSON.stringify({
          model: "deepseek-v4-1-flash-1017",
          messages: [{ role: "user", content: "Saturated pool skips hedging" }],
          stream: true,
        }),
      });
      assert.equal(satRes.status, 200);
      assert.equal(satRes.headers.get("x-mistral-vibe-account"), "Slow-1");
      assert.equal(satRes.headers.get("x-mistral-vibe-hedged"), null);
      assert.ok((await satRes.text()).includes("Slow leg reply"));
      assert.equal(mockState.chatHits.length - hitsBefore, 1);
      hedgeApp.pool.releaseAccount(a2.id);
      hedgeApp.pool.releaseAccount(a2.id);
      assert.equal(hedgeApp.pool.getTotalInFlight(), 0);
    } finally {
      mockState.slowStreamKey = "";
      await hedgeApp.stop();
      rmSync(hedgeDir, { recursive: true, force: true });
    }
  });
});
