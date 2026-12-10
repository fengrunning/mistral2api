import cluster from "node:cluster";
import { randomBytes } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { AdminResponseCache } from "./admin-api.js";
import { createGatewayApp } from "./app.js";
import { AuthManager } from "./auth.js";
import { APP_NAME, APP_VERSION } from "./config.js";
import { GatewayStore, normalizeQueuedRequest, sha256Hex } from "./db.js";
import { PkceManager } from "./pkce.js";
import { AccountPool } from "./pool.js";
import { PerformanceMonitor } from "./telemetry.js";

const WORKER_METRICS_FLUSH_MS = 500;
const WORKER_METRICS_THRESHOLD = 128;
const INFLIGHT_SYNC_MS = 50;
const PIN_BATCH_MS = 100;
const BUDGET_REFRESH_DEBOUNCE_MS = 10_000;
const BUDGET_SNAPSHOT_DEBOUNCE_MS = 300;
const SHUTDOWN_TIMEOUT_MS = 15_000;

function safeIpcSend(target, msg) {
  if (!target || typeof target.send !== "function") return false;
  if ("connected" in target && target.connected === false) return false;
  try {
    target.send(msg);
    return true;
  } catch {
    return false;
  }
}

function shallowEqualCounts(left, right) {
  const lKeys = Object.keys(left);
  const rKeys = Object.keys(right);
  if (lKeys.length !== rKeys.length) return false;
  for (const k of lKeys) {
    if (left[k] !== right[k]) return false;
  }
  return true;
}

/**
 * Zero-SQLite in-memory store mirror for cluster Worker processes.
 * Serves /v1/* and /health exclusively from RAM and batches metrics over IPC to Primary.
 */
export class WorkerMirrorStore {
  constructor(config, initialSnapshot, { onFlushRequest, onSetCooldown, onClearCooldown } = {}) {
    this.config = config;
    this.onFlushRequest = onFlushRequest ?? null;
    this.onSetCooldown = onSetCooldown ?? null;
    this.onClearCooldown = onClearCooldown ?? null;

    this.version = 0;
    this.settingsCache = {};
    this.accountsPublic = [];
    this.accountsWithSecrets = [];
    this.accountsById = new Map();
    this.accountsPublicById = new Map();
    this.servedModelsSetByAccount = new Map();
    this.enabledAccountCount = 0;
    this.proxyKeysByHash = new Map();
    this.storedModels = [];
    this.disabledModelIds = new Set();

    this.pendingRequests = [];
    this.pendingPerfSamples = [];
    this.dirtyLastUsedAccounts = new Map();
    this.dirtyLastUsedProxyKeys = new Map();

    if (initialSnapshot) {
      this.applySnapshot(initialSnapshot);
    }
  }

  applySnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    this.version = Number(snapshot.version) || this.version + 1;
    this.settingsCache = snapshot.settings ? { ...snapshot.settings } : {};
    this.storedModels = Array.isArray(snapshot.storedModels) ? snapshot.storedModels : [];
    this.disabledModelIds = new Set(Array.isArray(snapshot.disabledModelIds) ? snapshot.disabledModelIds : []);
    this.proxyKeysByHash = new Map(Array.isArray(snapshot.proxyKeys) ? snapshot.proxyKeys : []);

    const pubList = [];
    const secList = [];
    const byId = new Map();
    const pubById = new Map();
    const servedMap = new Map();
    let enabledCount = 0;

    for (const raw of Array.isArray(snapshot.accounts) ? snapshot.accounts : []) {
      const sec = { ...raw };
      const dirtyUsed = this.dirtyLastUsedAccounts.get(sec.id);
      if (dirtyUsed && dirtyUsed > (sec.lastUsedAt || 0)) {
        sec.lastUsedAt = dirtyUsed;
      }
      const pub = { ...sec };
      delete pub.apiKey;
      delete pub.studioApiKey;

      secList.push(sec);
      pubList.push(pub);
      byId.set(sec.id, sec);
      pubById.set(sec.id, pub);
      servedMap.set(sec.id, new Set(Array.isArray(sec.servedModels) ? sec.servedModels : []));
      if (sec.enabled && sec.apiKey) enabledCount += 1;
    }

    this.accountsWithSecrets = secList;
    this.accountsPublic = pubList;
    this.accountsById = byId;
    this.accountsPublicById = pubById;
    this.servedModelsSetByAccount = servedMap;
    this.enabledAccountCount = enabledCount;
  }

  applyRemoteCooldown(id, { until, reason = "", lastError = "" }) {
    const safeUntil = Math.max(0, Math.round(Number(until) || 0));
    const safeReason = String(reason);
    const safeError = String(lastError).slice(0, 500);
    const sec = this.accountsById.get(id);
    const pub = this.accountsPublicById.get(id);
    if (sec && pub) {
      sec.cooldownUntil = safeUntil;
      sec.cooldownReason = safeReason;
      sec.lastError = safeError;
      pub.cooldownUntil = safeUntil;
      pub.cooldownReason = safeReason;
      pub.lastError = safeError;
    }
  }

  applyRemoteClearCooldown(id) {
    const sec = this.accountsById.get(id);
    const pub = this.accountsPublicById.get(id);
    if (sec && pub) {
      sec.cooldownUntil = 0;
      sec.cooldownReason = "";
      sec.lastError = "";
      pub.cooldownUntil = 0;
      pub.cooldownReason = "";
      pub.lastError = "";
    }
  }

  getSettings() {
    return { ...this.settingsCache };
  }

  listAccounts({ includeSecrets = false } = {}) {
    const source = includeSecrets ? this.accountsWithSecrets : this.accountsPublic;
    return source.map((acc) => ({ ...acc }));
  }

  getAccount(id, { includeSecrets = false } = {}) {
    const map = includeSecrets ? this.accountsById : this.accountsPublicById;
    const acc = map.get(id);
    return acc ? { ...acc } : undefined;
  }

  getEnabledAccountCount() {
    return this.enabledAccountCount;
  }

  getAccountServedModelsSet(id) {
    return this.servedModelsSetByAccount.get(id) ?? null;
  }

  listStoredModels() {
    return this.storedModels;
  }

  listDisabledModelIds() {
    return this.disabledModelIds;
  }

  verifyProxyKey(rawKey) {
    if (typeof rawKey !== "string" || rawKey.length === 0) return null;
    const hash = sha256Hex(rawKey);
    const found = this.proxyKeysByHash.get(hash);
    if (!found || !found.enabled) return null;
    this.touchProxyKeyUsed(found.id);
    return { id: found.id, name: found.name };
  }

  touchAccountUsed(id, at = Date.now()) {
    if (!id) return;
    const ts = Number(at) || Date.now();
    const sec = this.accountsById.get(id);
    const pub = this.accountsPublicById.get(id);
    if (sec && ts > sec.lastUsedAt) sec.lastUsedAt = ts;
    if (pub && ts > pub.lastUsedAt) pub.lastUsedAt = ts;
    const prev = this.dirtyLastUsedAccounts.get(id) || 0;
    if (ts > prev) this.dirtyLastUsedAccounts.set(id, ts);
  }

  touchProxyKeyUsed(id, at = Date.now()) {
    if (!id) return;
    const ts = Number(at) || Date.now();
    const prev = this.dirtyLastUsedProxyKeys.get(id) || 0;
    if (ts > prev) this.dirtyLastUsedProxyKeys.set(id, ts);
  }

  setAccountCooldown(id, payload) {
    this.applyRemoteCooldown(id, payload);
    this.onSetCooldown?.(id, payload);
  }

  clearAccountCooldown(id) {
    const sec = this.accountsById.get(id);
    const pub = this.accountsPublicById.get(id);
    if (!sec || !pub) return undefined;
    if (sec.cooldownUntil === 0 && sec.cooldownReason === "" && sec.lastError === "") {
      return { ...pub };
    }
    this.applyRemoteClearCooldown(id);
    this.onClearCooldown?.(id);
    return { ...pub };
  }

  recordRequest(entry) {
    this.pendingRequests.push(normalizeQueuedRequest(entry));
    if (this.pendingRequests.length >= WORKER_METRICS_THRESHOLD) {
      this.onFlushRequest?.();
    }
  }

  recordPerfSample(sample) {
    if (!sample || typeof sample !== "object") return;
    this.pendingPerfSamples.push(sample);
  }

  drainMetricsBatch() {
    if (
      this.pendingRequests.length === 0 &&
      this.pendingPerfSamples.length === 0 &&
      this.dirtyLastUsedAccounts.size === 0 &&
      this.dirtyLastUsedProxyKeys.size === 0
    ) {
      return null;
    }
    const batch = {
      requests: this.pendingRequests,
      perfSamples: this.pendingPerfSamples,
      touchedAccounts: [...this.dirtyLastUsedAccounts.entries()],
      touchedProxyKeys: [...this.dirtyLastUsedProxyKeys.entries()],
    };
    this.pendingRequests = [];
    this.pendingPerfSamples = [];
    this.dirtyLastUsedAccounts = new Map();
    this.dirtyLastUsedProxyKeys = new Map();
    return batch;
  }

  close() {
    // No SQLite handle on workers
  }
}

/**
 * Primary coordinator process:
 * - Sole SQLite writer (batched transactions + hourly rollups)
 * - Serves internal /api/* admin routes (including PKCE and cached analytics)
 * - Synchronizes snapshots, cooldowns, session pins, and global inFlight counts across workers
 */
export async function runClusterPrimary(config, options = {}) {
  cluster.schedulingPolicy = cluster.SCHED_RR;

  const startedAt = Date.now();
  const internalSecret = randomBytes(24).toString("hex");
  const adminCache = new AdminResponseCache();
  const workersMeta = new Map(); // workerId -> { worker, index, inFlight }
  const lastBudgetRefreshAt = new Map();
  let shuttingDown = false;
  let suppressSnapshotBroadcast = false;
  let snapshotScheduled = false;
  let budgetSnapshotTimer = null;
  let inFlightDirty = false;
  const pendingPinBroadcasts = new Map(); // sessionId -> { accountId, expiresAt, sourceWorkerId }

  const broadcastToWorkers = (msg, excludeWorkerId = null) => {
    for (const [id, meta] of workersMeta) {
      if (excludeWorkerId !== null && id === excludeWorkerId) continue;
      safeIpcSend(meta.worker, msg);
    }
  };

  let store;
  const flushSnapshotBroadcast = () => {
    if (budgetSnapshotTimer !== null) {
      clearTimeout(budgetSnapshotTimer);
      budgetSnapshotTimer = null;
    }
    if (shuttingDown || !store) return;
    broadcastToWorkers({ type: "snapshot", snapshot: store.exportSnapshot() });
  };

  const scheduleSnapshotBroadcast = (reason = "state") => {
    if (shuttingDown) return;
    if (reason === "budget") {
      if (snapshotScheduled || budgetSnapshotTimer !== null) return;
      budgetSnapshotTimer = setTimeout(() => {
        budgetSnapshotTimer = null;
        flushSnapshotBroadcast();
      }, BUDGET_SNAPSHOT_DEBOUNCE_MS);
      if (typeof budgetSnapshotTimer.unref === "function") budgetSnapshotTimer.unref();
      return;
    }
    if (budgetSnapshotTimer !== null) {
      clearTimeout(budgetSnapshotTimer);
      budgetSnapshotTimer = null;
    }
    if (snapshotScheduled) return;
    snapshotScheduled = true;
    queueMicrotask(() => {
      snapshotScheduled = false;
      flushSnapshotBroadcast();
    });
  };

  store = new GatewayStore(config, {
    onStateChange(reason) {
      if (reason === "cooldown" && suppressSnapshotBroadcast) return;
      scheduleSnapshotBroadcast(reason);
    },
  });

  const auth = new AuthManager(config, store);
  const pool = new AccountPool(config, store, {
    clusterBridge: {
      onClearBucketCooldowns(accountId) {
        broadcastToWorkers({ type: "clear_bucket_cooldowns", accountId });
      },
      onClearSessions() {
        broadcastToWorkers({ type: "clear_sessions" });
      },
    },
  });
  const pkce = new PkceManager(store, pool, { consoleBase: options.pkceConsoleBase });
  const monitor = new PerformanceMonitor();
  monitor.seedFromStore(store);

  const adminApp = createGatewayApp(config, {
    store,
    auth,
    pool,
    pkce,
    monitor,
    adminCache,
    startedAt,
    adminOnly: true,
    internalSecret,
    manageStoreLifecycle: false,
  });

  const adminAddress = await adminApp.start("127.0.0.1", 0);
  if (options.enableBackgroundRefresh !== false) {
    pool.startBackgroundRefresh();
  }

  // Periodic global inFlight aggregation & broadcast (200ms, idle = 0 traffic)
  const inFlightTimer = setInterval(() => {
    if (!inFlightDirty || shuttingDown) return;
    inFlightDirty = false;

    const total = {};
    for (const meta of workersMeta.values()) {
      for (const [accId, count] of Object.entries(meta.inFlight)) {
        if (count > 0) total[accId] = (total[accId] || 0) + count;
      }
    }
    pool.applyPeerInFlight(total);

    for (const meta of workersMeta.values()) {
      const peer = {};
      for (const [accId, sum] of Object.entries(total)) {
        const own = meta.inFlight[accId] || 0;
        const diff = sum - own;
        if (diff > 0) peer[accId] = diff;
      }
      safeIpcSend(meta.worker, { type: "peer_inflight", counts: peer });
    }
  }, INFLIGHT_SYNC_MS);
  if (typeof inFlightTimer.unref === "function") inFlightTimer.unref();

  // Batch newly pinned sticky sessions across workers every 100ms
  const pinTimer = setInterval(() => {
    if (pendingPinBroadcasts.size === 0 || shuttingDown) return;
    const entries = [...pendingPinBroadcasts.entries()];
    pendingPinBroadcasts.clear();
    const pins = entries.map(([sessionId, info]) => [sessionId, info.accountId, info.expiresAt]);
    broadcastToWorkers({ type: "pin_sessions", pins });
  }, PIN_BATCH_MS);
  if (typeof pinTimer.unref === "function") pinTimer.unref();

  let readyResolve;
  let readyCount = 0;
  let publicAddress = { address: config.host, port: config.port };
  const targetWorkers = Math.max(1, config.workers);
  const allReady = new Promise((resolve) => {
    readyResolve = resolve;
  });

  const attachWorkerHandlers = (worker, index) => {
    workersMeta.set(worker.id, { worker, index, inFlight: {} });

    worker.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "hello") {
        safeIpcSend(worker, { type: "snapshot", snapshot: store.exportSnapshot() });
        return;
      }

      if (msg.type === "worker_ready") {
        if (msg.address) publicAddress = msg.address;
        readyCount += 1;
        if (readyCount >= targetWorkers && readyResolve) {
          const resolve = readyResolve;
          readyResolve = null;
          resolve();
        }
        return;
      }

      if (msg.type === "metrics_batch") {
        if (Array.isArray(msg.requests) && msg.requests.length > 0) {
          store.recordRequestBatch(msg.requests);
        }
        if (Array.isArray(msg.perfSamples) && msg.perfSamples.length > 0) {
          monitor.recordBatch(msg.perfSamples);
        }
        if (msg.workerHealth && typeof msg.workerHealth === "object") {
          monitor.recordWorkerHealth(worker.id, msg.workerHealth);
        }
        if (Array.isArray(msg.touchedAccounts)) {
          for (const [accId, ts] of msg.touchedAccounts) {
            store.touchAccountUsed(accId, ts);
          }
        }
        if (Array.isArray(msg.touchedProxyKeys)) {
          for (const [keyId, ts] of msg.touchedProxyKeys) {
            store.touchProxyKeyUsed(keyId, ts);
          }
        }
        return;
      }

      if (msg.type === "inflight_report") {
        const meta = workersMeta.get(worker.id);
        if (meta && msg.counts && typeof msg.counts === "object") {
          meta.inFlight = msg.counts;
          inFlightDirty = true;
        }
        return;
      }

      if (msg.type === "set_cooldown") {
        suppressSnapshotBroadcast = true;
        try {
          store.setAccountCooldown(msg.accountId, {
            until: msg.until,
            reason: msg.reason,
            lastError: msg.lastError,
          });
        } finally {
          suppressSnapshotBroadcast = false;
        }
        broadcastToWorkers(
          {
            type: "cooldown",
            accountId: msg.accountId,
            until: msg.until,
            reason: msg.reason,
            lastError: msg.lastError,
          },
          worker.id,
        );
        return;
      }

      if (msg.type === "clear_cooldown") {
        suppressSnapshotBroadcast = true;
        try {
          store.clearAccountCooldown(msg.accountId);
        } finally {
          suppressSnapshotBroadcast = false;
        }
        broadcastToWorkers({ type: "clear_cooldown", accountId: msg.accountId }, worker.id);
        return;
      }

      if (msg.type === "bucket_cooldown") {
        pool.applyRemoteBucketCooldown(msg.accountId, msg.bucket, msg.until);
        broadcastToWorkers(
          { type: "bucket_cooldown", accountId: msg.accountId, bucket: msg.bucket, until: msg.until },
          worker.id,
        );
        return;
      }

      if (msg.type === "model_block") {
        pool.applyRemoteModelBlock(msg.accountId, msg.modelId, msg.until);
        broadcastToWorkers(
          { type: "model_block", accountId: msg.accountId, modelId: msg.modelId, until: msg.until },
          worker.id,
        );
        return;
      }

      if (msg.type === "transient_failure") {
        let cooldownUntil = 0;
        suppressSnapshotBroadcast = true;
        try {
          cooldownUntil = pool.applyRemoteTransientFailure(msg.accountId, {
            reason: msg.reason,
            detail: msg.detail,
            at: msg.at,
            triggerCooldown: true,
          });
        } finally {
          suppressSnapshotBroadcast = false;
        }
        broadcastToWorkers(
          {
            type: "transient_failure",
            accountId: msg.accountId,
            reason: msg.reason,
            detail: msg.detail,
            at: msg.at,
          },
          worker.id,
        );
        if (cooldownUntil > Date.now()) {
          broadcastToWorkers({
            type: "cooldown",
            accountId: msg.accountId,
            until: cooldownUntil,
            reason: msg.reason,
            lastError: msg.detail,
          });
        }
        return;
      }

      if (msg.type === "clear_transient_streak") {
        pool.applyRemoteClearTransientStreak(msg.accountId);
        broadcastToWorkers({ type: "clear_transient_streak", accountId: msg.accountId }, worker.id);
        return;
      }

      if (msg.type === "rate_limits") {
        pool.applyRemoteRateLimits(msg.accountId, msg.limits);
        broadcastToWorkers(
          { type: "rate_limits", accountId: msg.accountId, limits: msg.limits },
          worker.id,
        );
        return;
      }

      if (msg.type === "pin_session") {
        pool.applyRemotePinSession(msg.sessionId, msg.accountId, msg.expiresAt);
        pendingPinBroadcasts.set(msg.sessionId, {
          accountId: msg.accountId,
          expiresAt: msg.expiresAt,
          sourceWorkerId: worker.id,
        });
        return;
      }

      if (msg.type === "refresh_budget") {
        const now = Date.now();
        const prev = lastBudgetRefreshAt.get(msg.accountId) || 0;
        if (now - prev >= BUDGET_REFRESH_DEBOUNCE_MS) {
          lastBudgetRefreshAt.set(msg.accountId, now);
          pool.refreshAccountBudget(msg.accountId, { force: true }).catch(() => {});
        }
      }
    });
  };

  const spawnWorker = (index) => {
    const worker = cluster.fork({
      ...process.env,
      MVG_CLUSTER_WORKER: "1",
      MVG_WORKER_INDEX: String(index),
      MVG_ADMIN_PORT: String(adminAddress.port),
      MVG_INTERNAL_SECRET: internalSecret,
      MVG_STARTED_AT: String(startedAt),
    });
    attachWorkerHandlers(worker, index);
    return worker;
  };

  cluster.on("exit", (worker, code, signal) => {
    const meta = workersMeta.get(worker.id);
    const index = meta?.index ?? 0;
    workersMeta.delete(worker.id);
    monitor.removeWorkerHealth(worker.id);
    inFlightDirty = true;
    if (!shuttingDown) {
      console.error(`Worker #${index} (pid ${worker.process.pid}) exited (${signal || code}), respawning...`);
      const respawnTimer = setTimeout(() => {
        if (!shuttingDown) spawnWorker(index);
      }, 500);
      if (typeof respawnTimer.unref === "function") respawnTimer.unref();
    }
  });

  for (let i = 0; i < targetWorkers; i += 1) {
    spawnWorker(i);
  }

  await allReady;

  const stop = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(inFlightTimer);
    clearInterval(pinTimer);
    if (budgetSnapshotTimer !== null) {
      clearTimeout(budgetSnapshotTimer);
      budgetSnapshotTimer = null;
    }
    pool.stopBackgroundRefresh();

    const activeWorkers = [...workersMeta.values()].map((m) => m.worker);
    if (activeWorkers.length > 0) {
      const waitExit = Promise.all(
        activeWorkers.map(
          (w) =>
            new Promise((resolve) => {
              if (w.isDead()) {
                resolve();
                return;
              }
              w.once("exit", resolve);
              safeIpcSend(w, { type: "shutdown" });
            }),
        ),
      );
      await Promise.race([
        waitExit,
        new Promise((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS)),
      ]);
      for (const w of activeWorkers) {
        if (!w.isDead()) {
          try {
            w.kill("SIGKILL");
          } catch {
            // Already dead
          }
        }
      }
    }

    await adminApp.stop();
    store.checkpoint();
    store.close();
  };

  const hostDisplay = publicAddress.address === "0.0.0.0" || publicAddress.address === "::" ? "localhost" : publicAddress.address;
  const baseUrl = `http://${hostDisplay}:${publicAddress.port}`;
  const poolSummary = pool.getPoolSummary();

  console.log(`\n${APP_NAME} v${APP_VERSION} listening on ${publicAddress.address}:${publicAddress.port}`);
  console.log(`  Cluster Mode  : ${targetWorkers} workers + 1 primary coordinator`);
  console.log(`  Web Dashboard : ${baseUrl}/`);
  console.log(`  OpenAI Base   : ${baseUrl}/v1`);
  console.log(`  Health Check  : ${baseUrl}/health`);
  console.log(`  SQLite DB     : ${config.dbPath}`);
  console.log(`  Account Pool  : ${poolSummary.counts.enabled} enabled / ${poolSummary.counts.total} total`);

  if (auth.generatedAdminToken) {
    console.log("");
    console.log("  ==================================================================");
    console.log("  FIRST BOOT — GENERATED ADMIN TOKEN (save this or set ADMIN_TOKEN):");
    console.log(`  ${auth.generatedAdminToken}`);
    console.log("  ==================================================================");
  }
  console.log("");

  return { address: publicAddress, stop, store, pool, auth };
}

/**
 * Worker process:
 * - Zero SQLite access; handles /v1/*, /health, and static assets purely from RAM
 * - Transparently proxies /api/* to Primary's internal loopback admin server
 */
export async function runClusterWorker(config) {
  const workerIndex = Number(process.env.MVG_WORKER_INDEX) || 0;
  const adminPort = Number(process.env.MVG_ADMIN_PORT) || 0;
  const internalSecret = String(process.env.MVG_INTERNAL_SECRET || "");
  const startedAt = Number(process.env.MVG_STARTED_AT) || Date.now();

  const initialSnapshot = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for initial snapshot from primary.")), 15_000);
    const onMsg = (msg) => {
      if (msg && msg.type === "snapshot") {
        clearTimeout(timer);
        process.off("message", onMsg);
        resolve(msg.snapshot);
      }
    };
    process.on("message", onMsg);
    safeIpcSend(process, { type: "hello" });
  });

  // Accumulate event-loop delay over a 10s window (~500 ticks at 20ms resolution) so
  // percentile(99) represents a true P99 rather than a single-tick 500ms MAX spike.
  const ELD_RESET_MS = 10_000;
  const ELD_REPORT_INTERVAL_MS = 3_000;
  const eld = monitorEventLoopDelay({ resolution: 20 });
  eld.enable();
  let eldWindowStartedAt = Date.now();
  let lastStableHealth = { p99Ms: 0, maxMs: 0 };
  let lastHealthSentAt = 0;
  const sampleWorkerHealth = (now = Date.now()) => {
    const count = eld.count;
    const curP99 = count > 0 && Number.isFinite(eld.percentile(99)) ? Math.max(0, Math.round(eld.percentile(99) / 1e6)) : 0;
    const curMax = count > 0 && Number.isFinite(eld.max) ? Math.max(0, Math.round(eld.max / 1e6)) : 0;
    const enoughSamples = count >= 100;
    const p99Ms = enoughSamples ? curP99 : lastStableHealth.p99Ms || curP99;
    const maxMs = enoughSamples ? curMax : Math.max(lastStableHealth.maxMs, curMax);
    if (now - eldWindowStartedAt >= ELD_RESET_MS) {
      lastStableHealth = { p99Ms: curP99, maxMs: curMax };
      eld.reset();
      eldWindowStartedAt = now;
    }
    return { p99Ms, maxMs, at: now };
  };

  let store;
  const flushMetrics = () => {
    if (!store) return;
    const now = Date.now();
    const batch = store.drainMetricsBatch();
    const shouldReportHealth = now - lastHealthSentAt >= ELD_REPORT_INTERVAL_MS;
    if (!batch && !shouldReportHealth) return;
    const workerHealth = shouldReportHealth ? sampleWorkerHealth(now) : undefined;
    if (workerHealth) lastHealthSentAt = now;
    safeIpcSend(process, {
      type: "metrics_batch",
      ...(batch || {}),
      ...(workerHealth ? { workerHealth } : {}),
    });
  };

  store = new WorkerMirrorStore(config, initialSnapshot, {
    onFlushRequest: flushMetrics,
    onSetCooldown(accountId, payload) {
      safeIpcSend(process, {
        type: "set_cooldown",
        accountId,
        until: payload.until,
        reason: payload.reason,
        lastError: payload.lastError,
      });
    },
    onClearCooldown(accountId) {
      safeIpcSend(process, { type: "clear_cooldown", accountId });
    },
  });

  const auth = new AuthManager(config, store, { proxyOnly: true });
  const pool = new AccountPool(config, store, {
    initialRrCursor: workerIndex * 7,
    clusterBridge: {
      onRateLimits(accountId, limits) {
        safeIpcSend(process, { type: "rate_limits", accountId, limits });
      },
      onBucketCooldown(accountId, bucket, until) {
        safeIpcSend(process, { type: "bucket_cooldown", accountId, bucket, until });
      },
      onModelBlock(accountId, modelId, until) {
        safeIpcSend(process, { type: "model_block", accountId, modelId, until });
      },
      onTransientFailure(accountId, { reason, detail, at }) {
        safeIpcSend(process, { type: "transient_failure", accountId, reason, detail, at });
      },
      onClearTransientStreak(accountId) {
        safeIpcSend(process, { type: "clear_transient_streak", accountId });
      },
      onPinSession(sessionId, accountId, expiresAt) {
        safeIpcSend(process, { type: "pin_session", sessionId, accountId, expiresAt });
      },
      onRefreshBudget(accountId) {
        safeIpcSend(process, { type: "refresh_budget", accountId });
      },
    },
  });

  const app = createGatewayApp(config, {
    store,
    auth,
    pool,
    monitor: {
      record(sample) {
        store.recordPerfSample(sample);
      },
    },
    startedAt,
    adminProxyTarget: {
      hostname: "127.0.0.1",
      port: adminPort,
      secret: internalSecret,
    },
    enableBackgroundRefresh: false,
  });

  const metricsTimer = setInterval(flushMetrics, WORKER_METRICS_FLUSH_MS);
  if (typeof metricsTimer.unref === "function") metricsTimer.unref();

  let lastReportedInFlight = {};
  const inFlightTimer = setInterval(() => {
    const current = pool.getLocalInFlightSnapshot();
    if (!shallowEqualCounts(current, lastReportedInFlight)) {
      lastReportedInFlight = current;
      safeIpcSend(process, { type: "inflight_report", counts: current });
    }
  }, INFLIGHT_SYNC_MS);
  if (typeof inFlightTimer.unref === "function") inFlightTimer.unref();

  let shuttingDown = false;
  const shutdownWorker = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(metricsTimer);
    clearInterval(inFlightTimer);
    eld.disable();
    try {
      const stopPromise = app.stop();
      await Promise.race([
        stopPromise,
        new Promise((resolve) =>
          setTimeout(() => {
            app.server.closeAllConnections?.();
            resolve();
          }, 10_000),
        ),
      ]);
      flushMetrics();
    } finally {
      process.exit(0);
    }
  };

  process.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "snapshot":
        store.applySnapshot(msg.snapshot);
        break;
      case "cooldown":
        store.applyRemoteCooldown(msg.accountId, msg);
        break;
      case "clear_cooldown":
        store.applyRemoteClearCooldown(msg.accountId);
        break;
      case "bucket_cooldown":
        pool.applyRemoteBucketCooldown(msg.accountId, msg.bucket, msg.until);
        break;
      case "model_block":
        pool.applyRemoteModelBlock(msg.accountId, msg.modelId, msg.until);
        break;
      case "transient_failure":
        pool.applyRemoteTransientFailure(msg.accountId, {
          reason: msg.reason,
          detail: msg.detail,
          at: msg.at,
        });
        break;
      case "clear_transient_streak":
        pool.applyRemoteClearTransientStreak(msg.accountId);
        break;
      case "clear_bucket_cooldowns":
        pool.applyRemoteClearBucketCooldowns(msg.accountId);
        break;
      case "rate_limits":
        pool.applyRemoteRateLimits(msg.accountId, msg.limits);
        break;
      case "pin_sessions":
        if (Array.isArray(msg.pins)) {
          for (const [sessionId, accountId, expiresAt] of msg.pins) {
            pool.applyRemotePinSession(sessionId, accountId, expiresAt);
          }
        }
        break;
      case "clear_sessions":
        pool.applyRemoteClearSessions();
        break;
      case "peer_inflight":
        pool.applyPeerInFlight(msg.counts);
        break;
      case "shutdown":
        void shutdownWorker();
        break;
      default:
        break;
    }
  });

  // Let Primary orchestrate graceful shutdown via IPC; ignore duplicate signals unless IPC dropped
  process.on("SIGINT", () => {
    if (!process.connected) void shutdownWorker();
  });
  process.on("SIGTERM", () => {
    if (!process.connected) void shutdownWorker();
  });
  process.on("disconnect", () => {
    void shutdownWorker();
  });

  const address = await app.start();
  safeIpcSend(process, { type: "worker_ready", address });
}
