import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { AdminResponseCache, handleAdminApi, sendJson } from "./admin-api.js";
import { AuthManager } from "./auth.js";
import { APP_NAME, APP_VERSION } from "./config.js";
import { GatewayStore } from "./db.js";
import { closeHttpClient } from "./http-client.js";
import { PkceManager } from "./pkce.js";
import { AccountPool } from "./pool.js";
import { handleOpenAiChatCompletions, handleOpenAiModels } from "./proxy.js";
import { PerformanceMonitor } from "./telemetry.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");

const INDEX_ASSET = { file: path.join(PUBLIC_DIR, "index.html"), type: "text/html; charset=utf-8", html: true };

const STATIC_ASSETS = new Map([
  ["/", INDEX_ASSET],
  ["/index.html", INDEX_ASSET],
  ["/accounts", INDEX_ASSET],
  ["/accounts/", INDEX_ASSET],
  ["/monitor", INDEX_ASSET],
  ["/monitor/", INDEX_ASSET],
  ["/models", INDEX_ASSET],
  ["/models/", INDEX_ASSET],
  ["/usage", INDEX_ASSET],
  ["/usage/", INDEX_ASSET],
  ["/gateway", INDEX_ASSET],
  ["/gateway/", INDEX_ASSET],
  ["/styles.css", { file: path.join(PUBLIC_DIR, "styles.css"), type: "text/css; charset=utf-8" }],
  ["/app.js", { file: path.join(PUBLIC_DIR, "app.js"), type: "application/javascript; charset=utf-8" }],
  ["/favicon.svg", { file: path.join(ROOT_DIR, "icon.svg"), type: "image/svg+xml" }],
  ["/icon.svg", { file: path.join(ROOT_DIR, "icon.svg"), type: "image/svg+xml" }],
]);

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

function readJsonBody(req, maxBytes, timing = null) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error(`Request body exceeds limit (${Math.round(maxBytes / 1024 / 1024)} MB).`);
        err.status = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (timing) timing.bodyReadyAt = Date.now();
      if (total === 0) {
        resolve({});
        return;
      }
      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
      chunks.length = 0;
      const raw = buf.toString("utf8");
      // Avoid allocating a multi-megabyte .trim() copy on large JSON bodies;
      // JSON.parse natively ignores leading/trailing whitespace (RFC 8259).
      if (raw.length <= 64 && raw.trim().length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("Malformed JSON request body.");
        err.status = 400;
        reject(err);
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function setCorsHeaders(res) {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  res.setHeader("access-control-allow-headers", "Authorization, Content-Type, X-Api-Key, X-Session-Id, X-Conversation-Id");
  res.setHeader("access-control-expose-headers", "X-Mistral-Vibe-Account, X-Mistral-Vibe-Account-Id, X-Mistral-Vibe-Bucket, X-Mistral-Vibe-Failovers, X-Mistral-Vibe-Hedged, X-Mistral-Vibe-Session, X-Mistral-Vibe-Offloaded-Images");
}

function proxyAdminRequest(req, res, target) {
  return new Promise((resolve) => {
    const headers = { ...req.headers, "x-mvg-internal": target.secret };
    delete headers["proxy-connection"];
    const upstreamReq = http.request(
      {
        hostname: target.hostname || "127.0.0.1",
        port: target.port,
        path: req.url,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        if (!res.headersSent) {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        }
        upstreamRes.pipe(res);
        upstreamRes.on("end", resolve);
        upstreamRes.on("error", () => {
          if (!res.writableEnded) res.end();
          resolve();
        });
      },
    );

    upstreamReq.on("error", (err) => {
      sendJson(res, 502, { error: `Admin coordinator unavailable: ${err.message}` });
      resolve();
    });

    req.on("aborted", () => {
      upstreamReq.destroy();
      resolve();
    });

    req.pipe(upstreamReq);
  });
}

export function createGatewayApp(config, options = {}) {
  const startedAt = Number(options.startedAt) || Date.now();
  const store = options.store ?? new GatewayStore(config);
  const auth = options.auth ?? new AuthManager(config, store);
  const pool = options.pool ?? new AccountPool(config, store);
  const pkce =
    options.pkce ??
    (options.adminProxyTarget
      ? null
      : new PkceManager(store, pool, {
          consoleBase: options.pkceConsoleBase,
        }));
  const adminCache = options.adminCache ?? new AdminResponseCache();
  const monitor =
    options.monitor ??
    (options.adminProxyTarget
      ? null
      : (() => {
          const m = new PerformanceMonitor();
          m.seedFromStore(store);
          return m;
        })());
  const adminProxyTarget = options.adminProxyTarget ?? null;
  const adminOnly = options.adminOnly === true;
  const hedgeDelayMs = options.hedgeDelayMs;
  const internalSecret = typeof options.internalSecret === "string" ? options.internalSecret : "";
  const manageStoreLifecycle = options.manageStoreLifecycle !== false && !options.store;

  // In-memory cache for static Web UI assets (avoids readFileSync per request)
  const staticAssetCache = new Map();
  const loadStaticAsset = (asset) => {
    let cached = staticAssetCache.get(asset.file);
    if (!cached) {
      cached = readFileSync(asset.file);
      staticAssetCache.set(asset.file, cached);
    }
    return cached;
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");

    const method = String(req.method ?? "GET").toUpperCase();
    const url = new URL(String(req.url ?? "/"), "http://localhost");
    const pathname = url.pathname;

    try {
      // --- Internal Primary-only Admin Server Guard -------------------------
      if (adminOnly) {
        if (internalSecret && req.headers["x-mvg-internal"] !== internalSecret) {
          sendJson(res, 403, { error: "Forbidden" });
          return;
        }
        if (!pathname.startsWith("/api/")) {
          sendJson(res, 404, { error: "Not found" });
          return;
        }
        const needsBody = method === "POST" || method === "PATCH" || method === "PUT";
        const body = needsBody ? await readJsonBody(req, 1024 * 1024) : undefined;
        await handleAdminApi(req, res, url, {
          config,
          store,
          auth,
          pool,
          pkce,
          monitor,
          body,
          startedAt,
          adminCache,
        });
        return;
      }

      // --- Health endpoint (Docker / K8s / LB) ------------------------------
      if (pathname === "/health" && (method === "GET" || method === "HEAD")) {
        const summary = pool.getPoolSummary();
        const payload = {
          ok: true,
          service: APP_NAME,
          version: APP_VERSION,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          pool: summary.counts,
        };
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(method === "HEAD" ? "" : JSON.stringify(payload));
        return;
      }

      // --- OpenAI-compatible Proxy Routes (/v1/*) ---------------------------
      if (pathname.startsWith("/v1/")) {
        setCorsHeaders(res);
        if (method === "OPTIONS") {
          res.writeHead(204);
          res.end();
          return;
        }
        if ((pathname === "/v1/models" || pathname === "/v1/models/") && method === "GET") {
          await handleOpenAiModels(req, res, { store, auth });
          return;
        }
        if ((pathname === "/v1/chat/completions" || pathname === "/v1/chat/completions/") && method === "POST") {
          // Authenticate BEFORE buffering/parsing up to 128 MB JSON bodies
          const authResult = auth.authenticateProxy(req);
          if (!authResult.ok) {
            sendJson(res, authResult.status, {
              error: {
                message: authResult.error,
                type: "invalid_request_error",
                param: null,
                code: "invalid_api_key",
              },
            });
            return;
          }
          const reqTiming = { bodyReadyAt: 0 };
          let body = await readJsonBody(req, config.maxBodyBytes, reqTiming);
          const proxyCtx = {
            config,
            store,
            pool,
            auth,
            authResult,
            monitor,
            body,
            bodyReadyAt: reqTiming.bodyReadyAt || Date.now(),
            hedgeDelayMs,
          };
          body = null;
          await handleOpenAiChatCompletions(req, res, proxyCtx);
          return;
        }
        sendJson(res, 404, {
          error: {
            message: `Unsupported OpenAI gateway route: ${method} ${pathname}`,
            type: "invalid_request_error",
            code: "not_found",
          },
        });
        return;
      }

      // --- Admin Dashboard API (/api/*) -------------------------------------
      if (pathname.startsWith("/api/")) {
        if (adminProxyTarget) {
          await proxyAdminRequest(req, res, adminProxyTarget);
          return;
        }
        const needsBody = method === "POST" || method === "PATCH" || method === "PUT";
        const body = needsBody ? await readJsonBody(req, 1024 * 1024) : undefined;
        await handleAdminApi(req, res, url, {
          config,
          store,
          auth,
          pool,
          pkce,
          monitor,
          body,
          startedAt,
          adminCache,
        });
        return;
      }

      // --- Static Web Dashboard UI ------------------------------------------
      const asset = STATIC_ASSETS.get(pathname);
      if (asset && (method === "GET" || method === "HEAD")) {
        const content = loadStaticAsset(asset);
        const headers = {
          "content-type": asset.type,
          "cache-control": "no-store",
        };
        if (asset.html) {
          headers["content-security-policy"] = CSP_HEADER;
          headers["x-frame-options"] = "DENY";
        }
        res.writeHead(200, headers);
        res.end(method === "HEAD" ? "" : content);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      const message = err instanceof Error ? err.message : String(err);
      if (pathname.startsWith("/v1/")) {
        sendJson(res, status, {
          error: { message, type: status >= 500 ? "server_error" : "invalid_request_error", code: null },
        });
      } else {
        sendJson(res, status, { error: message });
      }
    }
  });

  // Allow long-running streaming responses while rotating Keep-Alive sockets periodically
  // so cluster.SCHED_RR distributes traffic evenly across all workers instead of pinning.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  server.maxRequestsPerSocket = 200;

  // Lightweight native C++ event-loop delay sampler for standalone (single-process) mode.
  // In cluster mode, each worker reports its own event-loop delay inside metrics_batch IPC.
  let localEld = null;
  let localEldTimer = null;
  if (!adminOnly && !adminProxyTarget && monitor && typeof monitor.recordWorkerHealth === "function") {
    localEld = monitorEventLoopDelay({ resolution: 20 });
    localEld.enable();
    let localEldWindowStart = Date.now();
    let lastStable = { p99Ms: 0, maxMs: 0 };
    const reportLocalEld = () => {
      if (!localEld) return;
      const now = Date.now();
      const count = localEld.count;
      const curP99 = count > 0 && Number.isFinite(localEld.percentile(99)) ? Math.max(0, Math.round(localEld.percentile(99) / 1e6)) : 0;
      const curMax = count > 0 && Number.isFinite(localEld.max) ? Math.max(0, Math.round(localEld.max / 1e6)) : 0;
      const enough = count >= 100;
      const p99Ms = enough ? curP99 : lastStable.p99Ms || curP99;
      const maxMs = enough ? curMax : Math.max(lastStable.maxMs, curMax);
      if (now - localEldWindowStart >= 10_000) {
        lastStable = { p99Ms: curP99, maxMs: curMax };
        localEld.reset();
        localEldWindowStart = now;
      }
      monitor.recordWorkerHealth("standalone", { p99Ms, maxMs, at: now });
    };
    localEldTimer = setInterval(reportLocalEld, 3_000);
    if (typeof localEldTimer.unref === "function") localEldTimer.unref();
  }

  return {
    server,
    store,
    auth,
    pool,
    pkce,
    monitor,
    config,
    adminCache,
    async start(listenHost = config.host, listenPort = config.port) {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ port: listenPort, host: listenHost, backlog: 4096 }, () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (!adminOnly && !adminProxyTarget && options.enableBackgroundRefresh !== false) {
        pool.startBackgroundRefresh();
      }
      const addr = server.address();
      return typeof addr === "object" && addr ? addr : { address: listenHost, port: listenPort };
    },
    async stop() {
      if (localEldTimer !== null) {
        clearInterval(localEldTimer);
        localEldTimer = null;
      }
      if (localEld) {
        localEld.disable();
        localEld = null;
      }
      if (!adminOnly && !adminProxyTarget) {
        pool.stopBackgroundRefresh();
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
      await closeHttpClient();
      if (manageStoreLifecycle) {
        store.close();
      }
    },
  };
}
