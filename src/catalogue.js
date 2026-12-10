import { ATTRIBUTION_UA, DEFAULT_BASE_URL } from "./config.js";
import { upstreamFetch } from "./http-client.js";

/** Canonical thinking levels in escalation order. */
export const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export const LEVEL_NAMES = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/**
 * Curated Mistral Vibe catalogue with list prices ($ per 1M tokens) and
 * reasoning effort ladders. Live `/v1/models` reads extend this list at runtime.
 */
export const MODEL_CATALOGUE = [
  {
    id: "deepseek-v4-1-flash-1017",
    name: "DeepSeek V4.1 Flash 1017",
    contextWindow: 1048576,
    maxTokens: 128000,
    vision: true,
    cost: { input: 0.3, cacheRead: 0.007, output: 1.2 },
    levels: ["off", "low", "high", "max"],
    wire: { off: "none", low: "low", high: "high", max: "max" },
  },
  {
    id: "mistral-large-4",
    name: "Mistral Large 4",
    contextWindow: 1048576,
    maxTokens: 262144,
    vision: true,
    cost: { input: 0.7, output: 2.1 },
    beta: true,
    levels: ["low", "medium", "high"],
    wire: { low: "low", medium: "medium", high: "high" },
  },
  {
    id: "mistral-large-4-0-8",
    name: "Mistral Large 4.0.8",
    contextWindow: 1048576,
    maxTokens: 262144,
    vision: true,
    cost: { input: 0.7, output: 2.1 },
    beta: true,
    levels: ["low", "medium", "high"],
    wire: { low: "low", medium: "medium", high: "high" },
  },
  {
    id: "zai-glm-5-3-flash",
    name: "GLM-5.3-Flash",
    contextWindow: 1048576,
    maxTokens: 131072,
    vision: true,
    cost: { input: 0.15, output: 0.5 },
    levels: ["low", "high", "max"],
    wire: { low: "low", high: "high", max: "max" },
  },
  {
    id: "zai-glm-5-3",
    name: "GLM-5.3",
    contextWindow: 1048576,
    maxTokens: 131072,
    vision: false,
    cost: { input: 1.4, output: 4.4 },
    levels: ["low", "high", "max"],
    wire: { low: "low", high: "high", max: "max" },
  },
  {
    id: "mistral-medium-2604",
    name: "Mistral Medium 3.5",
    contextWindow: 262144,
    maxTokens: 262144,
    vision: true,
    cost: { input: 1.5, output: 7.5 },
    levels: ["off", "high"],
    wire: { off: "none", high: "high" },
  },
  {
    id: "mistral-small-2603",
    name: "Mistral Small 4",
    contextWindow: 262144,
    maxTokens: 256000,
    vision: true,
    cost: { input: 0.15, output: 0.6 },
    levels: ["off", "high"],
    wire: { off: "none", high: "high" },
  },
  {
    id: "ministral-8b-2512",
    name: "Ministral 3 8B",
    contextWindow: 262144,
    maxTokens: 262144,
    vision: true,
    cost: { input: 0.15, output: 0.15 },
  },
  {
    id: "ministral-14b-2512",
    name: "Ministral 3 14B",
    contextWindow: 262144,
    maxTokens: 262144,
    vision: true,
    cost: { input: 0.2, output: 0.2 },
  },
  {
    id: "ministral-3b-2512",
    name: "Ministral 3 3B",
    contextWindow: 131072,
    maxTokens: 262144,
    vision: true,
    cost: { input: 0.1, output: 0.1 },
  },
  {
    id: "codestral-2508",
    name: "Codestral 25.08",
    contextWindow: 256000,
    maxTokens: 8192,
    vision: false,
    cost: { input: 0.3, output: 0.9 },
  },
  {
    id: "voxtral-small-2507",
    name: "Voxtral Small",
    contextWindow: 32768,
    maxTokens: 32000,
    vision: false,
    cost: { input: 0.1, output: 0.4 },
  },
  {
    id: "mistral-large-2512",
    name: "Mistral Large 3",
    contextWindow: 262144,
    maxTokens: 262144,
    vision: true,
    cost: { input: 0.5, output: 1.5 },
  },
];

export const RETIRED_MODEL_IDS = {
  "mistral-medium-latest": "mistral-medium-2604",
  "mistral-small-latest": "mistral-small-2603",
  "voxtral-small-latest": "voxtral-small-2507",
  "mistral-large-latest": "mistral-large-2512",
  "ministral-3b-latest": "ministral-3b-2512",
  "ministral-8b-latest": "ministral-8b-2512",
  "codestral-latest": "codestral-2508",
};

export const CATALOGUE_BY_ID = new Map(MODEL_CATALOGUE.map((entry) => [entry.id, entry]));

const NON_CHAT_ID = /(embed|moderation|ocr|tts|transcribe|realtime|fim|whisper)/i;
const MODELS_DEV_TTL_MS = 6 * 60 * 60 * 1000;
const MODELS_DEV_CACHE = { at: 0, url: "", models: new Map() };

export function isChatModelId(id) {
  return typeof id === "string" && id.length > 0 && !NON_CHAT_ID.test(id);
}

export function isCatalogueId(id) {
  return (
    CATALOGUE_BY_ID.has(id) ||
    (RETIRED_MODEL_IDS[id] !== undefined && CATALOGUE_BY_ID.has(RETIRED_MODEL_IDS[id]))
  );
}

export function levelsOf(modelsDevModel) {
  const options = Array.isArray(modelsDevModel?.reasoning_options) ? modelsDevModel.reasoning_options : [];
  const option = options.find((entry) => entry?.type === "effort");
  if (modelsDevModel?.reasoning !== true || option === undefined || !Array.isArray(option.values)) {
    return undefined;
  }
  const levels = option.values
    .filter((value) => typeof value === "string" && value.length > 0)
    .map((value) => (value === "none" ? "off" : value));
  return levels.length === 0 ? undefined : levels;
}

export function modelsDevFacts(model) {
  if (model === null || typeof model !== "object") return undefined;
  const input = Array.isArray(model.modalities?.input) ? model.modalities.input : [];
  const context =
    Number.isSafeInteger(model.limit?.context) && model.limit.context > 0 ? model.limit.context : undefined;
  const output =
    Number.isSafeInteger(model.limit?.output) && model.limit.output > 0 ? model.limit.output : undefined;
  const cost =
    model.cost && typeof model.cost === "object"
      ? {
          ...(typeof model.cost.input === "number" ? { input: model.cost.input } : {}),
          ...(typeof model.cost.cache_read === "number" ? { cacheRead: model.cost.cache_read } : {}),
          ...(typeof model.cost.output === "number" ? { output: model.cost.output } : {}),
        }
      : undefined;
  return {
    chat: model.type === undefined || model.type === "chat",
    name: typeof model.name === "string" && model.name.length > 0 ? model.name : undefined,
    contextWindow: context,
    maxTokens: output,
    vision: input.includes("image"),
    reasoning: model.reasoning === true,
    levels: levelsOf(model),
    cost: cost && Object.keys(cost).length > 0 ? cost : undefined,
    deprecated: model.status === "deprecated",
  };
}

async function fetchModelsDev(url, signal) {
  if (
    MODELS_DEV_CACHE.url === url &&
    Date.now() - MODELS_DEV_CACHE.at < MODELS_DEV_TTL_MS &&
    MODELS_DEV_CACHE.models.size > 0
  ) {
    return MODELS_DEV_CACHE.models;
  }
  const response = await upstreamFetch(url, {
    method: "GET",
    headers: { "user-agent": ATTRIBUTION_UA, accept: "application/json" },
    signal: signal ?? AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error(`models.dev answered HTTP ${response.status}`);
  const payload = await response.json();
  const models = payload?.mistral?.models;
  if (models === null || typeof models !== "object") {
    throw new Error("models.dev payload has no mistral provider");
  }
  MODELS_DEV_CACHE.models = new Map(Object.entries(models));
  MODELS_DEV_CACHE.url = url;
  MODELS_DEV_CACHE.at = Date.now();
  return MODELS_DEV_CACHE.models;
}

export async function enrichFromModelsDev(rows, { modelsDevUrl = "https://models.dev/api.json", signal } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  let models;
  try {
    models = await fetchModelsDev(modelsDevUrl, signal);
  } catch {
    return rows;
  }
  for (const row of rows) {
    const facts = modelsDevFacts(models.get(row.id));
    if (!facts) continue;
    if (facts.chat === false) {
      row.chat = false;
      continue;
    }
    if (facts.levels !== undefined) {
      row.levels = facts.levels;
      row.reasoning = true;
    } else if (facts.reasoning === true) {
      row.reasoning = true;
    }
    if (facts.name !== undefined && row.name === row.id) row.name = facts.name;
    if (facts.contextWindow !== undefined) row.contextWindow = facts.contextWindow;
    if (facts.maxTokens !== undefined) row.maxTokens = facts.maxTokens;
    row.vision = facts.vision === true;
    if (!row.cost && facts.cost) row.cost = facts.cost;
  }
  return rows;
}

/** Union-Find collapsing Mistral's alias rows into canonical model groups. */
export function aliasGroups(rows) {
  const parent = new Map();
  const find = (id) => {
    let root = id;
    let next = parent.get(root);
    while (next !== undefined && next !== root) {
      root = next;
      next = parent.get(root);
    }
    return root;
  };
  const union = (left, right) => {
    if (!parent.has(left)) parent.set(left, left);
    if (!parent.has(right)) parent.set(right, right);
    const a = find(left);
    const b = find(right);
    if (a !== b) parent.set(b, a);
  };
  for (const row of rows) {
    if (typeof row?.id !== "string") continue;
    if (!parent.has(row.id)) parent.set(row.id, row.id);
    for (const alias of Array.isArray(row.aliases) ? row.aliases : []) {
      if (typeof alias === "string" && alias.length > 0) union(row.id, alias);
    }
  }
  return find;
}

/**
 * Fetch `/v1/models` from one Mistral account and parse discovered rows + served ids.
 */
export async function discoverModelsFromAccount(
  account,
  { bypassRewrite = false, modelsDevUrl = "https://models.dev/api.json", signal, onHeaders } = {},
) {
  const key = account.studioApiKey || account.apiKey;
  if (!key) throw new Error(`Account "${account.name}" has no API key.`);
  const baseURL = (account.baseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");

  const response = await upstreamFetch(`${baseURL}/models`, {
    method: "GET",
    headers: {
      "user-agent": ATTRIBUTION_UA,
      accept: "application/json",
      ...(bypassRewrite ? { "x-bili-passthrough": "1" } : {}),
      authorization: `Bearer ${key}`,
    },
    signal: signal ?? AbortSignal.timeout(15000),
    localAddress: account.outboundIp,
  });

  if (typeof onHeaders === "function") onHeaders(response.headers, response.status);

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const err = new Error(`Mistral /models answered HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
    err.status = response.status;
    throw err;
  }

  const payload = await response.json();
  const entries = Array.isArray(payload?.data) ? payload.data : [];
  const findAliasRoot = aliasGroups(entries);

  const served = new Set();
  const covered = new Set();
  for (const entry of entries) {
    if (typeof entry?.id !== "string" || entry.id.length === 0) continue;
    served.add(entry.id);
    const aliases = Array.isArray(entry.aliases) ? entry.aliases : [];
    for (const alias of aliases) {
      if (typeof alias === "string" && alias.length > 0) served.add(alias);
    }
    const root = findAliasRoot(entry.id);
    served.add(root);
    if ([entry.id, ...aliases].some((m) => isCatalogueId(m))) {
      covered.add(root);
    }
  }

  const canChat = (entry) => {
    const flag = entry?.capabilities?.completion_chat;
    if (flag === false) return false;
    if (flag === true) return true;
    return isChatModelId(entry.id);
  };

  const seen = new Set();
  const extras = [];
  for (const entry of entries) {
    if (typeof entry?.id !== "string" || entry.id.length === 0) continue;
    const root = findAliasRoot(entry.id);
    if (covered.has(root) || seen.has(root)) continue;
    if (!canChat(entry)) continue;
    seen.add(root);
    if (isCatalogueId(entry.id)) continue;
    extras.push({
      id: entry.id,
      name: typeof entry.name === "string" && entry.name.length > 0 ? entry.name : entry.id,
      contextWindow:
        Number.isSafeInteger(entry.max_context_length) && entry.max_context_length > 0
          ? entry.max_context_length
          : 262144,
      maxTokens: 32768,
      vision: entry?.capabilities?.vision === true,
      reasoning: entry?.capabilities?.reasoning === true,
      discovered: true,
    });
  }

  await enrichFromModelsDev(extras, { modelsDevUrl, signal });
  const chatExtras = extras.filter((row) => row.chat !== false);
  return {
    discovered: chatExtras,
    servedModels: [...served],
  };
}

/**
 * Resolve one model id to its metadata (curated catalogue -> retired redirect -> stored rows -> fallback).
 */
export function resolveModelEntry(modelId, storedRows = []) {
  const canonicalId = RETIRED_MODEL_IDS[modelId] ?? modelId;
  const curated = CATALOGUE_BY_ID.get(canonicalId);
  if (curated) return curated;
  for (const row of storedRows) {
    if (row.id === modelId || row.id === canonicalId) return row;
  }
  return {
    id: modelId,
    name: modelId,
    contextWindow: 262144,
    maxTokens: 32768,
    vision: false,
  };
}

/**
 * Default reasoning effort for a thinking-capable model.
 * Matches the original contract: models with `off` default to `high` so thinking
 * is on by default; models without `off` default to their lowest level.
 */
export function defaultReasoningEffort(entry) {
  const levels = entry?.levels;
  if (!Array.isArray(levels) || levels.length === 0) return undefined;
  const ordered = THINKING_ORDER.filter((level) => levels.includes(level));
  if (ordered.length === 0) return undefined;
  if (ordered.includes("off")) {
    const thinking = ordered.filter((level) => level !== "off");
    if (thinking.includes("high")) return "high";
    return thinking.length > 0 ? thinking[thinking.length - 1] : "off";
  }
  return ordered[0];
}

/**
 * Map a requested (or default) reasoning effort to Mistral's `reasoning_effort` wire value.
 */
export function mapReasoningEffort(entry, requested, defaultStrategy = "high") {
  const rawInput = typeof requested === "string" && requested.trim().length > 0 ? requested.trim().toLowerCase() : "";
  const supportsMedium =
    Boolean(entry?.wire && typeof entry.wire.medium === "string") ||
    (Array.isArray(entry?.levels) && entry.levels.includes("medium"));
  const raw = rawInput === "medium" && !supportsMedium ? "high" : rawInput;
  const level =
    raw !== ""
      ? raw === "none"
        ? "off"
        : raw
      : defaultStrategy === "high"
        ? defaultReasoningEffort(entry)
        : undefined;

  if (!level) return undefined;

  if (entry?.wire && typeof entry.wire[level] === "string") {
    return entry.wire[level];
  }
  if (Array.isArray(entry?.levels) && entry.levels.length > 0) {
    if (entry.levels.includes(level)) {
      return level === "off" ? "none" : level;
    }
    // Caller explicitly requested a level outside the known ladder: clamp to default if non-empty.
    if (raw !== "") {
      return raw === "off" ? "none" : raw;
    }
    return undefined;
  }
  // Unknown/custom model where caller explicitly specified reasoning_effort: forward safely.
  if (raw !== "") {
    return raw === "off" ? "none" : raw;
  }
  return undefined;
}

/**
 * Build the merged catalogue view combining curated rows, stored discovered rows,
 * enabled state, and per-account tier coverage.
 */
export function buildMergedCatalogue(store, accounts = []) {
  const stored = store.listStoredModels();
  const storedById = new Map(stored.map((r) => [r.id, r]));
  const enabledAccounts = accounts.filter((a) => a.enabled);
  const accountsWithDiscovery = enabledAccounts.filter((a) => Array.isArray(a.servedModels) && a.servedModels.length > 0);

  const coverageFor = (id) => {
    const aliases = [id];
    for (const [alias, target] of Object.entries(RETIRED_MODEL_IDS)) {
      if (target === id) aliases.push(alias);
    }
    const servedBy = [];
    for (const acc of accountsWithDiscovery) {
      const set = new Set(acc.servedModels);
      if (aliases.some((candidate) => set.has(candidate))) {
        servedBy.push({ id: acc.id, name: acc.name });
      }
    }
    return {
      servedBy,
      servedCount: servedBy.length,
      knownDiscoveryCount: accountsWithDiscovery.length,
      tierGated: accountsWithDiscovery.length > 0 && servedBy.length === 0,
    };
  };

  const rows = [];
  const seen = new Set();

  // Discovered models first (new models not in built-in catalogue)
  for (const row of stored) {
    if (!isChatModelId(row.id) || isCatalogueId(row.id)) continue;
    seen.add(row.id);
    rows.push({
      id: row.id,
      name: row.name || row.id,
      contextWindow: row.contextWindow || 262144,
      maxTokens: row.maxTokens || 32768,
      vision: row.vision === true,
      reasoning: row.reasoning === true || (Array.isArray(row.levels) && row.levels.length > 0),
      levels: Array.isArray(row.levels) ? row.levels : [],
      defaultEffort: defaultReasoningEffort(row) ?? null,
      cost: row.cost ?? null,
      discovered: true,
      enabled: row.enabled !== false,
      ...coverageFor(row.id),
    });
  }

  // Curated catalogue rows
  for (const entry of MODEL_CATALOGUE) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const override = storedById.get(entry.id);
    rows.push({
      id: entry.id,
      name: entry.name,
      contextWindow: entry.contextWindow,
      maxTokens: entry.maxTokens,
      vision: entry.vision === true,
      reasoning: Array.isArray(entry.levels) && entry.levels.length > 0,
      levels: Array.isArray(entry.levels) ? entry.levels : [],
      defaultEffort: defaultReasoningEffort(entry) ?? null,
      cost: entry.cost ?? null,
      beta: entry.beta === true,
      discovered: false,
      enabled: override ? override.enabled !== false : true,
      ...coverageFor(entry.id),
    });
  }

  return rows;
}

/**
 * Price one request's token usage at list prices ($ per 1M tokens).
 */
export function calculateUsageCost(modelId, usage, storedRows = []) {
  const inputTokens = Math.max(0, Number(usage?.inputTokens) || 0);
  const cacheReadTokens = Math.max(0, Number(usage?.cacheReadTokens) || 0);
  const outputTokens = Math.max(0, Number(usage?.outputTokens) || 0);
  const totalTokens = Math.max(
    inputTokens + cacheReadTokens + outputTokens,
    Number(usage?.totalTokens) || 0,
  );

  const entry = resolveModelEntry(modelId, storedRows);
  const price = entry?.cost;
  const inputPrice = typeof price?.input === "number" ? price.input : undefined;
  const outputPrice = typeof price?.output === "number" ? price.output : undefined;

  if (inputPrice === undefined || outputPrice === undefined) {
    return {
      inputTokens,
      cacheReadTokens,
      outputTokens,
      totalTokens,
      costUsd: 0,
      unpricedTokens: totalTokens,
    };
  }

  const cachePrice = typeof price.cacheRead === "number" ? price.cacheRead : inputPrice;
  const costUsd =
    (inputTokens / 1e6) * inputPrice +
    (cacheReadTokens / 1e6) * cachePrice +
    (outputTokens / 1e6) * outputPrice;

  return {
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens,
    costUsd,
    unpricedTokens: 0,
  };
}
