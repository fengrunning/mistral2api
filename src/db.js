import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_BASE_URL, DEFAULT_GATEWAY_SETTINGS, LEGAL_KEY, normalizeGatewaySettings } from "./config.js";

const HOUR_MS = 3_600_000;
const FLUSH_BATCH_THRESHOLD = 256;
const MAX_TRACKED_SESSIONS = 50_000;

function deriveMasterKey(config) {
  if (config.encryptionKey && config.encryptionKey.length > 0) {
    if (/^[0-9a-fA-F]{64}$/.test(config.encryptionKey)) {
      return Buffer.from(config.encryptionKey, "hex");
    }
    return createHash("sha256").update(config.encryptionKey, "utf8").digest();
  }
  if (config.dbPath === ":memory:") {
    return randomBytes(32);
  }
  mkdirSync(config.dataDir, { recursive: true });
  const keyFile = path.join(config.dataDir, ".master.key");
  if (existsSync(keyFile)) {
    const raw = readFileSync(keyFile, "utf8").trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      return Buffer.from(raw, "hex");
    }
  }
  const generated = randomBytes(32);
  writeFileSync(keyFile, `${generated.toString("hex")}\n`, { mode: 0o600 });
  try {
    chmodSync(keyFile, 0o600);
  } catch {
    // Best effort on platforms that ignore POSIX file modes.
  }
  return generated;
}

export function maskSecret(value) {
  if (typeof value !== "string" || value.length === 0) return "";
  if (value.length <= 8) return `${value.slice(0, 2)}…${value.slice(-2)}`;
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

export function sha256Hex(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function calculateCacheHitRate(inputTokens, cacheReadTokens) {
  const promptTotal = Number(inputTokens) + Number(cacheReadTokens);
  if (!Number.isFinite(promptTotal) || promptTotal <= 0) return 0;
  return Math.min(1, Math.max(0, Number(cacheReadTokens) / promptTotal));
}

function normalizeUsageTotals(row) {
  const inputTokens = Number(row?.input_tokens ?? 0);
  const cacheReadTokens = Number(row?.cache_read_tokens ?? 0);
  const outputTokens = Number(row?.output_tokens ?? 0);
  const totalTokens = Number(row?.total_tokens ?? 0);
  return {
    requests: Number(row?.requests ?? 0),
    successRequests: Number(row?.success_requests ?? 0),
    errorRequests: Number(row?.error_requests ?? 0),
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens,
    cacheHitRate: calculateCacheHitRate(inputTokens, cacheReadTokens),
    costUsd: Number(row?.cost_usd ?? 0),
    unpricedTokens: Number(row?.unpriced_tokens ?? 0),
    avgLatencyMs: Math.round(Number(row?.avg_latency_ms ?? 0)),
  };
}

function normalizeRequestLog(r) {
  const inputTokens = Number(r.input_tokens);
  const cacheReadTokens = Number(r.cache_read_tokens);
  return {
    id: Number(r.id),
    createdAt: Number(r.created_at),
    sessionId: r.session_id,
    accountId: r.account_id,
    accountName: r.account_name,
    model: r.model,
    stream: r.stream === 1,
    status: Number(r.status),
    latencyMs: Number(r.latency_ms),
    firstTokenMs: Number(r.first_token_ms ?? 0),
    inputTokens,
    cacheReadTokens,
    outputTokens: Number(r.output_tokens),
    totalTokens: Number(r.total_tokens),
    cacheHitRate: calculateCacheHitRate(inputTokens, cacheReadTokens),
    costUsd: Number(r.cost_usd),
    error: r.error,
  };
}

export function normalizeQueuedRequest(entry) {
  return {
    createdAt: Number(entry.createdAt) || Date.now(),
    sessionId: String(entry.sessionId ?? ""),
    accountId: String(entry.accountId ?? ""),
    accountName: String(entry.accountName ?? ""),
    proxyKeyId: String(entry.proxyKeyId ?? ""),
    model: String(entry.model ?? ""),
    stream: entry.stream ? 1 : 0,
    status: Number(entry.status) || 0,
    latencyMs: Math.max(0, Math.round(Number(entry.latencyMs) || 0)),
    firstTokenMs: Math.max(0, Math.round(Number(entry.firstTokenMs) || 0)),
    inputTokens: Math.max(0, Math.round(Number(entry.inputTokens) || 0)),
    cacheReadTokens: Math.max(0, Math.round(Number(entry.cacheReadTokens) || 0)),
    outputTokens: Math.max(0, Math.round(Number(entry.outputTokens) || 0)),
    totalTokens: Math.max(0, Math.round(Number(entry.totalTokens) || 0)),
    costUsd: Number.isFinite(Number(entry.costUsd)) ? Number(entry.costUsd) : 0,
    unpricedTokens: Math.max(0, Math.round(Number(entry.unpricedTokens) || 0)),
    error: String(entry.error ?? "").slice(0, 600),
  };
}

function bucketHourOf(ts) {
  return Math.floor(ts / HOUR_MS) * HOUR_MS;
}

export class GatewayStore {
  constructor(config, options = {}) {
    this.config = config;
    this.onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : null;
    this.version = 1;
    this.closed = false;

    if (config.dbPath !== ":memory:") {
      mkdirSync(path.dirname(config.dbPath), { recursive: true });
    }
    this.masterKey = deriveMasterKey(config);
    this.db = new DatabaseSync(config.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -64000;
      PRAGMA wal_autocheckpoint = 1000;
      PRAGMA journal_size_limit = 67108864;
    `);

    // Hot-path in-memory caches (0 SQLite reads / 0 AES decrypts per proxy request)
    this.settingsCache = { ...DEFAULT_GATEWAY_SETTINGS };
    this.accountsPublic = [];
    this.accountsWithSecrets = [];
    this.accountsById = new Map();
    this.accountsPublicById = new Map();
    this.servedModelsSetByAccount = new Map();
    this.enabledAccountCount = 0;
    this.proxyKeysByHash = new Map();
    this.storedModels = [];
    this.disabledModelIds = new Set();

    // Batched async write queues (1 SQLite transaction per flush interval instead of 4 per request)
    this.pendingRequests = [];
    this.dirtyLastUsedAccounts = new Map();
    this.dirtyLastUsedProxyKeys = new Map();
    this.flushTimer = null;

    this.migrate();
    this.#prepareStatements();
    this.seedFromEnv();
    this.#reloadAllCaches();
    this.ensureAccountOutboundIps();
    this.#startFlushTimer();
  }

  #notifyStateChange(reason) {
    this.version += 1;
    if (this.onStateChange) {
      try {
        this.onStateChange(reason, this.version);
      } catch {
        // Best-effort observer notification
      }
    }
  }

  #prepareStatements() {
    this.stmts = {
      insertRequestLog: this.db.prepare(`
        INSERT INTO request_logs (
          created_at, session_id, account_id, account_name, proxy_key_id,
          model, stream, status, latency_ms, first_token_ms,
          input_tokens, cache_read_tokens, output_tokens, total_tokens,
          cost_usd, unpriced_tokens, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      upsertUsageHourly: this.db.prepare(`
        INSERT INTO usage_hourly (
          bucket_hour, model, account_id, account_name, proxy_key_id,
          requests, success_requests, error_requests,
          input_tokens, cache_read_tokens, output_tokens, total_tokens,
          cost_usd, unpriced_tokens, sum_latency_ms, last_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(bucket_hour, model, account_id, proxy_key_id) DO UPDATE SET
          account_name = CASE WHEN excluded.account_name != '' THEN excluded.account_name ELSE usage_hourly.account_name END,
          requests = usage_hourly.requests + excluded.requests,
          success_requests = usage_hourly.success_requests + excluded.success_requests,
          error_requests = usage_hourly.error_requests + excluded.error_requests,
          input_tokens = usage_hourly.input_tokens + excluded.input_tokens,
          cache_read_tokens = usage_hourly.cache_read_tokens + excluded.cache_read_tokens,
          output_tokens = usage_hourly.output_tokens + excluded.output_tokens,
          total_tokens = usage_hourly.total_tokens + excluded.total_tokens,
          cost_usd = usage_hourly.cost_usd + excluded.cost_usd,
          unpriced_tokens = usage_hourly.unpriced_tokens + excluded.unpriced_tokens,
          sum_latency_ms = usage_hourly.sum_latency_ms + excluded.sum_latency_ms,
          last_at = MAX(usage_hourly.last_at, excluded.last_at)
      `),
      selectSessionModels: this.db.prepare("SELECT models_json FROM usage_sessions WHERE session_id = ?"),
      upsertUsageSession: this.db.prepare(`
        INSERT INTO usage_sessions (
          session_id, requests, last_at,
          input_tokens, cache_read_tokens, output_tokens, total_tokens,
          cost_usd, unpriced_tokens, models_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          requests = usage_sessions.requests + excluded.requests,
          last_at = MAX(usage_sessions.last_at, excluded.last_at),
          input_tokens = usage_sessions.input_tokens + excluded.input_tokens,
          cache_read_tokens = usage_sessions.cache_read_tokens + excluded.cache_read_tokens,
          output_tokens = usage_sessions.output_tokens + excluded.output_tokens,
          total_tokens = usage_sessions.total_tokens + excluded.total_tokens,
          cost_usd = usage_sessions.cost_usd + excluded.cost_usd,
          unpriced_tokens = usage_sessions.unpriced_tokens + excluded.unpriced_tokens,
          models_json = excluded.models_json
      `),
      updateAccountLastUsed: this.db.prepare("UPDATE accounts SET last_used_at = MAX(last_used_at, ?) WHERE id = ?"),
      updateProxyKeyLastUsed: this.db.prepare("UPDATE proxy_keys SET last_used_at = MAX(last_used_at, ?) WHERE id = ?"),
      updateAccountCooldown: this.db.prepare(`
        UPDATE accounts
        SET cooldown_until = ?, cooldown_reason = ?, last_error = ?, updated_at = ?
        WHERE id = ?
      `),
      clearAccountCooldown: this.db.prepare(`
        UPDATE accounts
        SET cooldown_until = 0, cooldown_reason = '', last_error = '', updated_at = ?
        WHERE id = ?
      `),
    };
  }

  #startFlushTimer() {
    const interval = Number(this.config.logFlushIntervalMs);
    if (!Number.isFinite(interval) || interval <= 0) return;
    this.flushTimer = setInterval(() => {
      try {
        this.flushPendingWrites();
      } catch {
        // Best effort periodic flush
      }
    }, interval);
    if (typeof this.flushTimer.unref === "function") this.flushTimer.unref();
  }

  #reloadAllCaches() {
    this.#reloadSettingsCache();
    this.#reloadAccountsCache();
    this.#reloadProxyKeysCache();
    this.#reloadModelsCache();
  }

  #reloadSettingsCache() {
    const raw = safeJsonParse(this.getRawSetting("gateway_settings"), {});
    this.settingsCache = normalizeGatewaySettings({ ...DEFAULT_GATEWAY_SETTINGS, ...raw });
  }

  #reloadAccountsCache() {
    const rows = this.db.prepare("SELECT * FROM accounts ORDER BY priority ASC, created_at ASC").all();
    const pubList = [];
    const secList = [];
    const byId = new Map();
    const pubById = new Map();
    const servedMap = new Map();
    let enabledCount = 0;

    for (const row of rows) {
      const pub = this.#formatAccount(row, false);
      const sec = this.#formatAccount(row, true);
      const dirtyUsed = this.dirtyLastUsedAccounts.get(row.id);
      if (dirtyUsed && dirtyUsed > pub.lastUsedAt) {
        pub.lastUsedAt = dirtyUsed;
        sec.lastUsedAt = dirtyUsed;
      }
      pubList.push(pub);
      secList.push(sec);
      byId.set(row.id, sec);
      pubById.set(row.id, pub);
      servedMap.set(row.id, new Set(pub.servedModels));
      if (sec.enabled && sec.apiKey) enabledCount += 1;
    }

    this.accountsPublic = pubList;
    this.accountsWithSecrets = secList;
    this.accountsById = byId;
    this.accountsPublicById = pubById;
    this.servedModelsSetByAccount = servedMap;
    this.enabledAccountCount = enabledCount;
  }

  #reloadProxyKeysCache() {
    const rows = this.db.prepare("SELECT id, name, key_hash, enabled FROM proxy_keys").all();
    const map = new Map();
    for (const row of rows) {
      map.set(row.key_hash, {
        id: row.id,
        name: row.name,
        enabled: row.enabled === 1,
      });
    }
    this.proxyKeysByHash = map;
  }

  #reloadModelsCache() {
    const rows = this.db
      .prepare("SELECT * FROM discovered_models ORDER BY discovered DESC, id ASC")
      .all()
      .map((row) => {
        const levels = safeJsonParse(row.levels_json, []);
        const cost = safeJsonParse(row.cost_json, undefined);
        return {
          id: row.id,
          name: row.name,
          contextWindow: Number(row.context_window) || undefined,
          maxTokens: Number(row.max_tokens) || undefined,
          vision: row.vision === 1,
          reasoning: row.reasoning === 1,
          ...(Array.isArray(levels) && levels.length > 0 ? { levels } : {}),
          ...(cost !== undefined && cost !== null ? { cost } : {}),
          discovered: row.discovered === 1,
          enabled: row.enabled === 1,
          updatedAt: Number(row.updated_at) || 0,
        };
      });
    this.storedModels = rows;
    const disabled = new Set();
    for (const row of rows) {
      if (!row.enabled) disabled.add(row.id);
    }
    this.disabledModelIds = disabled;
  }

  exportSnapshot() {
    return {
      version: this.version,
      settings: { ...this.settingsCache },
      accounts: this.accountsWithSecrets.map((acc) => ({ ...acc })),
      proxyKeys: [...this.proxyKeysByHash.entries()],
      storedModels: this.storedModels,
      disabledModelIds: [...this.disabledModelIds],
    };
  }

  encrypt(plaintext) {
    if (typeof plaintext !== "string" || plaintext.length === 0) return "";
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.masterKey, iv);
    const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
  }

  decrypt(payload) {
    if (typeof payload !== "string" || payload.length === 0) return "";
    if (!payload.startsWith("v1:")) return payload;
    const parts = payload.split(":");
    if (parts.length !== 4) return "";
    try {
      const iv = Buffer.from(parts[1], "hex");
      const tag = Buffer.from(parts[2], "hex");
      const data = Buffer.from(parts[3], "hex");
      const decipher = createDecipheriv("aes-256-gcm", this.masterKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch {
      return "";
    }
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        base_url TEXT NOT NULL DEFAULT '${DEFAULT_BASE_URL}',
        outbound_ip TEXT NOT NULL DEFAULT '',
        api_key_enc TEXT NOT NULL,
        api_key_hint TEXT NOT NULL DEFAULT '',
        studio_key_enc TEXT NOT NULL DEFAULT '',
        studio_key_hint TEXT NOT NULL DEFAULT '',
        plan_name TEXT NOT NULL DEFAULT '',
        payg INTEGER NOT NULL DEFAULT 0,
        vibe_payg INTEGER NOT NULL DEFAULT 0,
        vibe_budget_json TEXT NOT NULL DEFAULT '',
        api_budget_json TEXT NOT NULL DEFAULT '',
        budget_updated_at INTEGER NOT NULL DEFAULT 0,
        budget_error TEXT NOT NULL DEFAULT '',
        served_models_json TEXT NOT NULL DEFAULT '[]',
        cooldown_until INTEGER NOT NULL DEFAULT 0,
        cooldown_reason TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '',
        last_used_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS proxy_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        key_enc TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_used_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS discovered_models (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        context_window INTEGER,
        max_tokens INTEGER,
        vision INTEGER NOT NULL DEFAULT 0,
        reasoning INTEGER NOT NULL DEFAULT 0,
        levels_json TEXT NOT NULL DEFAULT '[]',
        cost_json TEXT NOT NULL DEFAULT '',
        discovered INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS request_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        account_id TEXT NOT NULL DEFAULT '',
        account_name TEXT NOT NULL DEFAULT '',
        proxy_key_id TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL,
        stream INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        first_token_ms INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        unpriced_tokens INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_request_logs_created_at ON request_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_request_logs_session_id ON request_logs(session_id);
      CREATE INDEX IF NOT EXISTS idx_request_logs_account_id ON request_logs(account_id);
      CREATE INDEX IF NOT EXISTS idx_request_logs_model ON request_logs(model);

      CREATE TABLE IF NOT EXISTS usage_hourly (
        bucket_hour INTEGER NOT NULL,
        model TEXT NOT NULL,
        account_id TEXT NOT NULL,
        account_name TEXT NOT NULL DEFAULT '',
        proxy_key_id TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        success_requests INTEGER NOT NULL DEFAULT 0,
        error_requests INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        unpriced_tokens INTEGER NOT NULL DEFAULT 0,
        sum_latency_ms INTEGER NOT NULL DEFAULT 0,
        last_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (bucket_hour, model, account_id, proxy_key_id)
      );

      CREATE INDEX IF NOT EXISTS idx_usage_hourly_bucket ON usage_hourly(bucket_hour);

      CREATE TABLE IF NOT EXISTS usage_sessions (
        session_id TEXT PRIMARY KEY,
        requests INTEGER NOT NULL DEFAULT 0,
        last_at INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        unpriced_tokens INTEGER NOT NULL DEFAULT 0,
        models_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE INDEX IF NOT EXISTS idx_usage_sessions_last_at ON usage_sessions(last_at DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_sessions_cost ON usage_sessions(cost_usd DESC, total_tokens DESC);
    `);

    // Additive migration for existing DBs created before accounts.outbound_ip existed
    const accountCols = this.db.prepare("PRAGMA table_info(accounts)").all();
    if (!accountCols.some((c) => c.name === "outbound_ip")) {
      this.db.exec("ALTER TABLE accounts ADD COLUMN outbound_ip TEXT NOT NULL DEFAULT ''");
    }

    // Additive migration for existing DBs created before proxy_keys.key_enc existed
    const proxyKeyCols = this.db.prepare("PRAGMA table_info(proxy_keys)").all();
    if (!proxyKeyCols.some((c) => c.name === "key_enc")) {
      this.db.exec("ALTER TABLE proxy_keys ADD COLUMN key_enc TEXT NOT NULL DEFAULT ''");
    }

    // Additive migration for existing DBs created before first-token latency tracking
    const requestLogCols = this.db.prepare("PRAGMA table_info(request_logs)").all();
    if (!requestLogCols.some((c) => c.name === "first_token_ms")) {
      this.db.exec("ALTER TABLE request_logs ADD COLUMN first_token_ms INTEGER NOT NULL DEFAULT 0");
    }

    // One-time backfill of hourly & session rollups when upgrading an existing DB
    const rollupMigrated = this.getRawSetting("usage_rollups_v1");
    if (rollupMigrated !== "1") {
      const existingCount = Number(this.db.prepare("SELECT COUNT(*) AS cnt FROM request_logs").get()?.cnt ?? 0);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (existingCount > 0) {
          this.db.exec(`
            INSERT OR REPLACE INTO usage_hourly (
              bucket_hour, model, account_id, account_name, proxy_key_id,
              requests, success_requests, error_requests,
              input_tokens, cache_read_tokens, output_tokens, total_tokens,
              cost_usd, unpriced_tokens, sum_latency_ms, last_at
            )
            SELECT
              CAST(created_at / ${HOUR_MS} AS INTEGER) * ${HOUR_MS} AS bucket_hour,
              model,
              account_id,
              COALESCE(MAX(account_name), '') AS account_name,
              proxy_key_id,
              COUNT(*) AS requests,
              SUM(CASE WHEN status >= 200 AND status < 300 THEN 1 ELSE 0 END) AS success_requests,
              SUM(CASE WHEN status < 200 OR status >= 300 THEN 1 ELSE 0 END) AS error_requests,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(cost_usd), 0) AS cost_usd,
              COALESCE(SUM(unpriced_tokens), 0) AS unpriced_tokens,
              COALESCE(SUM(latency_ms), 0) AS sum_latency_ms,
              COALESCE(MAX(created_at), 0) AS last_at
            FROM request_logs
            GROUP BY bucket_hour, model, account_id, proxy_key_id;

            INSERT OR REPLACE INTO usage_sessions (
              session_id, requests, last_at,
              input_tokens, cache_read_tokens, output_tokens, total_tokens,
              cost_usd, unpriced_tokens, models_json
            )
            SELECT
              session_id,
              COUNT(*) AS requests,
              COALESCE(MAX(created_at), 0) AS last_at,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(cost_usd), 0) AS cost_usd,
              COALESCE(SUM(unpriced_tokens), 0) AS unpriced_tokens,
              json_group_array(DISTINCT model) AS models_json
            FROM request_logs
            WHERE session_id != ''
            GROUP BY session_id;
          `);
        }
        this.setRawSetting("usage_rollups_v1", "1");
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
  }

  seedFromEnv() {
    if (!this.config.seedApiKey) return;
    const countRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM accounts").get();
    if (Number(countRow?.cnt ?? 0) > 0) return;
    if (!LEGAL_KEY.test(this.config.seedApiKey)) return;
    this.createAccount({
      name: "Default (env)",
      apiKey: this.config.seedApiKey,
      studioApiKey: LEGAL_KEY.test(this.config.seedStudioApiKey) ? this.config.seedStudioApiKey : "",
      baseURL: this.config.seedBaseURL || DEFAULT_BASE_URL,
      enabled: true,
      priority: 100,
    });
  }

  /* --- settings ----------------------------------------------------------- */

  getRawSetting(key) {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    return row ? String(row.value) : undefined;
  }

  setRawSetting(key, value) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, String(value), now);
  }

  getSettings() {
    return { ...this.settingsCache };
  }

  updateSettings(patch) {
    const current = this.getSettings();
    const next = normalizeGatewaySettings({ ...current, ...patch });
    this.setRawSetting("gateway_settings", JSON.stringify(next));
    this.settingsCache = next;
    this.#notifyStateChange("settings");
    return { ...next };
  }

  /* --- accounts ----------------------------------------------------------- */

  #formatAccount(row, includeSecrets = false) {
    if (!row) return undefined;
    const base = {
      id: row.id,
      name: row.name,
      enabled: row.enabled === 1,
      priority: Number(row.priority),
      baseURL: row.base_url || DEFAULT_BASE_URL,
      outboundIp: row.outbound_ip || "",
      hasApiKey: row.api_key_enc.length > 0,
      apiKeyHint: row.api_key_hint || "",
      hasStudioKey: row.studio_key_enc.length > 0,
      studioKeyHint: row.studio_key_hint || "",
      plan: row.plan_name || "",
      payg: row.payg === 1,
      vibePayg: row.vibe_payg === 1,
      vibe: safeJsonParse(row.vibe_budget_json, null),
      apiMeter: safeJsonParse(row.api_budget_json, null),
      budgetUpdatedAt: Number(row.budget_updated_at) || 0,
      budgetError: row.budget_error || "",
      servedModels: safeJsonParse(row.served_models_json, []),
      cooldownUntil: Number(row.cooldown_until) || 0,
      cooldownReason: row.cooldown_reason || "",
      lastError: row.last_error || "",
      lastUsedAt: Number(row.last_used_at) || 0,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
    if (includeSecrets) {
      base.apiKey = this.decrypt(row.api_key_enc);
      base.studioApiKey = this.decrypt(row.studio_key_enc);
    }
    return base;
  }

  listAccounts({ includeSecrets = false } = {}) {
    const source = includeSecrets ? this.accountsWithSecrets : this.accountsPublic;
    return source.map((acc) => ({ ...acc }));
  }

  getEnabledAccountCount() {
    return this.enabledAccountCount;
  }

  getAccountServedModelsSet(id) {
    return this.servedModelsSetByAccount.get(id) ?? null;
  }

  getAccount(id, { includeSecrets = false } = {}) {
    const map = includeSecrets ? this.accountsById : this.accountsPublicById;
    const acc = map.get(id);
    return acc ? { ...acc } : undefined;
  }

  #isAccountBothSnapshotsExhausted(acc) {
    const vibePct = acc.vibe?.percent;
    const apiPct = acc.apiMeter?.percent;
    const vibeFull = typeof vibePct === "number" && !acc.vibe?.paygEnabled && !acc.vibePayg && vibePct >= 99.9;
    const apiFull = typeof apiPct === "number" && !acc.apiMeter?.paygEnabled && !acc.payg && apiPct >= 99.9;
    return vibeFull && apiFull;
  }

  pickLeastUsedOutboundIp(poolIps = this.config.outboundIps) {
    const ips = Array.isArray(poolIps) ? poolIps.filter((ip) => isIP(String(ip || "").trim()) > 0) : [];
    if (ips.length === 0) return "";
    const stats = new Map(ips.map((ip, index) => [ip, { ip, index, active: 0, enabled: 0, total: 0 }]));
    for (const acc of this.accountsPublic) {
      const stat = stats.get(acc.outboundIp);
      if (!stat) continue;
      stat.total += 1;
      if (acc.enabled) {
        stat.enabled += 1;
        if (!this.#isAccountBothSnapshotsExhausted(acc)) stat.active += 1;
      }
    }
    const ordered = [...stats.values()].sort(
      (a, b) => a.active - b.active || a.enabled - b.enabled || a.total - b.total || a.index - b.index,
    );
    return ordered[0]?.ip || "";
  }

  /**
   * Permanently bind a fixed outbound IP to every account that does not yet have one,
   * and automatically reassign accounts whose saved outbound IP was removed from
   * `config.outboundIps` so dead/removed egress IPs never stay stuck in SQLite.
   * Existing accounts with a still-valid outbound_ip are never reassigned when adding new IPs.
   */
  ensureAccountOutboundIps() {
    const ips = Array.isArray(this.config.outboundIps) ? this.config.outboundIps : [];
    if (ips.length === 0) return 0;
    const allowed = new Set(ips);
    const needsAssign = this.accountsPublic.filter((acc) => !acc.outboundIp || !allowed.has(acc.outboundIp));
    if (needsAssign.length === 0) return 0;

    // Assign active (enabled & non-exhausted) accounts first so live traffic splits evenly
    const orderedUnassigned = [...needsAssign].sort((a, b) => {
      const rank = (acc) => (!acc.enabled ? 2 : this.#isAccountBothSnapshotsExhausted(acc) ? 1 : 0);
      return rank(a) - rank(b) || a.priority - b.priority || a.createdAt - b.createdAt;
    });

    const stats = new Map(ips.map((ip, index) => [ip, { ip, index, active: 0, enabled: 0, total: 0 }]));
    for (const acc of this.accountsPublic) {
      const stat = stats.get(acc.outboundIp);
      if (!stat) continue;
      stat.total += 1;
      if (acc.enabled) {
        stat.enabled += 1;
        if (!this.#isAccountBothSnapshotsExhausted(acc)) stat.active += 1;
      }
    }

    const now = Date.now();
    const stmt = this.db.prepare("UPDATE accounts SET outbound_ip = ?, updated_at = ? WHERE id = ? AND outbound_ip = ?");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const acc of orderedUnassigned) {
        const chosen = [...stats.values()].sort(
          (a, b) => a.active - b.active || a.enabled - b.enabled || a.total - b.total || a.index - b.index,
        )[0];
        if (!chosen) break;
        stmt.run(chosen.ip, now, acc.id, acc.outboundIp || "");
        chosen.total += 1;
        if (acc.enabled) {
          chosen.enabled += 1;
          if (!this.#isAccountBothSnapshotsExhausted(acc)) chosen.active += 1;
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.#reloadAccountsCache();
    this.#notifyStateChange("accounts");
    return orderedUnassigned.length;
  }

  createAccount({
    name,
    apiKey,
    studioApiKey = "",
    baseURL = DEFAULT_BASE_URL,
    outboundIp = "",
    enabled = true,
    priority = 100,
  }) {
    const cleanKey = String(apiKey ?? "").trim();
    if (!cleanKey || !LEGAL_KEY.test(cleanKey)) {
      throw new Error("A valid Mistral Vibe API key is required.");
    }
    const cleanStudio = String(studioApiKey ?? "").trim();
    if (cleanStudio.length > 0 && !LEGAL_KEY.test(cleanStudio)) {
      throw new Error("Studio API key contains invalid characters.");
    }
    const cleanName = String(name ?? "").trim() || `Account ${maskSecret(cleanKey)}`;
    const cleanBase = String(baseURL ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, "") || DEFAULT_BASE_URL;
    let cleanOutboundIp = String(outboundIp ?? "").trim();
    if (cleanOutboundIp.length > 0) {
      if (isIP(cleanOutboundIp) === 0) {
        throw new Error("Outbound IP must be a valid IPv4 or IPv6 address.");
      }
    } else if (Array.isArray(this.config.outboundIps) && this.config.outboundIps.length > 0) {
      cleanOutboundIp = this.pickLeastUsedOutboundIp();
    }
    const cleanPriority = Number.isFinite(Number(priority)) ? Math.round(Number(priority)) : 100;
    const now = Date.now();
    const id = `acc_${randomUUID().slice(0, 12)}`;

    this.db
      .prepare(
        `INSERT INTO accounts (
          id, name, enabled, priority, base_url, outbound_ip,
          api_key_enc, api_key_hint, studio_key_enc, studio_key_hint,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        cleanName,
        enabled ? 1 : 0,
        cleanPriority,
        cleanBase,
        cleanOutboundIp,
        this.encrypt(cleanKey),
        maskSecret(cleanKey),
        cleanStudio ? this.encrypt(cleanStudio) : "",
        cleanStudio ? maskSecret(cleanStudio) : "",
        now,
        now,
      );

    this.#reloadAccountsCache();
    this.#notifyStateChange("accounts");
    return this.getAccount(id);
  }

  updateAccount(id, patch) {
    const existing = this.db.prepare("SELECT * FROM accounts WHERE id = ?").get(id);
    if (!existing) return undefined;

    const updates = [];
    const params = [];

    if (typeof patch.name === "string" && patch.name.trim().length > 0) {
      updates.push("name = ?");
      params.push(patch.name.trim());
    }
    if (typeof patch.enabled === "boolean") {
      updates.push("enabled = ?");
      params.push(patch.enabled ? 1 : 0);
    }
    if (patch.priority !== undefined && Number.isFinite(Number(patch.priority))) {
      updates.push("priority = ?");
      params.push(Math.round(Number(patch.priority)));
    }
    if (typeof patch.baseURL === "string" && patch.baseURL.trim().length > 0) {
      updates.push("base_url = ?");
      params.push(patch.baseURL.trim().replace(/\/+$/, ""));
    }
    if (typeof patch.outboundIp === "string") {
      const cleanIp = patch.outboundIp.trim();
      if (cleanIp.length > 0) {
        if (isIP(cleanIp) === 0) {
          throw new Error("Outbound IP must be a valid IPv4 or IPv6 address.");
        }
        updates.push("outbound_ip = ?");
        params.push(cleanIp);
      } else if (!Array.isArray(this.config.outboundIps) || this.config.outboundIps.length === 0) {
        updates.push("outbound_ip = ?");
        params.push("");
      } else if (!existing.outbound_ip) {
        updates.push("outbound_ip = ?");
        params.push(this.pickLeastUsedOutboundIp());
      }
    }
    if (typeof patch.apiKey === "string" && patch.apiKey.trim().length > 0) {
      const cleanKey = patch.apiKey.trim();
      if (!LEGAL_KEY.test(cleanKey)) {
        throw new Error("API key contains spaces or non-printable characters.");
      }
      updates.push("api_key_enc = ?", "api_key_hint = ?", "cooldown_until = 0", "cooldown_reason = ''", "last_error = ''");
      params.push(this.encrypt(cleanKey), maskSecret(cleanKey));
    }
    if (typeof patch.studioApiKey === "string") {
      const cleanStudio = patch.studioApiKey.trim();
      if (cleanStudio.length > 0 && !LEGAL_KEY.test(cleanStudio)) {
        throw new Error("Studio API key contains spaces or non-printable characters.");
      }
      updates.push("studio_key_enc = ?", "studio_key_hint = ?");
      params.push(cleanStudio ? this.encrypt(cleanStudio) : "", cleanStudio ? maskSecret(cleanStudio) : "");
    }

    if (updates.length === 0) return this.getAccount(id);
    updates.push("updated_at = ?");
    params.push(Date.now(), id);

    this.db.prepare(`UPDATE accounts SET ${updates.join(", ")} WHERE id = ?`).run(...params);
    this.#reloadAccountsCache();
    this.#notifyStateChange("accounts");
    return this.getAccount(id);
  }

  deleteAccount(id) {
    const info = this.db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
    if (info.changes > 0) {
      this.dirtyLastUsedAccounts.delete(id);
      this.#reloadAccountsCache();
      this.#notifyStateChange("accounts");
      return true;
    }
    return false;
  }

  updateAccountBudget(id, snapshot) {
    const now = Number(snapshot.at) || Date.now();
    const errorMsg = [...new Set([snapshot.subscriptionError, snapshot.budgetError].filter(Boolean))].join("; ");
    const hasPayg = snapshot.payg !== undefined;
    const hasVibePayg = snapshot.vibePayg !== undefined;
    const hasVibe = snapshot.vibe !== undefined;
    const hasApiMeter = snapshot.apiMeter !== undefined;
    const vibeJson = snapshot.vibe === null ? "" : JSON.stringify(snapshot.vibe);
    const apiMeterJson = snapshot.apiMeter === null ? "" : JSON.stringify(snapshot.apiMeter);
    this.db
      .prepare(
        `UPDATE accounts
         SET plan_name = COALESCE(?, plan_name),
             payg = CASE WHEN ? = 1 THEN ? ELSE payg END,
             vibe_payg = CASE WHEN ? = 1 THEN ? ELSE vibe_payg END,
             vibe_budget_json = CASE WHEN ? = 1 THEN ? ELSE vibe_budget_json END,
             api_budget_json = CASE WHEN ? = 1 THEN ? ELSE api_budget_json END,
             budget_updated_at = ?,
             budget_error = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        typeof snapshot.plan === "string" ? snapshot.plan : null,
        hasPayg ? 1 : 0,
        snapshot.payg ? 1 : 0,
        hasVibePayg ? 1 : 0,
        snapshot.vibePayg ? 1 : 0,
        hasVibe ? 1 : 0,
        hasVibe ? vibeJson : null,
        hasApiMeter ? 1 : 0,
        hasApiMeter ? apiMeterJson : null,
        now,
        errorMsg,
        now,
        id,
      );
    const sec = this.accountsById.get(id);
    const pub = this.accountsPublicById.get(id);
    if (sec && pub) {
      if (typeof snapshot.plan === "string") {
        sec.plan = snapshot.plan;
        pub.plan = snapshot.plan;
      }
      if (hasPayg) {
        const paygVal = Boolean(snapshot.payg);
        sec.payg = paygVal;
        pub.payg = paygVal;
      }
      if (hasVibePayg) {
        const vibePaygVal = Boolean(snapshot.vibePayg);
        sec.vibePayg = vibePaygVal;
        pub.vibePayg = vibePaygVal;
      }
      if (hasVibe) {
        sec.vibe = snapshot.vibe === null ? null : { ...snapshot.vibe };
        pub.vibe = snapshot.vibe === null ? null : { ...snapshot.vibe };
      }
      if (hasApiMeter) {
        sec.apiMeter = snapshot.apiMeter === null ? null : { ...snapshot.apiMeter };
        pub.apiMeter = snapshot.apiMeter === null ? null : { ...snapshot.apiMeter };
      }
      sec.budgetUpdatedAt = now;
      pub.budgetUpdatedAt = now;
      sec.budgetError = errorMsg;
      pub.budgetError = errorMsg;
      sec.updatedAt = now;
      pub.updatedAt = now;
    } else {
      this.#reloadAccountsCache();
    }
    this.#notifyStateChange("budget");
    return this.getAccount(id);
  }

  updateAccountServedModels(id, servedModels) {
    const list = Array.isArray(servedModels) ? [...new Set(servedModels.filter((x) => typeof x === "string" && x.length > 0))] : [];
    const now = Date.now();
    this.db
      .prepare("UPDATE accounts SET served_models_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(list), now, id);
    const sec = this.accountsById.get(id);
    const pub = this.accountsPublicById.get(id);
    if (sec && pub) {
      sec.servedModels = list;
      pub.servedModels = list;
      sec.updatedAt = now;
      pub.updatedAt = now;
      this.servedModelsSetByAccount.set(id, new Set(list));
    } else {
      this.#reloadAccountsCache();
    }
    this.#notifyStateChange("accounts");
    return this.getAccount(id);
  }

  setAccountCooldown(id, { until, reason = "", lastError = "" }) {
    const safeUntil = Math.max(0, Math.round(Number(until) || 0));
    const safeReason = String(reason);
    const safeError = String(lastError).slice(0, 500);
    const now = Date.now();
    this.stmts.updateAccountCooldown.run(safeUntil, safeReason, safeError, now, id);
    const sec = this.accountsById.get(id);
    const pub = this.accountsPublicById.get(id);
    if (sec && pub) {
      sec.cooldownUntil = safeUntil;
      sec.cooldownReason = safeReason;
      sec.lastError = safeError;
      sec.updatedAt = now;
      pub.cooldownUntil = safeUntil;
      pub.cooldownReason = safeReason;
      pub.lastError = safeError;
      pub.updatedAt = now;
    }
    this.#notifyStateChange("cooldown");
  }

  clearAccountCooldown(id) {
    const sec = this.accountsById.get(id);
    const pub = this.accountsPublicById.get(id);
    if (!sec || !pub) return undefined;
    // Fast no-op when the account is already healthy — avoids a synchronous DB write on every 200 response
    if (sec.cooldownUntil === 0 && sec.cooldownReason === "" && sec.lastError === "") {
      return { ...pub };
    }
    const now = Date.now();
    this.stmts.clearAccountCooldown.run(now, id);
    sec.cooldownUntil = 0;
    sec.cooldownReason = "";
    sec.lastError = "";
    sec.updatedAt = now;
    pub.cooldownUntil = 0;
    pub.cooldownReason = "";
    pub.lastError = "";
    pub.updatedAt = now;
    this.#notifyStateChange("cooldown");
    return { ...pub };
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

  /* --- proxy keys --------------------------------------------------------- */

  listProxyKeys() {
    this.flushPendingWrites();
    return this.db
      .prepare("SELECT id, name, key_prefix, key_enc, enabled, last_used_at, created_at FROM proxy_keys ORDER BY created_at DESC")
      .all()
      .map((row) => {
        const secret = row.key_enc ? this.decrypt(row.key_enc) : "";
        return {
          id: row.id,
          name: row.name,
          keyPrefix: row.key_prefix,
          secret,
          canCopy: secret.length > 0,
          enabled: row.enabled === 1,
          lastUsedAt: Number(row.last_used_at) || 0,
          createdAt: Number(row.created_at) || 0,
        };
      });
  }

  createProxyKey({ name }) {
    const cleanName = String(name ?? "").trim() || "Gateway API Key";
    const id = `key_${randomUUID().slice(0, 12)}`;
    const plaintext = `mvg-${randomBytes(24).toString("base64url")}`;
    const keyPrefix = `${plaintext.slice(0, 10)}…${plaintext.slice(-4)}`;
    const keyHash = sha256Hex(plaintext);
    const keyEnc = this.encrypt(plaintext);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO proxy_keys (id, name, key_prefix, key_hash, key_enc, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(id, cleanName, keyPrefix, keyHash, keyEnc, now);
    this.#reloadProxyKeysCache();
    this.#notifyStateChange("proxy_keys");
    return {
      plaintext,
      record: { id, name: cleanName, keyPrefix, secret: plaintext, canCopy: true, enabled: true, lastUsedAt: 0, createdAt: now },
    };
  }

  toggleProxyKey(id, enabled) {
    const info = this.db.prepare("UPDATE proxy_keys SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
    if (info.changes > 0) {
      this.#reloadProxyKeysCache();
      this.#notifyStateChange("proxy_keys");
      return true;
    }
    return false;
  }

  deleteProxyKey(id) {
    const info = this.db.prepare("DELETE FROM proxy_keys WHERE id = ?").run(id);
    if (info.changes > 0) {
      this.dirtyLastUsedProxyKeys.delete(id);
      this.#reloadProxyKeysCache();
      this.#notifyStateChange("proxy_keys");
      return true;
    }
    return false;
  }

  verifyProxyKey(rawKey) {
    if (typeof rawKey !== "string" || rawKey.length === 0) return null;
    const hash = sha256Hex(rawKey);
    const found = this.proxyKeysByHash.get(hash);
    if (!found || !found.enabled) return null;
    this.touchProxyKeyUsed(found.id);
    return { id: found.id, name: found.name };
  }

  getActiveProxyKeyCount() {
    let count = 0;
    for (const key of this.proxyKeysByHash.values()) {
      if (key.enabled) count += 1;
    }
    return count;
  }

  /* --- discovered models -------------------------------------------------- */

  listStoredModels() {
    return this.storedModels;
  }

  upsertModels(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return;
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO discovered_models (
        id, name, context_window, max_tokens, vision, reasoning,
        levels_json, cost_json, discovered, enabled, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        context_window = COALESCE(excluded.context_window, discovered_models.context_window),
        max_tokens = COALESCE(excluded.max_tokens, discovered_models.max_tokens),
        vision = excluded.vision,
        reasoning = excluded.reasoning,
        levels_json = excluded.levels_json,
        cost_json = CASE WHEN excluded.cost_json != '' THEN excluded.cost_json ELSE discovered_models.cost_json END,
        discovered = excluded.discovered,
        updated_at = excluded.updated_at
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) {
        if (!row || typeof row.id !== "string" || row.id.length === 0) continue;
        const vision =
          row.vision === true ||
          row.image === true ||
          (Array.isArray(row.inputModalities) && row.inputModalities.includes("image"));
        const levels = Array.isArray(row.levels) ? row.levels : [];
        const reasoning = row.reasoning === true || levels.length > 0;
        stmt.run(
          row.id,
          typeof row.name === "string" && row.name.length > 0 ? row.name : row.id,
          Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0 ? row.contextWindow : null,
          Number.isSafeInteger(row.maxTokens) && row.maxTokens > 0 ? row.maxTokens : null,
          vision ? 1 : 0,
          reasoning ? 1 : 0,
          JSON.stringify(levels),
          row.cost ? JSON.stringify(row.cost) : "",
          row.discovered === true ? 1 : 0,
          now,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.#reloadModelsCache();
    this.#notifyStateChange("models");
  }

  setModelEnabled(id, enabled) {
    const existing = this.db.prepare("SELECT id FROM discovered_models WHERE id = ?").get(id);
    const now = Date.now();
    if (existing) {
      this.db
        .prepare("UPDATE discovered_models SET enabled = ?, updated_at = ? WHERE id = ?")
        .run(enabled ? 1 : 0, now, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO discovered_models (id, name, enabled, updated_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(id, id, enabled ? 1 : 0, now);
    }
    this.#reloadModelsCache();
    this.#notifyStateChange("models");
  }

  listDisabledModelIds() {
    return this.disabledModelIds;
  }

  /* --- request logs & batched write flush --------------------------------- */

  recordRequest(entry) {
    this.pendingRequests.push(normalizeQueuedRequest(entry));
    if (this.pendingRequests.length >= FLUSH_BATCH_THRESHOLD) {
      this.flushPendingWrites();
    }
  }

  recordRequestBatch(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return;
    for (const entry of entries) {
      this.pendingRequests.push(normalizeQueuedRequest(entry));
    }
    if (this.pendingRequests.length >= FLUSH_BATCH_THRESHOLD) {
      this.flushPendingWrites();
    }
  }

  flushPendingWrites() {
    if (this.closed) return 0;
    const reqBatch = this.pendingRequests;
    const dirtyAccounts = this.dirtyLastUsedAccounts;
    const dirtyKeys = this.dirtyLastUsedProxyKeys;
    if (reqBatch.length === 0 && dirtyAccounts.size === 0 && dirtyKeys.size === 0) {
      return 0;
    }

    this.pendingRequests = [];
    this.dirtyLastUsedAccounts = new Map();
    this.dirtyLastUsedProxyKeys = new Map();

    // Pre-aggregate hourly buckets and session rollups in JS before touching SQLite
    const hourlyMap = new Map();
    const sessionMap = new Map();
    for (const r of reqBatch) {
      const ok = r.status >= 200 && r.status < 300 ? 1 : 0;
      const err = ok ? 0 : 1;
      const bucketHour = bucketHourOf(r.createdAt);
      const hKey = `${bucketHour}\0${r.model}\0${r.accountId}\0${r.proxyKeyId}`;
      let h = hourlyMap.get(hKey);
      if (!h) {
        h = {
          bucketHour,
          model: r.model,
          accountId: r.accountId,
          accountName: r.accountName,
          proxyKeyId: r.proxyKeyId,
          requests: 0,
          successRequests: 0,
          errorRequests: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          unpricedTokens: 0,
          sumLatencyMs: 0,
          lastAt: 0,
        };
        hourlyMap.set(hKey, h);
      }
      h.requests += 1;
      h.successRequests += ok;
      h.errorRequests += err;
      h.inputTokens += r.inputTokens;
      h.cacheReadTokens += r.cacheReadTokens;
      h.outputTokens += r.outputTokens;
      h.totalTokens += r.totalTokens;
      h.costUsd += r.costUsd;
      h.unpricedTokens += r.unpricedTokens;
      h.sumLatencyMs += r.latencyMs;
      if (r.createdAt > h.lastAt) h.lastAt = r.createdAt;
      if (r.accountName) h.accountName = r.accountName;

      if (r.sessionId) {
        let s = sessionMap.get(r.sessionId);
        if (!s) {
          s = {
            sessionId: r.sessionId,
            requests: 0,
            lastAt: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            costUsd: 0,
            unpricedTokens: 0,
            models: new Set(),
          };
          sessionMap.set(r.sessionId, s);
        }
        s.requests += 1;
        if (r.createdAt > s.lastAt) s.lastAt = r.createdAt;
        s.inputTokens += r.inputTokens;
        s.cacheReadTokens += r.cacheReadTokens;
        s.outputTokens += r.outputTokens;
        s.totalTokens += r.totalTokens;
        s.costUsd += r.costUsd;
        s.unpricedTokens += r.unpricedTokens;
        if (r.model) s.models.add(r.model);
      }
    }

    const errorsOnly = this.config.logErrorsOnly === true;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of reqBatch) {
        if (errorsOnly && r.status >= 200 && r.status < 300) continue;
        this.stmts.insertRequestLog.run(
          r.createdAt,
          r.sessionId,
          r.accountId,
          r.accountName,
          r.proxyKeyId,
          r.model,
          r.stream,
          r.status,
          r.latencyMs,
          r.firstTokenMs,
          r.inputTokens,
          r.cacheReadTokens,
          r.outputTokens,
          r.totalTokens,
          r.costUsd,
          r.unpricedTokens,
          r.error,
        );
      }

      for (const h of hourlyMap.values()) {
        this.stmts.upsertUsageHourly.run(
          h.bucketHour,
          h.model,
          h.accountId,
          h.accountName,
          h.proxyKeyId,
          h.requests,
          h.successRequests,
          h.errorRequests,
          h.inputTokens,
          h.cacheReadTokens,
          h.outputTokens,
          h.totalTokens,
          h.costUsd,
          h.unpricedTokens,
          h.sumLatencyMs,
          h.lastAt,
        );
      }

      for (const s of sessionMap.values()) {
        const existing = this.stmts.selectSessionModels.get(s.sessionId);
        if (existing && typeof existing.models_json === "string") {
          const prevModels = safeJsonParse(existing.models_json, []);
          if (Array.isArray(prevModels)) {
            for (const m of prevModels) {
              if (typeof m === "string" && m.length > 0) s.models.add(m);
            }
          }
        }
        this.stmts.upsertUsageSession.run(
          s.sessionId,
          s.requests,
          s.lastAt,
          s.inputTokens,
          s.cacheReadTokens,
          s.outputTokens,
          s.totalTokens,
          s.costUsd,
          s.unpricedTokens,
          JSON.stringify([...s.models]),
        );
      }

      for (const [accId, ts] of dirtyAccounts) {
        this.stmts.updateAccountLastUsed.run(ts, accId);
      }

      for (const [keyId, ts] of dirtyKeys) {
        this.stmts.updateProxyKeyLastUsed.run(ts, keyId);
      }

      this.db.exec("COMMIT");
      return reqBatch.length;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /* --- usage analytics (fast pre-aggregated rollups) ---------------------- */

  getUsageTotals({ sinceMs = 0 } = {}) {
    this.flushPendingWrites();
    const hasSince = sinceMs > 0;
    const where = hasSince ? "WHERE bucket_hour >= ?" : "";
    const args = hasSince ? [bucketHourOf(sinceMs)] : [];
    const row = this.db
      .prepare(
        `SELECT
          COALESCE(SUM(requests), 0) AS requests,
          COALESCE(SUM(success_requests), 0) AS success_requests,
          COALESCE(SUM(error_requests), 0) AS error_requests,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COALESCE(SUM(unpriced_tokens), 0) AS unpriced_tokens,
          CASE WHEN SUM(requests) > 0 THEN SUM(sum_latency_ms) * 1.0 / SUM(requests) ELSE 0 END AS avg_latency_ms
         FROM usage_hourly ${where}`,
      )
      .get(...args);
    return { currency: "USD", totals: normalizeUsageTotals(row) };
  }

  getUsageSummary({ sinceMs = 0, limitRecent = 40, limitSessions = 12 } = {}) {
    this.flushPendingWrites();
    const hasSince = sinceMs > 0;
    const hourlyWhere = hasSince ? "WHERE bucket_hour >= ?" : "";
    const hourlyArgs = hasSince ? [bucketHourOf(sinceMs)] : [];
    const totals = this.getUsageTotals({ sinceMs }).totals;

    const byModel = this.db
      .prepare(
        `SELECT
          model,
          COALESCE(SUM(requests), 0) AS requests,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd
         FROM usage_hourly ${hourlyWhere}
         GROUP BY model
         ORDER BY cost_usd DESC, total_tokens DESC
         LIMIT 50`,
      )
      .all(...hourlyArgs)
      .map((r) => ({
        model: r.model,
        requests: Number(r.requests),
        inputTokens: Number(r.input_tokens),
        cacheReadTokens: Number(r.cache_read_tokens),
        outputTokens: Number(r.output_tokens),
        totalTokens: Number(r.total_tokens),
        cacheHitRate: calculateCacheHitRate(r.input_tokens, r.cache_read_tokens),
        costUsd: Number(r.cost_usd),
      }));

    const byAccount = this.db
      .prepare(
        `SELECT
          account_id,
          MAX(account_name) AS account_name,
          COALESCE(SUM(requests), 0) AS requests,
          COALESCE(SUM(success_requests), 0) AS success_requests,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd
         FROM usage_hourly ${hourlyWhere}
         GROUP BY account_id
         ORDER BY cost_usd DESC, requests DESC
         LIMIT 50`,
      )
      .all(...hourlyArgs)
      .map((r) => ({
        accountId: r.account_id,
        accountName: r.account_name || r.account_id || "—",
        requests: Number(r.requests),
        successRequests: Number(r.success_requests),
        inputTokens: Number(r.input_tokens),
        totalTokens: Number(r.total_tokens),
        cacheReadTokens: Number(r.cache_read_tokens),
        cacheHitRate: calculateCacheHitRate(r.input_tokens, r.cache_read_tokens),
        costUsd: Number(r.cost_usd),
      }));

    const apiKeyStats = this.db
      .prepare(
        `SELECT
          proxy_key_id,
          COALESCE(SUM(requests), 0) AS requests,
          COALESCE(SUM(success_requests), 0) AS success_requests,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COALESCE(SUM(unpriced_tokens), 0) AS unpriced_tokens,
          COALESCE(MAX(last_at), 0) AS last_at
         FROM usage_hourly ${hourlyWhere}
         GROUP BY proxy_key_id`,
      )
      .all(...hourlyArgs);
    const statsByKeyId = new Map(apiKeyStats.map((row) => [String(row.proxy_key_id ?? ""), row]));
    const proxyKeys = this.db
      .prepare("SELECT id, name, key_prefix, enabled, created_at FROM proxy_keys ORDER BY created_at DESC")
      .all();

    const buildApiKeyUsage = (key, row) => {
      const inputTokens = Number(row?.input_tokens ?? 0);
      const cacheReadTokens = Number(row?.cache_read_tokens ?? 0);
      const outputTokens = Number(row?.output_tokens ?? 0);
      const totalTokens = Number(row?.total_tokens ?? 0);
      return {
        keyId: key.id,
        name: key.name,
        keyPrefix: key.keyPrefix || "",
        kind: key.kind,
        enabled: key.enabled !== false,
        requests: Number(row?.requests ?? 0),
        successRequests: Number(row?.success_requests ?? 0),
        inputTokens,
        cacheReadTokens,
        outputTokens,
        totalTokens,
        cacheHitRate: calculateCacheHitRate(inputTokens, cacheReadTokens),
        costUsd: Number(row?.cost_usd ?? 0),
        unpricedTokens: Number(row?.unpriced_tokens ?? 0),
        lastAt: Number(row?.last_at ?? 0),
      };
    };

    const byApiKey = proxyKeys.map((key) => {
      const row = statsByKeyId.get(key.id);
      statsByKeyId.delete(key.id);
      return buildApiKeyUsage(
        {
          id: key.id,
          name: key.name,
          keyPrefix: key.key_prefix,
          kind: "managed",
          enabled: key.enabled === 1,
        },
        row,
      );
    });

    for (const [keyId, row] of statsByKeyId) {
      if (keyId === "env") {
        byApiKey.push(
          buildApiKeyUsage(
            { id: keyId, name: "环境变量静态 Key", keyPrefix: "PROXY_API_KEYS", kind: "env", enabled: true },
            row,
          ),
        );
      } else if (keyId === "") {
        byApiKey.push(
          buildApiKeyUsage(
            { id: keyId, name: "未标识 / 开放代理", keyPrefix: "—", kind: "open", enabled: true },
            row,
          ),
        );
      } else {
        byApiKey.push(
          buildApiKeyUsage(
            { id: keyId, name: "已删除 Key", keyPrefix: keyId, kind: "deleted", enabled: false },
            row,
          ),
        );
      }
    }

    byApiKey.sort(
      (a, b) =>
        b.costUsd - a.costUsd ||
        b.totalTokens - a.totalTokens ||
        b.lastAt - a.lastAt ||
        a.name.localeCompare(b.name, "zh-CN"),
    );

    const sessionWhere = hasSince ? "WHERE last_at >= ?" : "";
    const sessionArgs = hasSince ? [sinceMs] : [];
    const bySession = this.db
      .prepare(
        `SELECT
          session_id,
          requests,
          last_at,
          input_tokens,
          cache_read_tokens,
          output_tokens,
          total_tokens,
          cost_usd
         FROM usage_sessions ${sessionWhere}
         ORDER BY cost_usd DESC, total_tokens DESC
         LIMIT ?`,
      )
      .all(...sessionArgs, limitSessions)
      .map((r) => ({
        sessionId: r.session_id,
        requests: Number(r.requests),
        lastAt: Number(r.last_at),
        inputTokens: Number(r.input_tokens),
        cacheReadTokens: Number(r.cache_read_tokens),
        outputTokens: Number(r.output_tokens),
        totalTokens: Number(r.total_tokens),
        cacheHitRate: calculateCacheHitRate(r.input_tokens, r.cache_read_tokens),
        costUsd: Number(r.cost_usd),
      }));

    let recent = [];
    if (limitRecent > 0) {
      const logWhere = hasSince ? "WHERE created_at >= ?" : "";
      const logArgs = hasSince ? [sinceMs] : [];
      recent = this.db
        .prepare(
          `SELECT * FROM request_logs ${logWhere}
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(...logArgs, limitRecent)
        .map(normalizeRequestLog);
    }

    return {
      currency: "USD",
      totals,
      byModel,
      byAccount,
      byApiKey,
      bySession,
      recent,
    };
  }

  getRecentRequests({ sinceMs = 0, page = 1, pageSize = 20 } = {}) {
    this.flushPendingWrites();
    const safePageSize = Math.min(100, Math.max(10, Math.round(Number(pageSize) || 20)));
    const requestedPage = Math.max(1, Math.round(Number(page) || 1));
    const where = sinceMs > 0 ? "WHERE created_at >= ?" : "";
    const args = sinceMs > 0 ? [sinceMs] : [];
    const total = Number(
      this.db.prepare(`SELECT COUNT(*) AS total FROM request_logs ${where}`).get(...args)?.total ?? 0,
    );
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const currentPage = Math.min(requestedPage, totalPages);
    const offset = (currentPage - 1) * safePageSize;
    const items = this.db
      .prepare(
        `SELECT * FROM request_logs ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, safePageSize, offset)
      .map(normalizeRequestLog);
    return {
      items,
      total,
      page: currentPage,
      pageSize: safePageSize,
      totalPages,
      hasPrev: currentPage > 1,
      hasNext: currentPage < totalPages,
    };
  }

  getSessionCost(sessionId) {
    this.flushPendingWrites();
    const row = this.db
      .prepare(
        `SELECT
          requests, input_tokens, cache_read_tokens, output_tokens,
          total_tokens, cost_usd, unpriced_tokens, models_json
         FROM usage_sessions
         WHERE session_id = ?`,
      )
      .get(sessionId);
    const models = safeJsonParse(row?.models_json, []);
    return {
      sessionId,
      currency: "USD",
      requests: Number(row?.requests ?? 0),
      tokens: {
        input: Number(row?.input_tokens ?? 0),
        cacheRead: Number(row?.cache_read_tokens ?? 0),
        output: Number(row?.output_tokens ?? 0),
        total: Number(row?.total_tokens ?? 0),
      },
      cost: Number(row?.cost_usd ?? 0),
      cacheHitRate: calculateCacheHitRate(row?.input_tokens, row?.cache_read_tokens),
      unpricedTokens: Number(row?.unpriced_tokens ?? 0),
      models: Array.isArray(models) ? models : [],
    };
  }

  /**
   * Prune old or excessive request_logs in bounded chunks to avoid long write locks.
   * Expired buckets in usage_hourly and usage_sessions are pruned by retentionDays;
   * maxRows only caps raw request_logs so 24h/7d aggregate metrics stay accurate under high RPM.
   */
  pruneRequestLogsBatch({
    retentionDays = 7,
    maxRows = this.config.logMaxRows ?? 200_000,
    batchSize = 5_000,
    maxBatches = 1,
  } = {}) {
    this.flushPendingWrites();
    const safeBatch = Math.max(100, Math.floor(Number(batchSize) || 5_000));
    const batchLimit = Number.isFinite(maxBatches) ? Math.max(1, Math.floor(maxBatches)) : Infinity;
    let deleted = 0;
    let batchesUsed = 0;
    let hasMore = false;

    if (Number.isFinite(retentionDays) && retentionDays > 0) {
      const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
      const cutoffHour = bucketHourOf(cutoff);
      this.db.prepare("DELETE FROM usage_hourly WHERE bucket_hour < ?").run(cutoffHour);
      this.db.prepare("DELETE FROM usage_sessions WHERE last_at < ?").run(cutoff);

      const delAgeStmt = this.db.prepare(
        "DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs WHERE created_at < ? LIMIT ?)",
      );
      while (batchesUsed < batchLimit) {
        const info = delAgeStmt.run(cutoff, safeBatch);
        const count = Number(info.changes || 0);
        if (count === 0) break;
        deleted += count;
        batchesUsed += 1;
        if (count < safeBatch) break;
        if (batchesUsed >= batchLimit) hasMore = true;
      }
    }

    if (Number.isFinite(maxRows) && maxRows > 0 && batchesUsed < batchLimit) {
      const cutoffRow = this.db
        .prepare("SELECT id FROM request_logs ORDER BY id DESC LIMIT 1 OFFSET ?")
        .get(Math.floor(maxRows));
      if (cutoffRow && typeof cutoffRow.id === "number") {
        const delCapStmt = this.db.prepare(
          "DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs WHERE id <= ? LIMIT ?)",
        );
        while (batchesUsed < batchLimit) {
          const info = delCapStmt.run(cutoffRow.id, safeBatch);
          const count = Number(info.changes || 0);
          if (count === 0) break;
          deleted += count;
          batchesUsed += 1;
          if (count < safeBatch) break;
          if (batchesUsed >= batchLimit) hasMore = true;
        }
      }
    }

    // Keep usage_sessions bounded even under millions of unique auto-derived sessions
    const sessionCutoff = this.db
      .prepare("SELECT last_at FROM usage_sessions ORDER BY last_at DESC LIMIT 1 OFFSET ?")
      .get(MAX_TRACKED_SESSIONS);
    if (sessionCutoff && typeof sessionCutoff.last_at === "number") {
      this.db
        .prepare(
          "DELETE FROM usage_sessions WHERE session_id IN (SELECT session_id FROM usage_sessions WHERE last_at <= ? LIMIT ?)",
        )
        .run(sessionCutoff.last_at, safeBatch);
    }

    return { deleted, hasMore };
  }

  pruneRequestLogs({ retentionDays = 7, maxRows = this.config.logMaxRows ?? 200_000 } = {}) {
    const { deleted } = this.pruneRequestLogsBatch({
      retentionDays,
      maxRows,
      batchSize: 5_000,
      maxBatches: Infinity,
    });
    return deleted;
  }

  checkpoint() {
    try {
      this.flushPendingWrites();
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Best effort on shutdown
    }
  }

  close() {
    if (this.closed) return;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    try {
      this.flushPendingWrites();
    } catch {
      // Best effort flush before closing
    }
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Already closed.
    }
  }
}
