import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";

export const APP_NAME = "mistral-vibe-gateway";
export const APP_VERSION = "1.0.0";
export const ATTRIBUTION_UA = `${APP_NAME}/${APP_VERSION}`;
export const DEFAULT_BASE_URL = "https://api.mistral.ai/v1";
export const LEGAL_KEY = /^[\x21-\x7E]+$/;

export const DEFAULT_GATEWAY_SETTINGS = {
  defaultBaseURL: DEFAULT_BASE_URL,
  routingStrategy: "smart", // "smart" | "least_busy" | "round_robin" | "lowest_usage"
  stickySession: true,
  maxConcurrentPerAccount: 8, // soft concurrency cap per account (0 = unlimited)
  firstTokenTimeoutSec: 30, // streaming pre-first-chunk failover timeout in seconds (0 = disabled)
  nonStreamHeadersTimeoutSec: 120, // non-stream upstream response-header timeout in seconds (0 = disabled)
  logRetentionDays: 7, // auto-prune request_logs older than N days (0 = keep forever)
  defaultReasoningStrategy: "high", // "high" | "passthrough"
  reasoningOutputMode: "reasoning_content", // "reasoning_content" | "mistral_native" | "think_tags"
  replayReasoning: true,
  sendAffinity: true,
  budgetFallbackMode: "vibe_then_api", // "vibe_then_api" | "vibe_only" | "api_only"
  callSource: "vibe_code",
  bypassRewrite: false,
  imageCapPolicy: "offload", // "offload" | "passthrough"
  imageMaxImages: 20,
  imageCountQuantum: 4,
  imageMaxEdge: 1024,
  imageMaxBytesKb: 768,
  maxFailoverAttempts: 3,
  budgetRefreshIntervalMin: 10,
};

/**
 * Lightweight zero-dependency .env loader.
 * Never overwrites variables that are already set in process.env.
 */
export function loadDotEnv(filePath = path.resolve(process.cwd(), ".env")) {
  if (!existsSync(filePath)) return;
  let content;
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function parseBool(value, fallback = false) {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return fallback;
  const norm = value.trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
  if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
  return fallback;
}

function parsePort(value, fallback = 3080) {
  const num = Number(value);
  if (Number.isInteger(num) && num >= 0 && num <= 65535) return num;
  return fallback;
}

function parseList(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

export function parseWorkers(value, cpuCount = os.availableParallelism()) {
  const safeCpu = Number.isInteger(cpuCount) && cpuCount > 0 ? cpuCount : 1;
  if (value === undefined || value === null || value === "") {
    return Math.min(Math.max(1, safeCpu), 16);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 1) return 1;
    return Math.min(64, Math.floor(value));
  }
  const norm = String(value).trim().toLowerCase();
  if (norm === "" || norm === "auto") {
    return Math.min(Math.max(1, safeCpu), 16);
  }
  if (norm === "single" || norm === "false" || norm === "off" || norm === "0" || norm === "1") {
    return 1;
  }
  const num = Number(norm);
  if (Number.isInteger(num) && num >= 1) {
    return Math.min(64, num);
  }
  return Math.min(Math.max(1, safeCpu), 16);
}

function parseNonNegInt(value, fallback, max) {
  if (value === undefined || value === null || value === "") return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.min(max, Math.floor(num));
}

export function parseOutboundIps(raw) {
  const items = Array.isArray(raw)
    ? raw
    : String(raw ?? "")
        .split(/[\s,;]+/)
        .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const ip = String(item ?? "").trim();
    if (!ip || isIP(ip) === 0 || seen.has(ip)) continue;
    seen.add(ip);
    out.push(ip);
  }
  return out;
}

/**
 * Load runtime configuration from environment variables plus optional overrides.
 */
export function loadConfig(overrides = {}, env = process.env) {
  const host = String(overrides.host ?? env.HOST ?? "0.0.0.0").trim() || "0.0.0.0";
  const port = parsePort(overrides.port ?? env.PORT, 3080);
  const dataDir = path.resolve(String(overrides.dataDir ?? env.DATA_DIR ?? "./data"));
  const dbPath = overrides.dbPath ?? env.DB_PATH ?? path.join(dataDir, "gateway.db");
  const adminToken = String(overrides.adminToken ?? env.ADMIN_TOKEN ?? env.ADMIN_PASSWORD ?? "").trim();
  const proxyApiKeys = parseList(overrides.proxyApiKeys ?? env.PROXY_API_KEYS ?? "");
  const allowUnauthenticatedProxy = parseBool(
    overrides.allowUnauthenticatedProxy ?? env.ALLOW_UNAUTHENTICATED_PROXY,
    false,
  );
  const encryptionKey = String(overrides.encryptionKey ?? env.ENCRYPTION_KEY ?? "").trim();
  const seedApiKey = String(overrides.seedApiKey ?? env.MISTRAL_API_KEY ?? "").trim();
  const seedStudioApiKey = String(overrides.seedStudioApiKey ?? env.MISTRAL_STUDIO_API_KEY ?? "").trim();
  const seedBaseURL = String(overrides.seedBaseURL ?? env.MISTRAL_BASE_URL ?? DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL;
  const modelsDevUrl = String(overrides.modelsDevUrl ?? env.MISTRAL_MODELS_DEV_URL ?? "https://models.dev/api.json").trim();
  const trustProxy = parseBool(overrides.trustProxy ?? env.TRUST_PROXY, false);
  const rawMaxBodyBytes = overrides.maxBodyBytes ?? env.MAX_BODY_BYTES;
  const parsedMaxBodyBytes =
    rawMaxBodyBytes === undefined || rawMaxBodyBytes === null || String(rawMaxBodyBytes).trim() === ""
      ? NaN
      : Number(rawMaxBodyBytes);
  const maxBodyBytes = Number.isFinite(parsedMaxBodyBytes)
    ? Math.max(1024 * 64, Math.floor(parsedMaxBodyBytes))
    : 128 * 1024 * 1024; // 128 MB to support large multi-image chat payloads
  const workers = parseWorkers(overrides.workers ?? env.WORKERS);
  const logMaxRows = parseNonNegInt(overrides.logMaxRows ?? env.LOG_MAX_ROWS, 200_000, 2_000_000);
  const logFlushIntervalMs = parseNonNegInt(overrides.logFlushIntervalMs ?? env.LOG_FLUSH_INTERVAL_MS, 1_000, 10_000);
  const logErrorsOnly = parseBool(overrides.logErrorsOnly ?? env.LOG_ERRORS_ONLY, false);
  const usageCacheTtlMs = parseNonNegInt(overrides.usageCacheTtlMs ?? env.USAGE_CACHE_TTL_MS, 15_000, 300_000);
  const outboundIps = parseOutboundIps(overrides.outboundIps ?? env.OUTBOUND_IPS);

  return {
    host,
    port,
    dataDir,
    dbPath,
    adminToken,
    proxyApiKeys,
    allowUnauthenticatedProxy,
    encryptionKey,
    seedApiKey,
    seedStudioApiKey,
    seedBaseURL,
    modelsDevUrl,
    trustProxy,
    maxBodyBytes,
    workers,
    logMaxRows,
    logFlushIntervalMs,
    logErrorsOnly,
    usageCacheTtlMs,
    outboundIps,
  };
}

/**
 * Normalize and validate gateway settings merged with defaults.
 */
export function normalizeGatewaySettings(raw = {}) {
  const routingStrategy = ["smart", "least_busy", "round_robin", "lowest_usage"].includes(raw.routingStrategy)
    ? raw.routingStrategy
    : DEFAULT_GATEWAY_SETTINGS.routingStrategy;
  const defaultReasoningStrategy = ["high", "passthrough"].includes(raw.defaultReasoningStrategy)
    ? raw.defaultReasoningStrategy
    : DEFAULT_GATEWAY_SETTINGS.defaultReasoningStrategy;
  const reasoningOutputMode = ["reasoning_content", "mistral_native", "think_tags"].includes(raw.reasoningOutputMode)
    ? raw.reasoningOutputMode
    : DEFAULT_GATEWAY_SETTINGS.reasoningOutputMode;
  const imageCapPolicy = ["offload", "passthrough"].includes(raw.imageCapPolicy)
    ? raw.imageCapPolicy
    : DEFAULT_GATEWAY_SETTINGS.imageCapPolicy;

  const clampInt = (val, min, max, fallback) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };

  const baseURL =
    typeof raw.defaultBaseURL === "string" && raw.defaultBaseURL.trim().length > 0
      ? raw.defaultBaseURL.trim().replace(/\/+$/, "")
      : DEFAULT_GATEWAY_SETTINGS.defaultBaseURL;

  const budgetFallbackMode = ["vibe_then_api", "vibe_only", "api_only"].includes(raw.budgetFallbackMode)
    ? raw.budgetFallbackMode
    : DEFAULT_GATEWAY_SETTINGS.budgetFallbackMode;
  const callSource =
    typeof raw.callSource === "string"
      ? raw.callSource.trim().slice(0, 64)
      : DEFAULT_GATEWAY_SETTINGS.callSource;

  return {
    defaultBaseURL: baseURL,
    routingStrategy,
    stickySession: raw.stickySession !== false,
    maxConcurrentPerAccount: clampInt(
      raw.maxConcurrentPerAccount,
      0,
      200,
      DEFAULT_GATEWAY_SETTINGS.maxConcurrentPerAccount,
    ),
    firstTokenTimeoutSec: clampInt(
      raw.firstTokenTimeoutSec,
      0,
      300,
      DEFAULT_GATEWAY_SETTINGS.firstTokenTimeoutSec,
    ),
    nonStreamHeadersTimeoutSec: clampInt(
      raw.nonStreamHeadersTimeoutSec,
      0,
      600,
      DEFAULT_GATEWAY_SETTINGS.nonStreamHeadersTimeoutSec,
    ),
    logRetentionDays: clampInt(
      raw.logRetentionDays,
      0,
      365,
      DEFAULT_GATEWAY_SETTINGS.logRetentionDays,
    ),
    defaultReasoningStrategy,
    reasoningOutputMode,
    replayReasoning: raw.replayReasoning !== false,
    sendAffinity: raw.sendAffinity !== false,
    budgetFallbackMode,
    callSource,
    bypassRewrite: raw.bypassRewrite === true,
    imageCapPolicy,
    imageMaxImages: clampInt(raw.imageMaxImages, 1, 100, DEFAULT_GATEWAY_SETTINGS.imageMaxImages),
    imageCountQuantum: clampInt(raw.imageCountQuantum, 1, 20, DEFAULT_GATEWAY_SETTINGS.imageCountQuantum),
    imageMaxEdge: clampInt(raw.imageMaxEdge, 256, 4096, DEFAULT_GATEWAY_SETTINGS.imageMaxEdge),
    imageMaxBytesKb: clampInt(raw.imageMaxBytesKb, 64, 8192, DEFAULT_GATEWAY_SETTINGS.imageMaxBytesKb),
    maxFailoverAttempts: clampInt(raw.maxFailoverAttempts, 1, 20, DEFAULT_GATEWAY_SETTINGS.maxFailoverAttempts),
    budgetRefreshIntervalMin: clampInt(
      raw.budgetRefreshIntervalMin,
      0,
      1440,
      DEFAULT_GATEWAY_SETTINGS.budgetRefreshIntervalMin,
    ),
  };
}
