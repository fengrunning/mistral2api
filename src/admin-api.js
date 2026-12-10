import { LRUCache } from "lru-cache";
import { runAccountStreamTest } from "./account-test.js";
import { buildMergedCatalogue, resolveModelEntry } from "./catalogue.js";
import { APP_VERSION } from "./config.js";

export class AdminResponseCache {
  constructor({ max = 128 } = {}) {
    this.cache = new LRUCache({ max });
  }

  get(key) {
    return this.cache.get(key);
  }

  set(key, value, ttlMs) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
    this.cache.set(key, value, { ttl: ttlMs });
  }

  invalidateAll() {
    this.cache.clear();
  }
}

export function sendJson(res, status, body, extraHeaders = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function looksLikeMistralKey(value) {
  return /^(mstrl_|msk-)/i.test(String(value || "").trim());
}

export function parseAccountImportPayload(body) {
  const normalizeEntry = (item, index) => {
    const priorityValue = item?.priority;
    const hasPriority =
      priorityValue !== undefined &&
      priorityValue !== null &&
      priorityValue !== '' &&
      Number.isFinite(Number(priorityValue));
    const outboundIp = typeof item?.outboundIp === 'string' ? item.outboundIp.trim() : '';
    return {
      lineNo: index + 1,
      name: typeof item?.name === 'string' ? item.name.trim() : '',
      apiKey: typeof item?.apiKey === 'string' ? item.apiKey.trim() : '',
      studioApiKey: typeof item?.studioApiKey === 'string' ? item.studioApiKey.trim() : '',
      baseURL: typeof item?.baseURL === 'string' ? item.baseURL.trim() : '',
      ...(outboundIp ? { outboundIp } : {}),
      enabled: typeof item?.enabled === 'boolean' ? item.enabled : undefined,
      priority: hasPriority ? Math.round(Number(priorityValue)) : undefined,
    };
  };

  if (Array.isArray(body?.accounts)) {
    return { source: 'json', entries: body.accounts.map(normalizeEntry) };
  }

  const rawText = typeof body?.text === 'string' ? body.text.trim() : '';
  if (!rawText) return { source: 'text', entries: [] };

  if (rawText.startsWith('{') || rawText.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      const err = new Error('导入文件不是有效的 JSON。');
      err.status = 400;
      throw err;
    }
    const accounts = Array.isArray(parsed) ? parsed : parsed?.accounts;
    if (!Array.isArray(accounts)) {
      const err = new Error('JSON 导入文件缺少 accounts 数组。');
      err.status = 400;
      throw err;
    }
    return { source: 'json', entries: accounts.map(normalizeEntry) };
  }

  return { source: 'text', entries: parseBatchAccountLines(rawText).map(normalizeEntry) };
}

/**
 * Parse multi-line bulk account input. Supported formats per line:
 * - email----password----vibeKey----studioKey
 * - email----password----vibeKey
 * - name----vibeKey----studioKey
 * - name----vibeKey
 * - vibeKey
 * Delimiters supported: `----`, `|`, `\t`, or `,`.
 */
export function parseBatchAccountLines(rawText) {
  const lines = String(rawText ?? "").split(/\r?\n/);
  const parsed = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    let parts;
    if (trimmed.includes("----")) {
      parts = trimmed.split("----").map((s) => s.trim());
    } else if (trimmed.includes("|")) {
      parts = trimmed.split("|").map((s) => s.trim());
    } else if (trimmed.includes("\t")) {
      parts = trimmed.split("\t").map((s) => s.trim());
    } else if (trimmed.includes(",")) {
      parts = trimmed.split(",").map((s) => s.trim());
    } else {
      parts = [trimmed];
    }

    const lineNo = i + 1;
    if (parts.length >= 4) {
      parsed.push({ lineNo, name: parts[0], apiKey: parts[2], studioApiKey: parts[3] || "" });
    } else if (parts.length === 3) {
      if (parts[0].includes("@") && !looksLikeMistralKey(parts[1]) && looksLikeMistralKey(parts[2])) {
        parsed.push({ lineNo, name: parts[0], apiKey: parts[2], studioApiKey: "" });
      } else {
        parsed.push({ lineNo, name: parts[0], apiKey: parts[1], studioApiKey: parts[2] || "" });
      }
    } else if (parts.length === 2) {
      parsed.push({ lineNo, name: parts[0], apiKey: parts[1], studioApiKey: "" });
    } else {
      parsed.push({ lineNo, name: "", apiKey: parts[0], studioApiKey: "" });
    }
  }
  return parsed;
}

function rangeToSinceMs(range) {
  const now = Date.now();
  if (range === "24h") return now - 24 * 60 * 60 * 1000;
  if (range === "7d") return now - 7 * 24 * 60 * 60 * 1000;
  if (range === "30d") return now - 30 * 24 * 60 * 60 * 1000;
  return 0;
}

/**
 * Dispatch all `/api/*` admin dashboard routes.
 */
export async function handleAdminApi(
  req,
  res,
  url,
  { config, store, auth, pool, pkce, monitor, body, startedAt, adminCache },
) {
  const pathname = url.pathname;
  const method = String(req.method ?? "GET").toUpperCase();
  const usageCacheTtlMs = Number.isFinite(Number(config?.usageCacheTtlMs)) ? Number(config.usageCacheTtlMs) : 15_000;
  const cachedOrCompute = (cacheKey, bypass, compute) => {
    if (!bypass && adminCache && usageCacheTtlMs > 0) {
      const hit = adminCache.get(cacheKey);
      if (hit !== undefined) return hit;
    }
    const value = compute();
    if (adminCache && usageCacheTtlMs > 0) {
      adminCache.set(cacheKey, value, usageCacheTtlMs);
    }
    return value;
  };

  // --- Public Auth Endpoints ------------------------------------------------
  if (pathname === "/api/auth/status" && method === "GET") {
    const check = auth.authenticateAdmin(req);
    sendJson(res, 200, {
      authenticated: check.ok,
      version: APP_VERSION,
    });
    return;
  }

  if (pathname === "/api/auth/login" && method === "POST") {
    const token = typeof body?.token === "string" ? body.token : "";
    if (!auth.verifyAdminToken(token)) {
      sendJson(res, 401, { error: "Invalid admin token." });
      return;
    }
    const sessionToken = auth.createSessionToken();
    sendJson(
      res,
      200,
      { ok: true, authenticated: true },
      { "set-cookie": auth.sessionCookieHeader(req, sessionToken, false) },
    );
    return;
  }

  if (pathname === "/api/auth/logout" && method === "POST") {
    sendJson(
      res,
      200,
      { ok: true },
      { "set-cookie": auth.sessionCookieHeader(req, "", true) },
    );
    return;
  }

  // --- Admin Auth Guard -----------------------------------------------------
  const admin = auth.authenticateAdmin(req);
  if (!admin.ok) {
    sendJson(res, admin.status, { error: admin.error, code: "admin_auth_required" });
    return;
  }

  try {
    // --- Overview -----------------------------------------------------------
    if (pathname === "/api/overview" && method === "GET") {
      const bypassCache = url.searchParams.get("refresh") === "1";
      const now = Date.now();
      const rawTodayStart = Number(url.searchParams.get("todayStartMs"));
      const fallbackUtcMidnight = Math.floor(now / (24 * 60 * 60 * 1000)) * (24 * 60 * 60 * 1000);
      const todayStartMs =
        Number.isFinite(rawTodayStart) &&
        rawTodayStart >= now - 48 * 60 * 60 * 1000 &&
        rawTodayStart <= now + 24 * 60 * 60 * 1000
          ? Math.floor(rawTodayStart)
          : fallbackUtcMidnight;
      const todayBucketKey = Math.floor(todayStartMs / (60 * 60 * 1000)) * (60 * 60 * 1000);
      const poolSummary = pool.getPoolSummary();
      const usageToday = cachedOrCompute(`overview:usageToday:${todayBucketKey}`, bypassCache, () =>
        store.getUsageTotals({ sinceMs: todayStartMs }),
      );
      const usage24h = cachedOrCompute("overview:usage24h", bypassCache, () =>
        store.getUsageTotals({ sinceMs: rangeToSinceMs("24h") }),
      );
      const usage7d = cachedOrCompute("overview:usage7d", bypassCache, () =>
        store.getUsageTotals({ sinceMs: rangeToSinceMs("7d") }),
      );
      const activeDbKeyCount =
        typeof store.getActiveProxyKeyCount === "function"
          ? store.getActiveProxyKeyCount()
          : store.listProxyKeys().filter((k) => k.enabled).length;
      sendJson(res, 200, {
        version: APP_VERSION,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        pool: poolSummary,
        usageToday: usageToday.totals,
        usage24h: usage24h.totals,
        usage7d: usage7d.totals,
        settings: store.getSettings(),
        outboundIps: config.outboundIps || [],
        proxyAuth: {
          allowUnauthenticatedProxy: config.allowUnauthenticatedProxy,
          staticKeyCount: config.proxyApiKeys.length,
          activeDbKeyCount,
        },
      });
      return;
    }

    // --- Accounts CRUD & Actions --------------------------------------------
    if (pathname === "/api/accounts" && method === "GET") {
      sendJson(res, 200, pool.getPoolSummary());
      return;
    }

    if (pathname === "/api/accounts" && method === "POST") {
      let account = store.createAccount({
        name: body?.name,
        apiKey: body?.apiKey,
        studioApiKey: body?.studioApiKey,
        baseURL: body?.baseURL || store.getSettings().defaultBaseURL,
        outboundIp: body?.outboundIp,
        enabled: body?.enabled !== false,
        priority: body?.priority ?? 100,
      });
      if (body?.skipInitialRefresh !== true) {
        try {
          account = await pool.refreshAccountBudget(account.id);
        } catch {
          // Best effort
        }
        pool.discoverAccountModels(account.id).catch(() => {});
      }
      adminCache?.invalidateAll();
      sendJson(res, 201, { ok: true, account });
      return;
    }

    if (pathname === "/api/accounts/export" && method === "GET") {
      const accounts = store.listAccounts({ includeSecrets: true }).map((account) => ({
        name: account.name,
        apiKey: account.apiKey,
        studioApiKey: account.studioApiKey,
        baseURL: account.baseURL,
        outboundIp: account.outboundIp || "",
        enabled: account.enabled,
        priority: account.priority,
      }));
      const exportedAt = new Date().toISOString();
      const stamp = exportedAt.slice(0, 19).replace(/[:T]/g, "-");
      sendJson(
        res,
        200,
        {
          format: "mistral-vibe-gateway-accounts",
          version: 1,
          exportedAt,
          accounts,
        },
        {
          "content-disposition": 'attachment; filename="mistral-vibe-gateway-accounts-' + stamp + '.json"',
        },
      );
      return;
    }

    if (pathname === "/api/accounts/batch-import" && method === "POST") {
      const { entries } = parseAccountImportPayload(body);

      if (entries.length === 0) {
        sendJson(res, 400, { error: "No account lines found to import." });
        return;
      }

      const defaultBaseURL = body?.baseURL || store.getSettings().defaultBaseURL;
      const priority = Number.isFinite(Number(body?.priority)) ? Math.round(Number(body.priority)) : 100;
      const enabled = body?.enabled !== false;

      const existing = store.listAccounts({ includeSecrets: true });
      const seenKeys = new Set(existing.map((a) => a.apiKey).filter(Boolean));
      const seenNames = new Set(existing.map((a) => a.name.toLowerCase()).filter(Boolean));

      const imported = [];
      const skipped = [];
      const failed = [];

      for (const item of entries) {
        if (!item.apiKey) {
          failed.push({ lineNo: item.lineNo, name: item.name, error: "Missing API key." });
          continue;
        }
        if (seenKeys.has(item.apiKey) || (item.name && seenNames.has(item.name.toLowerCase()))) {
          skipped.push({ lineNo: item.lineNo, name: item.name || item.apiKey.slice(0, 10), reason: "duplicate" });
          continue;
        }
        try {
          const account = store.createAccount({
            name: item.name,
            apiKey: item.apiKey,
            studioApiKey: item.studioApiKey,
            baseURL: item.baseURL || defaultBaseURL,
            outboundIp: item.outboundIp,
            enabled: item.enabled ?? enabled,
            priority: item.priority ?? priority,
          });
          seenKeys.add(item.apiKey);
          if (account.name) seenNames.add(account.name.toLowerCase());
          imported.push(account);
        } catch (err) {
          failed.push({
            lineNo: item.lineNo,
            name: item.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (body?.skipInitialRefresh !== true && imported.length > 0) {
        await Promise.allSettled(
          imported.map(async (acc) => {
            await pool.refreshAccountBudget(acc.id).catch(() => {});
            await pool.discoverAccountModels(acc.id).catch(() => {});
          }),
        );
      }

      const refreshed = imported.map((acc) => store.getAccount(acc.id) ?? acc);
      adminCache?.invalidateAll();
      sendJson(res, 200, {
        ok: true,
        imported: refreshed,
        skipped,
        failed,
        counts: {
          imported: refreshed.length,
          skipped: skipped.length,
          failed: failed.length,
        },
        pool: pool.getPoolSummary(),
      });
      return;
    }

    if (pathname === "/api/pool/clear-sessions" && method === "POST") {
      pool.clearSessions();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/accounts/refresh-all-budgets" && method === "POST") {
      const results = await pool.refreshAllBudgets();
      const skippedCount = results.filter((r) => r.skipped).length;
      const refreshedCount = results.length - skippedCount;
      sendJson(res, 200, { ok: true, refreshedCount, skippedCount, results, pool: pool.getPoolSummary() });
      return;
    }

    const accountActionMatch = /^\/api\/accounts\/([^/]+)\/(refresh-budget|discover|clear-cooldown|test-stream)$/.exec(pathname);
    if (accountActionMatch && method === "POST") {
      const accountId = decodeURIComponent(accountActionMatch[1]);
      const action = accountActionMatch[2];
      const account = store.getAccount(accountId, { includeSecrets: true });
      if (!account) {
        sendJson(res, 404, { error: "Account not found." });
        return;
      }
      if (action === "refresh-budget") {
        const account = await pool.refreshAccountBudget(accountId, { force: true });
        sendJson(res, 200, { ok: true, account });
        return;
      }
      if (action === "discover") {
        const result = await pool.discoverAccountModels(accountId);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }
      if (action === "clear-cooldown") {
        pool.limitsByAccount.delete(accountId);
        pool.clearBucketCooldowns(accountId);
        const account = store.clearAccountCooldown(accountId);
        sendJson(res, 200, { ok: true, account });
        return;
      }
      if (action === "test-stream") {
        const modelId = typeof body?.model === "string" ? body.model.trim() : "";
        if (!modelId) {
          sendJson(res, 400, { error: "Field `model` is required." });
          return;
        }
        const settings = store.getSettings();
        const summaryAccount = pool.getPoolSummary().accounts.find((item) => item.id === accountId);
        const bucket = summaryAccount?.activeBucket === "api" ? "api" : "vibe";
        const result = await runAccountStreamTest({
          account,
          modelId,
          modelEntry: resolveModelEntry(modelId, store.listStoredModels()),
          settings,
          bucket,
          config,
        });
        if (result.ok) pool.recordAccountSuccess(accountId);
        sendJson(res, 200, result);
        return;
      }
    }

    const accountIdMatch = /^\/api\/accounts\/([^/]+)$/.exec(pathname);
    if (accountIdMatch) {
      const accountId = decodeURIComponent(accountIdMatch[1]);
      if (method === "PATCH") {
        const updated = store.updateAccount(accountId, body ?? {});
        if (!updated) {
          sendJson(res, 404, { error: "Account not found." });
          return;
        }
        if (typeof body?.apiKey === "string" && body.apiKey.trim().length > 0) {
          pool.limitsByAccount.delete(accountId);
          pool.clearBucketCooldowns(accountId);
        }
        if (
          (typeof body?.apiKey === "string" && body.apiKey.trim().length > 0) ||
          (typeof body?.studioApiKey === "string" && body.studioApiKey.trim().length > 0)
        ) {
          pool.refreshAccountBudget(accountId).catch(() => {});
        }
        sendJson(res, 200, { ok: true, account: store.getAccount(accountId) });
        adminCache?.invalidateAll();
        return;
      }
      if (method === "DELETE") {
        const removed = store.deleteAccount(accountId);
        if (!removed) {
          sendJson(res, 404, { error: "Account not found." });
          return;
        }
        pool.limitsByAccount.delete(accountId);
        pool.clearBucketCooldowns(accountId);
        adminCache?.invalidateAll();
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    // --- PKCE Console Sign-In -----------------------------------------------
    if (pathname === "/api/pkce/start" && method === "POST") {
      const started = await pkce.start({
        accountId: body?.accountId,
        name: body?.name,
        baseURL: body?.baseURL,
        priority: body?.priority,
      });
      sendJson(res, 200, { ok: true, ...started });
      return;
    }

    if (pathname === "/api/pkce/status" && method === "GET") {
      const processId = url.searchParams.get("processId") ?? "";
      if (!processId) {
        sendJson(res, 400, { error: "processId query parameter is required." });
        return;
      }
      const result = await pkce.poll(processId);
      sendJson(res, result.httpStatus, result.body);
      return;
    }

    // --- Models Catalogue & Discovery ---------------------------------------
    if (pathname === "/api/models" && method === "GET") {
      const accounts = store.listAccounts();
      sendJson(res, 200, { models: buildMergedCatalogue(store, accounts) });
      return;
    }

    if (pathname === "/api/models/discover" && method === "POST") {
      const results = await pool.discoverAllModels();
      const accounts = store.listAccounts();
      sendJson(res, 200, {
        ok: true,
        results,
        models: buildMergedCatalogue(store, accounts),
      });
      return;
    }

    const modelIdMatch = /^\/api\/models\/(.+)$/.exec(pathname);
    if (modelIdMatch && method === "PATCH") {
      const modelId = decodeURIComponent(modelIdMatch[1]);
      if (typeof body?.enabled !== "boolean") {
        sendJson(res, 400, { error: "Field `enabled` (boolean) is required." });
        return;
      }
      store.setModelEnabled(modelId, body.enabled);
      const accounts = store.listAccounts();
      sendJson(res, 200, { ok: true, models: buildMergedCatalogue(store, accounts) });
      return;
    }

    // --- Gateway Proxy API Keys ---------------------------------------------
    if (pathname === "/api/api-keys" && method === "GET") {
      sendJson(res, 200, {
        keys: store.listProxyKeys(),
        staticKeyCount: config.proxyApiKeys.length,
        allowUnauthenticatedProxy: config.allowUnauthenticatedProxy,
      });
      return;
    }

    if (pathname === "/api/api-keys" && method === "POST") {
      const created = store.createProxyKey({ name: body?.name });
      adminCache?.invalidateAll();
      sendJson(res, 201, { ok: true, key: created.record, plaintext: created.plaintext });
      return;
    }

    const keyIdMatch = /^\/api\/api-keys\/([^/]+)$/.exec(pathname);
    if (keyIdMatch) {
      const keyId = decodeURIComponent(keyIdMatch[1]);
      if (method === "PATCH") {
        if (typeof body?.enabled !== "boolean") {
          sendJson(res, 400, { error: "Field `enabled` (boolean) is required." });
          return;
        }
        const ok = store.toggleProxyKey(keyId, body.enabled);
        if (!ok) {
          sendJson(res, 404, { error: "API key not found." });
          return;
        }
        adminCache?.invalidateAll();
        sendJson(res, 200, { ok: true, keys: store.listProxyKeys() });
        return;
      }
      if (method === "DELETE") {
        const ok = store.deleteProxyKey(keyId);
        if (!ok) {
          sendJson(res, 404, { error: "API key not found." });
          return;
        }
        adminCache?.invalidateAll();
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    // --- Gateway Settings ---------------------------------------------------
    if (pathname === "/api/settings" && method === "GET") {
      sendJson(res, 200, { settings: store.getSettings() });
      return;
    }

    if (pathname === "/api/settings" && method === "PATCH") {
      const prev = store.getSettings();
      const next = store.updateSettings(body ?? {});
      if (prev.budgetRefreshIntervalMin !== next.budgetRefreshIntervalMin) {
        pool.startBackgroundRefresh();
      }
      if (next.logRetentionDays > 0 && prev.logRetentionDays !== next.logRetentionDays) {
        try {
          store.pruneRequestLogs({ retentionDays: next.logRetentionDays });
        } catch {
          // Best effort
        }
      }
      sendJson(res, 200, { ok: true, settings: next });
      return;
    }

    // --- Usage & Cost Analytics ---------------------------------------------
    if (pathname === "/api/usage/recent" && method === "GET") {
      const range = url.searchParams.get("range") || "7d";
      const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
      const pageSize = Math.min(100, Math.max(10, Number(url.searchParams.get("pageSize")) || 20));
      const recent = store.getRecentRequests({
        sinceMs: rangeToSinceMs(range),
        page,
        pageSize,
      });
      sendJson(res, 200, { ok: true, range, ...recent });
      return;
    }

    if (pathname === "/api/usage" && method === "GET") {
      const range = url.searchParams.get("range") || "7d";
      const bypassCache = url.searchParams.get("refresh") === "1";
      const includeRecent = url.searchParams.get("recent") !== "0";
      const limitRecent = includeRecent
        ? Math.min(200, Math.max(10, Number(url.searchParams.get("limit")) || 50))
        : 0;
      const summary = cachedOrCompute(`usage:${range}:${limitRecent}`, bypassCache, () =>
        store.getUsageSummary({
          sinceMs: rangeToSinceMs(range),
          limitRecent,
          limitSessions: 15,
        }),
      );
      sendJson(res, 200, { ok: true, range, ...summary });
      return;
    }

    if (pathname === "/api/session-cost" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId") || "";
      if (!sessionId) {
        sendJson(res, 400, { error: "sessionId query parameter is required." });
        return;
      }
      sendJson(res, 200, { ok: true, ...store.getSessionCost(sessionId) });
      return;
    }

    // --- Real-Time Performance Monitor (Primary-only, cached 3s, zero worker impact) ---
    if (pathname === "/api/monitor" && method === "GET") {
      if (!monitor) {
        sendJson(res, 503, { error: "Performance monitor is not available." });
        return;
      }
      const rawWin = url.searchParams.get("window") || "5m";
      const windowKey = rawWin === "15m" || rawWin === "1h" ? rawWin : "5m";
      const bypassCache = url.searchParams.get("refresh") === "1";
      const cacheKey = `monitor:${windowKey}`;
      let snapshot = !bypassCache && adminCache ? adminCache.get(cacheKey) : undefined;
      if (!snapshot) {
        snapshot = monitor.getSnapshot({ window: windowKey, pool, store, config });
        adminCache?.set(cacheKey, snapshot, 3_000);
      }
      sendJson(res, 200, { ok: true, ...snapshot });
      return;
    }

    if (pathname === "/api/monitor/probe" && method === "POST") {
      if (!monitor) {
        sendJson(res, 503, { error: "Performance monitor is not available." });
        return;
      }
      const probe = await monitor.probeEgressIps({ store, pool, config });
      adminCache?.invalidateAll();
      sendJson(res, 200, { ok: true, ...probe });
      return;
    }

    sendJson(res, 404, { error: "Admin API endpoint not found." });
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 400;
    sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
  }
}
