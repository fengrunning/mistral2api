import {
  buildMergedCatalogue,
  calculateUsageCost,
  resolveModelEntry,
} from "./catalogue.js";
import { ATTRIBUTION_UA, DEFAULT_BASE_URL, DEFAULT_GATEWAY_SETTINGS } from "./config.js";
import { resolveAccountOutboundIp, upstreamFetch } from "./http-client.js";
import {
  affinityHeader,
  deriveSessionId,
  MistralSseTransformer,
  prepareMistralPayload,
  transformNonStreamingResponse,
} from "./mistral-wire.js";
import { extractUpstreamLatencyHeaders } from "./telemetry.js";

export const DEFAULT_STREAM_HEDGE_DELAY_MS = 6_000;
const MAX_STREAM_HEDGE_LEGS = 3;
const ERROR_BODY_TIMEOUT_MS = 5_000;
const HARD_TIMEOUT_MS = 600_000;

function formatFetchError(err) {
  const base = err instanceof Error ? err.message : String(err);
  const cause = err && typeof err === "object" ? err.cause : undefined;
  if (!cause) return base;
  const code = typeof cause.code === "string" ? cause.code : "";
  const detail = typeof cause.message === "string" ? cause.message : "";
  const extra = [code, detail].filter(Boolean).join(": ");
  return extra ? `${base} (${extra})` : base;
}

function parseUpstreamErrorMessage(status, errText) {
  const text = String(errText || "");
  let parsedMsg = text.slice(0, 1200);
  try {
    const j = JSON.parse(text);
    parsedMsg = j?.error?.message || j?.message || j?.detail || parsedMsg;
  } catch {
    const titleMatch = /<title>([^<]{1,200})<\/title>/i.exec(text);
    if (titleMatch) parsedMsg = titleMatch[1].trim();
  }
  return String(parsedMsg || `Mistral answered HTTP ${status}`);
}

function classifyErrorType(status) {
  if (status === 429) return "rate_limit_error";
  if (status === 401 || status === 403) return "authentication_error";
  if (status >= 500) return "server_error";
  return "invalid_request_error";
}

async function readErrorBodyWithTimeout(upstream, timeoutMs, abortController) {
  let timer = null;
  try {
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        abortController.abort(new Error(`Upstream error body timeout after ${Math.round(timeoutMs / 1000)}s`));
        upstream.body?.cancel?.().catch(() => {});
      }, timeoutMs);
    }
    return await upstream.text();
  } catch {
    return "";
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function hasExplicitSessionKey(headers = {}, body = {}) {
  const explicit = [
    headers["x-session-id"],
    headers["x-conversation-id"],
    headers["x-affinity"],
    headers["x-session-affinity"],
    headers["x-claude-code-session-id"],
    headers["session-id"],
    headers["session_id"],
    headers["conversation-id"],
    headers["conversation_id"],
    headers["thread-id"],
    headers["thread_id"],
    body?.prompt_cache_key,
    body?.metadata?.session_id,
    body?.metadata?.conversation_id,
    body?.session_id,
    body?.user,
  ];
  return explicit.some((val) => typeof val === "string" && val.trim().length > 0);
}

/**
 * Identify stateless short single-turn requests (such as New-API / One-API `"hi"`
 * channel health checks or load probes) that carry no explicit session header.
 * Skipping sticky session pinning & `x-affinity` for these prevents concurrent
 * probes with identical prompts from colliding on a single account and replica.
 */
export function isStatelessShortProbe(headers = {}, body = {}) {
  if (hasExplicitSessionKey(headers, body)) return false;
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (messages.length !== 1) return false;
  const msg = messages[0];
  if (!msg || typeof msg !== "object" || msg.role !== "user") return false;
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return false;
  const content = msg.content;
  if (typeof content === "string") {
    return content.trim().length <= 256;
  }
  if (Array.isArray(content)) {
    let textLen = 0;
    for (const part of content) {
      if (typeof part === "string") {
        textLen += part.length;
      } else if (
        part &&
        typeof part === "object" &&
        (part.type === "text" || part.type === "input_text") &&
        typeof part.text === "string"
      ) {
        textLen += part.text.length;
      } else {
        return false;
      }
      if (textLen > 256) return false;
    }
    return true;
  }
  return false;
}

export function resolveBaseTimeoutMs(settings = {}, isStream = false) {
  const fallback = isStream
    ? DEFAULT_GATEWAY_SETTINGS.firstTokenTimeoutSec
    : DEFAULT_GATEWAY_SETTINGS.nonStreamHeadersTimeoutSec;
  const raw = isStream ? settings.firstTokenTimeoutSec : settings.nonStreamHeadersTimeoutSec;
  const value = Number(raw);
  const seconds =
    raw === undefined || raw === null || raw === "" || !Number.isFinite(value)
      ? fallback
      : Math.max(0, Math.round(value));
  return seconds > 0 ? seconds * 1_000 : 0;
}

/**
 * Resolve the timeout for a sequential upstream attempt phase.
 * For streaming requests with remaining failover candidates, applies an adaptive
 * payload-aware fast-failover cap (10s / 15s / 20s / 25s) so silent upstream hangs
 * switch accounts quickly even when pool saturation disables hedged racing, while
 * preserving the full configured timeout on the final attempt so large cold-prefill
 * prompts never false-502.
 */
export function resolveAttemptTimeoutMs(
  settings = {},
  isStream = false,
  { hasMoreCandidates = false, payloadBytes = 0 } = {},
) {
  const baseMs = resolveBaseTimeoutMs(settings, isStream);
  if (!isStream || !hasMoreCandidates || baseMs <= 10_000) {
    return baseMs;
  }
  const bytes = Number.isFinite(Number(payloadBytes)) ? Math.max(0, Number(payloadBytes)) : 0;
  let fastCapMs = 10_000;
  if (bytes > 2_000_000) fastCapMs = 25_000;
  else if (bytes > 1_000_000) fastCapMs = 20_000;
  else if (bytes > 320_000) fastCapMs = 15_000;
  return Math.min(baseMs, fastCapMs);
}

function sendOpenAiError(res, status, message, { type = "api_error", code = null, headers = {} } = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(
    JSON.stringify({
      error: {
        message,
        type,
        param: null,
        code,
      },
    }),
  );
}

function buildCommonResponseHeaders({ account, bucket, failovers, hedged = false, sessionId, offloadedImages }) {
  const asciiHeader = (value) => encodeURIComponent(String(value ?? "")).slice(0, 200);
  return {
    "x-mistral-vibe-account": asciiHeader(account.name),
    "x-mistral-vibe-account-id": account.id,
    "x-mistral-vibe-bucket": bucket,
    "x-mistral-vibe-failovers": String(failovers),
    ...(hedged ? { "x-mistral-vibe-hedged": "1" } : {}),
    ...(sessionId ? { "x-mistral-vibe-session": asciiHeader(sessionId) } : {}),
    ...(offloadedImages > 0 ? { "x-mistral-vibe-offloaded-images": String(offloadedImages) } : {}),
  };
}

/**
 * GET /v1/models — OpenAI-compatible model list merged from curated catalogue + live discovery.
 */
export async function handleOpenAiModels(req, res, { store, auth }) {
  const authResult = auth.authenticateProxy(req);
  if (!authResult.ok) {
    sendOpenAiError(res, authResult.status, authResult.error, {
      type: "invalid_request_error",
      code: "invalid_api_key",
    });
    return;
  }

  const accounts = store.listAccounts();
  const rows = buildMergedCatalogue(store, accounts).filter((row) => row.enabled);
  const nowSec = Math.floor(Date.now() / 1000);

  const data = rows.map((row) => ({
    id: row.id,
    object: "model",
    created: nowSec,
    owned_by: "mistral-vibe",
    display_name: row.name,
    context_window: row.contextWindow,
    max_tokens: row.maxTokens,
    vision: row.vision,
    reasoning: row.reasoning,
    ...(row.levels.length > 0 ? { reasoning_levels: row.levels, default_reasoning_effort: row.defaultEffort } : {}),
    ...(row.cost ? { pricing: row.cost } : {}),
    ...(row.knownDiscoveryCount > 0 ? { served_accounts: row.servedCount, tier_gated: row.tierGated } : {}),
  }));

  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify({ object: "list", data }));
}

/**
 * POST /v1/chat/completions — OpenAI-compatible chat completions proxy with
 * multi-account pooling, dynamic candidate reselection, 6s smart hedged streaming
 * race, session-sticky affinity, automatic failover, and SQLite usage logging.
 */
function classifyFailureKind(status, code = "", reason = "") {
  const c = String(code || "").toLowerCase();
  const r = String(reason || "").toUpperCase();
  if (status === 499) return "client_abort";
  if (c.includes("timeout")) return "timeout";
  if (status === 429) return r.includes("CAPACITY") || c.includes("capacity") ? "capacity_429" : "rate_limit";
  if (status === 402) return "quota_402";
  if (status >= 400 && status < 500) return "client_4xx";
  if (status >= 500) return c.includes("transport") ? "transport" : "upstream_5xx";
  return "transport";
}

export async function handleOpenAiChatCompletions(req, res, ctx) {
  const {
    config = null,
    store,
    pool,
    auth,
    authResult: preAuth = null,
    monitor = null,
    bodyReadyAt = 0,
    hedgeDelayMs,
  } = ctx;
  const startedAt = Date.now();
  const prepOriginAt = Number(bodyReadyAt) > 0 ? Number(bodyReadyAt) : startedAt;
  let gatewayPrepMs = -1;
  const markFirstUpstreamDispatch = (now = Date.now()) => {
    if (gatewayPrepMs < 0) {
      gatewayPrepMs = Math.max(0, now - prepOriginAt);
    }
  };
  const resolvedGatewayPrepMs = () => (gatewayPrepMs >= 0 ? gatewayPrepMs : Math.max(0, Date.now() - prepOriginAt));
  const emitPerf = (sample) => {
    monitor?.record?.({ gatewayPrepMs: resolvedGatewayPrepMs(), ...sample });
  };
  const authResult = preAuth ?? auth.authenticateProxy(req);
  if (!authResult.ok) {
    sendOpenAiError(res, authResult.status, authResult.error, {
      type: "invalid_request_error",
      code: "invalid_api_key",
    });
    return;
  }

  if (!ctx.body || typeof ctx.body !== "object") {
    sendOpenAiError(res, 400, "Request body must be a JSON object.", {
      type: "invalid_request_error",
      code: "invalid_json",
    });
    return;
  }

  const modelId = typeof ctx.body.model === "string" ? ctx.body.model.trim() : "";
  if (modelId.length === 0) {
    sendOpenAiError(res, 400, "Field `model` is required.", {
      type: "invalid_request_error",
      code: "missing_model",
    });
    return;
  }

  if (!Array.isArray(ctx.body.messages) || ctx.body.messages.length === 0) {
    sendOpenAiError(res, 400, "Field `messages` must be a non-empty array.", {
      type: "invalid_request_error",
      code: "missing_messages",
    });
    return;
  }

  const disabledIds = store.listDisabledModelIds();
  if (disabledIds.has(modelId)) {
    sendOpenAiError(res, 403, `Model "${modelId}" is disabled in gateway settings.`, {
      type: "invalid_request_error",
      code: "model_disabled",
    });
    return;
  }

  const settings = store.getSettings();
  const storedModels = store.listStoredModels();
  const modelEntry = resolveModelEntry(modelId, storedModels);
  const statelessProbe = isStatelessShortProbe(req.headers, ctx.body);
  const sessionId = statelessProbe ? "" : deriveSessionId(req.headers, ctx.body);
  const isStream = ctx.body.stream === true;

  // Initial availability check (individual attempts dynamically re-query fresh pool state)
  const initialSelection = pool.selectCandidates({
    modelId,
    sessionId,
  });

  if (initialSelection.totalAccounts === 0) {
    ctx.body = null;
    sendOpenAiError(
      res,
      503,
      "No Mistral accounts are configured in the gateway pool. Open the Web dashboard to sign in or add an API key.",
      { type: "server_error", code: "no_accounts_configured" },
    );
    return;
  }

  if (initialSelection.candidates.length === 0) {
    ctx.body = null;
    const retryAfterSec =
      initialSelection.soonestRetryAt > Date.now()
        ? Math.max(1, Math.ceil((initialSelection.soonestRetryAt - Date.now()) / 1000))
        : 30;
    const isQuota = initialSelection.blockedReason === "quota";
    const isRateLimit = initialSelection.blockedReason === "rate_limit" || !initialSelection.blockedReason;
    const status = isQuota ? 402 : isRateLimit ? 429 : 503;
    const errType = isQuota ? "insufficient_quota" : isRateLimit ? "rate_limit_error" : "server_error";
    const errMsg = isQuota
      ? `All Mistral Vibe accounts in the pool have exhausted their configured budget. Retry in ${retryAfterSec}s.`
      : isRateLimit
        ? `All Mistral Vibe accounts in the pool are currently rate-limited. Retry in ${retryAfterSec}s.`
        : `All Mistral Vibe accounts in the pool are temporarily unavailable. Retry in ${retryAfterSec}s.`;
    store.recordRequest({
      sessionId,
      model: modelId,
      proxyKeyId: authResult.keyId,
      stream: isStream,
      status,
      latencyMs: Date.now() - startedAt,
      error: errMsg,
    });
    emitPerf({
      at: Date.now(),
      status,
      stream: isStream,
      model: modelId,
      latencyMs: Date.now() - startedAt,
      failureKind: isQuota ? "quota_402" : isRateLimit ? "rate_limit" : "upstream_5xx",
      error: errMsg,
    });
    sendOpenAiError(res, status, errMsg, {
      type: errType,
      code: "pool_unavailable",
      headers: { "retry-after": String(retryAfterSec) },
    });
    return;
  }

  // Encode serialized payload directly into a compact UTF-8 Buffer (off V8's JS heap,
  // O(1) byteLength, zero re-encoding across hedged/failover legs) and release all
  // references as soon as upstream response commits.
  const payloadByBucket = new Map();
  const payloadFor = (bucket) => {
    let cached = payloadByBucket.get(bucket);
    if (!cached) {
      const { payloadJson, offloadedImages } = prepareMistralPayload(ctx.body, { modelEntry, settings, bucket });
      const payloadBody = Buffer.from(payloadJson, "utf8");
      cached = {
        payloadBody,
        payloadBytes: payloadBody.byteLength,
        offloadedImages,
      };
      payloadByBucket.set(bucket, cached);
    }
    return cached;
  };
  const releaseRequestPayloads = () => {
    payloadByBucket.clear();
    ctx.body = null;
  };

  // Tie upstream fetch lifetime to client disconnect
  const clientAbort = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  req.on("close", onClientClose);
  res.on("close", onClientClose);

  const attemptLimit = Math.max(1, Number(initialSelection.maxAttempts) || settings.maxFailoverAttempts || 3);
  const skippedAccountIds = new Set();
  const activeAccountIds = new Set();
  const triedAccountBuckets = new Set();

  const findFreshCandidates = () => {
    const excludeIds = new Set([...skippedAccountIds, ...activeAccountIds]);
    const fresh = pool.selectCandidates({
      modelId,
      sessionId,
      excludeIds,
    });
    return fresh.candidates.filter((item) => !triedAccountBuckets.has(`${item.account.id}:${item.bucket}`));
  };

  const pickNextCandidate = ({ requireUnderCap = false } = {}) => {
    const freshList = findFreshCandidates();
    if (freshList.length === 0) return { candidate: null, hasMoreAfter: false };
    const softCap = Number.isFinite(settings.maxConcurrentPerAccount) ? settings.maxConcurrentPerAccount : 0;
    const pickedIndex =
      requireUnderCap && softCap > 0
        ? freshList.findIndex((item) => pool.getAccountInFlight(item.account.id) < softCap)
        : 0;
    if (pickedIndex === -1) return { candidate: null, hasMoreAfter: freshList.length > 0 };
    const candidate = freshList[pickedIndex];
    const pickedKey = `${candidate.account.id}:${candidate.bucket}`;
    const hasMoreAfter = freshList.some(
      (item, idx) => idx !== pickedIndex && `${item.account.id}:${item.bucket}` !== pickedKey,
    );
    return { candidate, hasMoreAfter };
  };

  try {
    if (!isStream) {
      await handleNonStreamingChat({
        res,
        config,
        store,
        pool,
        authResult,
        emitPerf,
        markFirstUpstreamDispatch,
        modelId,
        storedModels,
        settings,
        sessionId,
        startedAt,
        clientAbort,
        attemptLimit,
        skippedAccountIds,
        triedAccountBuckets,
        pickNextCandidate,
        payloadFor,
        releaseRequestPayloads,
      });
      return;
    }

    await handleStreamingChat({
      res,
      config,
      store,
      pool,
      authResult,
      emitPerf,
      markFirstUpstreamDispatch,
      modelId,
      storedModels,
      settings,
      sessionId,
      startedAt,
      clientAbort,
      attemptLimit,
      hedgeDelayMs,
      skippedAccountIds,
      activeAccountIds,
      triedAccountBuckets,
      pickNextCandidate,
      findFreshCandidates,
      payloadFor,
      releaseRequestPayloads,
    });
  } finally {
    releaseRequestPayloads();
    req.off("close", onClientClose);
    res.off("close", onClientClose);
  }
}

async function handleNonStreamingChat({
  res,
  config,
  store,
  pool,
  authResult,
  emitPerf,
  markFirstUpstreamDispatch,
  modelId,
  storedModels,
  settings,
  sessionId,
  startedAt,
  clientAbort,
  attemptLimit,
  skippedAccountIds,
  triedAccountBuckets,
  pickNextCandidate,
  payloadFor,
  releaseRequestPayloads,
}) {
  let failovers = 0;
  let attemptsExecuted = 0;
  let lastAccount = null;
  let lastOutboundIp = "";
  let lastFailure = { status: 502, message: "Upstream request failed", type: "api_error", code: "upstream_error" };

  while (attemptsExecuted < attemptLimit) {
    const { candidate } = pickNextCandidate({ requireUnderCap: false });
    if (!candidate) break;

    const { account, bucket } = candidate;
    triedAccountBuckets.add(`${account.id}:${bucket}`);
    attemptsExecuted += 1;
    lastAccount = account;

    const { payloadBody, payloadBytes, offloadedImages } = payloadFor(bucket);
    const bearerKey = bucket === "api" ? account.studioApiKey || account.apiKey : account.apiKey;
    const baseURL = (account.baseURL || settings.defaultBaseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");
    const url = `${baseURL}/chat/completions`;
    const headers = {
      "user-agent": ATTRIBUTION_UA,
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${bearerKey}`,
      ...(settings.bypassRewrite ? { "x-bili-passthrough": "1" } : {}),
      ...affinityHeader(baseURL, sessionId, settings.sendAffinity),
    };

    const attemptTimeoutMs = resolveAttemptTimeoutMs(settings, false, {
      hasMoreCandidates: attemptsExecuted < attemptLimit,
      payloadBytes,
    });

    const attemptAbort = new AbortController();
    let timedOutMessage = "";
    let ftTimer = null;
    let hardTimer = null;
    const clearFtTimer = () => {
      if (ftTimer !== null) {
        clearTimeout(ftTimer);
        ftTimer = null;
      }
    };
    const clearAttemptTimers = () => {
      clearFtTimer();
      if (hardTimer !== null) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
    };

    hardTimer = setTimeout(() => {
      timedOutMessage = "Upstream request hard timeout after 600s";
      attemptAbort.abort(new Error(timedOutMessage));
    }, HARD_TIMEOUT_MS);

    if (attemptTimeoutMs > 0) {
      ftTimer = setTimeout(() => {
        timedOutMessage = `Upstream headers timeout after ${Math.round(attemptTimeoutMs / 1000)}s`;
        attemptAbort.abort(new Error(timedOutMessage));
      }, attemptTimeoutMs);
    }

    const signal = AbortSignal.any([clientAbort.signal, attemptAbort.signal]);
    const localAddress = resolveAccountOutboundIp(account, config);
    lastOutboundIp = localAddress;
    const attemptStartedAt = Date.now();
    markFirstUpstreamDispatch(attemptStartedAt);

    pool.acquireAccount(account.id);
    try {
      let upstream;
      let headersMs = 0;
      let upstreamKongMs = -1;
      let upstreamEnvoyMs = -1;
      try {
        upstream = await upstreamFetch(url, {
          method: "POST",
          headers,
          body: payloadBody,
          signal,
          localAddress,
        });
        headersMs = Math.max(1, Date.now() - attemptStartedAt);
        const hdrLat = extractUpstreamLatencyHeaders(upstream.headers);
        upstreamKongMs = hdrLat.upstreamKongMs;
        upstreamEnvoyMs = hdrLat.upstreamEnvoyMs;
      } catch (err) {
        clearFtTimer();
        if (clientAbort.signal.aborted) {
          const latencyMs = Date.now() - startedAt;
          store.recordRequest({
            sessionId,
            accountId: account.id,
            accountName: account.name,
            proxyKeyId: authResult.keyId,
            model: modelId,
            stream: false,
            status: 499,
            latencyMs,
            error: "Client closed connection",
          });
          emitPerf({
            at: Date.now(),
            status: 499,
            stream: false,
            model: modelId,
            accountId: account.id,
            accountName: account.name,
            outboundIp: localAddress,
            failovers,
            attempts: attemptsExecuted,
            latencyMs,
            failureKind: "client_abort",
          });
          return;
        }
        const message = timedOutMessage || formatFetchError(err);
        pool.recordAccountFailure(account.id, { status: 0, transportError: message, bucket });
        skippedAccountIds.add(account.id);
        lastFailure = {
          status: 502,
          message: `Could not reach Mistral upstream (${account.name}): ${message}`,
          type: "server_error",
          code: timedOutMessage ? "upstream_first_token_timeout" : "upstream_transport_error",
        };
        if (attemptsExecuted < attemptLimit && pickNextCandidate({ requireUnderCap: false }).candidate) {
          failovers += 1;
          continue;
        }
        break;
      }

      if (!upstream.ok) {
        clearFtTimer();
        const errText = await readErrorBodyWithTimeout(upstream, ERROR_BODY_TIMEOUT_MS, attemptAbort);
        const outcome = pool.recordAccountFailure(account.id, {
          status: upstream.status,
          headers: upstream.headers,
          bodyText: errText,
          bucket,
          modelId,
        });

        lastFailure = {
          status: upstream.status,
          message: parseUpstreamErrorMessage(upstream.status, errText),
          type: classifyErrorType(upstream.status),
          code: outcome.reason.toLowerCase().replace(/\s+/g, "_"),
        };

        if (!outcome.sameAccountBucketFailover) {
          skippedAccountIds.add(account.id);
        }

        if (outcome.failover && attemptsExecuted < attemptLimit && pickNextCandidate({ requireUnderCap: false }).candidate) {
          failovers += 1;
          continue;
        }

        const latencyMs = Date.now() - startedAt;
        store.recordRequest({
          sessionId,
          accountId: account.id,
          accountName: account.name,
          proxyKeyId: authResult.keyId,
          model: modelId,
          stream: false,
          status: upstream.status,
          latencyMs,
          error: lastFailure.message,
        });
        emitPerf({
          at: Date.now(),
          status: upstream.status,
          stream: false,
          model: modelId,
          accountId: account.id,
          accountName: account.name,
          outboundIp: localAddress,
          headersMs,
          upstreamKongMs,
          upstreamEnvoyMs,
          failovers,
          attempts: attemptsExecuted,
          latencyMs,
          failureKind: classifyFailureKind(upstream.status, lastFailure.code, outcome.reason),
          error: lastFailure.message,
        });
        sendOpenAiError(res, lastFailure.status, lastFailure.message, {
          type: lastFailure.type,
          code: lastFailure.code,
        });
        return;
      }

      pool.captureLimits(account.id, upstream.headers, upstream.status);

      // Keep ftTimer armed through upstream.json() so a stalled 200 JSON body still times out & fails over
      let rawJson;
      try {
        rawJson = await upstream.json();
      } catch (err) {
        if (clientAbort.signal.aborted) {
          store.recordRequest({
            sessionId,
            accountId: account.id,
            accountName: account.name,
            proxyKeyId: authResult.keyId,
            model: modelId,
            stream: false,
            status: 499,
            latencyMs: Date.now() - startedAt,
            error: "Client closed connection",
          });
          return;
        }
        const message = timedOutMessage || formatFetchError(err);
        pool.recordAccountFailure(account.id, { status: 0, transportError: message, bucket });
        skippedAccountIds.add(account.id);
        lastFailure = {
          status: 502,
          message: `Mistral upstream returned incomplete JSON (${account.name}): ${message}`,
          type: "server_error",
          code: timedOutMessage ? "upstream_first_token_timeout" : "upstream_transport_error",
        };
        if (attemptsExecuted < attemptLimit && pickNextCandidate({ requireUnderCap: false }).candidate) {
          failovers += 1;
          continue;
        }
        break;
      } finally {
        clearFtTimer();
      }

      releaseRequestPayloads();
      pool.recordAccountSuccess(account.id);
      if (sessionId) pool.pinSession(sessionId, account.id);
      store.touchAccountUsed(account.id);

      const { response: transformed, usage } = transformNonStreamingResponse(rawJson, {
        reasoningOutputMode: settings.reasoningOutputMode,
      });
      const priced = calculateUsageCost(modelId, usage, storedModels);
      const latencyMs = Date.now() - startedAt;
      store.recordRequest({
        sessionId,
        accountId: account.id,
        accountName: account.name,
        proxyKeyId: authResult.keyId,
        model: modelId,
        stream: false,
        status: 200,
        latencyMs,
        inputTokens: priced.inputTokens,
        cacheReadTokens: priced.cacheReadTokens,
        outputTokens: priced.outputTokens,
        totalTokens: priced.totalTokens,
        costUsd: priced.costUsd,
        unpricedTokens: priced.unpricedTokens,
      });
      emitPerf({
        at: Date.now(),
        status: 200,
        stream: false,
        model: modelId,
        accountId: account.id,
        accountName: account.name,
        outboundIp: localAddress,
        headersMs,
        upstreamKongMs,
        upstreamEnvoyMs,
        failovers,
        attempts: attemptsExecuted,
        latencyMs,
        inputTokens: priced.inputTokens,
        cacheReadTokens: priced.cacheReadTokens,
        outputTokens: priced.outputTokens,
      });
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...buildCommonResponseHeaders({
          account,
          bucket,
          failovers,
          sessionId,
          offloadedImages,
        }),
      });
      res.end(JSON.stringify(transformed));
      return;
    } finally {
      clearAttemptTimers();
      pool.releaseAccount(account.id);
    }
  }

  const finalLatencyMs = Date.now() - startedAt;
  store.recordRequest({
    sessionId,
    accountId: lastAccount?.id ?? "",
    accountName: lastAccount?.name ?? "",
    model: modelId,
    proxyKeyId: authResult.keyId,
    stream: false,
    status: lastFailure.status,
    latencyMs: finalLatencyMs,
    error: lastFailure.message,
  });
  emitPerf({
    at: Date.now(),
    status: lastFailure.status,
    stream: false,
    model: modelId,
    accountId: lastAccount?.id ?? "",
    accountName: lastAccount?.name ?? "",
    outboundIp: lastOutboundIp,
    failovers,
    attempts: attemptsExecuted,
    latencyMs: finalLatencyMs,
    failureKind: classifyFailureKind(lastFailure.status, lastFailure.code),
    error: lastFailure.message,
  });
  sendOpenAiError(res, lastFailure.status, lastFailure.message, {
    type: lastFailure.type,
    code: lastFailure.code,
  });
}

async function handleStreamingChat({
  res,
  config,
  store,
  pool,
  authResult,
  emitPerf,
  markFirstUpstreamDispatch,
  modelId,
  storedModels,
  settings,
  sessionId,
  startedAt,
  clientAbort,
  attemptLimit,
  hedgeDelayMs,
  skippedAccountIds,
  activeAccountIds,
  triedAccountBuckets,
  pickNextCandidate,
  findFreshCandidates,
  payloadFor,
  releaseRequestPayloads,
}) {
  const effectiveHedgeDelayMs =
    hedgeDelayMs !== undefined ? Math.max(0, Number(hedgeDelayMs) || 0) : DEFAULT_STREAM_HEDGE_DELAY_MS;
  const baseTimeoutMs = resolveBaseTimeoutMs(settings, true);
  const hedgingAllowed =
    effectiveHedgeDelayMs > 0 &&
    attemptLimit > 1 &&
    (baseTimeoutMs === 0 || baseTimeoutMs > effectiveHedgeDelayMs);

  let attemptsLaunched = 0;
  let failovers = 0;
  let lastAccount = null;
  let lastOutboundIp = "";
  let lastFailure = { status: 502, message: "Upstream request failed", type: "api_error", code: "upstream_error" };

  let winner = null;
  let fatalClientError = null;
  let clientDisconnected = false;
  let hedgeBlockedByPool = false;
  let settled = false;

  const activeLegs = new Set();
  let hedgeTimer = null;

  const clearHedgeTimer = () => {
    if (hedgeTimer !== null) {
      clearTimeout(hedgeTimer);
      hedgeTimer = null;
    }
  };

  let resolveRace;
  const raceDone = new Promise((resolve) => {
    resolveRace = resolve;
  });

  const finishRace = () => {
    if (settled) return;
    settled = true;
    clearHedgeTimer();
    resolveRace();
  };

  const cancelAllOtherLegs = (keepLeg = null) => {
    for (const leg of activeLegs) {
      if (leg === keepLeg) continue;
      leg.canceledByWin = true;
      leg.clearTimers();
      leg.abort.abort(new Error("Canceled because another hedged leg won"));
    }
  };

  const onRaceClientAbort = () => {
    if (settled) return;
    clientDisconnected = true;
    cancelAllOtherLegs(null);
    finishRace();
  };
  clientAbort.signal.addEventListener("abort", onRaceClientAbort, { once: true });

  const scheduleNextHedge = () => {
    clearHedgeTimer();
    if (!hedgingAllowed || settled || winner || fatalClientError || clientAbort.signal.aborted) return;
    if (attemptsLaunched >= attemptLimit) return;
    if (activeLegs.size >= MAX_STREAM_HEDGE_LEGS || activeLegs.size === 0) return;

    hedgeTimer = setTimeout(() => {
      hedgeTimer = null;
      if (settled || winner || fatalClientError || clientAbort.signal.aborted) return;
      if (attemptsLaunched >= attemptLimit || activeLegs.size >= MAX_STREAM_HEDGE_LEGS) return;

      // Only spawn a parallel hedge leg when an unused healthy account has under-cap headroom.
      const { candidate: hedgeCandidate, hasMoreAfter } = pickNextCandidate({ requireUnderCap: true });
      if (hedgeCandidate) {
        launchLeg(hedgeCandidate, { isHedge: true, hasMoreAfter });
        scheduleNextHedge();
        return;
      }

      // Pool is saturated: disable hedging and fall back to tightened sequential fast-failover
      // so stuck legs still switch cleanly without amplifying total cluster concurrency.
      hedgeBlockedByPool = true;
      const hasFallback = findFreshCandidates().length > 0;
      if (hasFallback && baseTimeoutMs > 0) {
        for (const activeLeg of activeLegs) {
          const fastCapMs = resolveAttemptTimeoutMs(settings, true, {
            hasMoreCandidates: true,
            payloadBytes: activeLeg.payloadBytes,
          });
          if (fastCapMs > 0 && fastCapMs < baseTimeoutMs) {
            const elapsed = Date.now() - activeLeg.startedAt;
            const remaining = Math.max(100, fastCapMs - elapsed);
            activeLeg.clearFtTimer();
            activeLeg.ftTimer = setTimeout(() => {
              activeLeg.timedOutMessage = `Upstream first-token timeout after ${Math.round(fastCapMs / 1000)}s`;
              activeLeg.abort.abort(new Error(activeLeg.timedOutMessage));
            }, remaining);
          }
        }
      }
    }, effectiveHedgeDelayMs);
  };

  const handleLegFailure = (leg, { canFailover = true, fatalResult = null } = {}) => {
    leg.clearTimers();
    leg.releaseOnce();

    if (leg.canceledByWin || winner || settled) return;

    if (clientAbort.signal.aborted) {
      clientDisconnected = true;
      cancelAllOtherLegs(null);
      finishRace();
      return;
    }

    if (fatalResult) {
      fatalClientError = fatalResult;
      cancelAllOtherLegs(null);
      finishRace();
      return;
    }

    if (!canFailover) {
      if (activeLegs.size === 0) finishRace();
      return;
    }

    if (activeLegs.size === 0) {
      if (attemptsLaunched < attemptLimit) {
        const { candidate: next, hasMoreAfter } = pickNextCandidate({ requireUnderCap: false });
        if (next) {
          failovers += 1;
          launchLeg(next, { isHedge: false, hasMoreAfter });
          scheduleNextHedge();
          return;
        }
      }
      finishRace();
      return;
    }

    // Another leg is already racing; count this failover and backfill if a leg has waited >= hedge delay.
    failovers += 1;
    if (hedgingAllowed && attemptsLaunched < attemptLimit && activeLegs.size < MAX_STREAM_HEDGE_LEGS) {
      let oldestStart = Infinity;
      for (const activeLeg of activeLegs) {
        if (activeLeg.startedAt < oldestStart) oldestStart = activeLeg.startedAt;
      }
      if (Date.now() - oldestStart >= effectiveHedgeDelayMs) {
        const { candidate: replacement, hasMoreAfter } = pickNextCandidate({ requireUnderCap: true });
        if (replacement) {
          launchLeg(replacement, { isHedge: true, hasMoreAfter });
        }
      }
      scheduleNextHedge();
    }
  };

  const runLeg = async (leg, payloadBody) => {
    const { account, bucket } = leg;
    const bearerKey = bucket === "api" ? account.studioApiKey || account.apiKey : account.apiKey;
    const baseURL = (account.baseURL || settings.defaultBaseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");
    const url = `${baseURL}/chat/completions`;
    const headers = {
      "user-agent": ATTRIBUTION_UA,
      "content-type": "application/json",
      accept: "text/event-stream",
      authorization: `Bearer ${bearerKey}`,
      ...(settings.bypassRewrite ? { "x-bili-passthrough": "1" } : {}),
      ...affinityHeader(baseURL, sessionId, settings.sendAffinity),
    };
    const signal = AbortSignal.any([clientAbort.signal, leg.abort.signal]);
    const localAddress = resolveAccountOutboundIp(account, config);
    leg.outboundIp = localAddress;
    lastOutboundIp = localAddress;
    markFirstUpstreamDispatch(Date.now());

    try {
      let upstream;
      try {
        upstream = await upstreamFetch(url, {
          method: "POST",
          headers,
          body: payloadBody,
          signal,
          localAddress,
        });
        leg.headersMs = Math.max(1, Date.now() - leg.startedAt);
        const hdrLat = extractUpstreamLatencyHeaders(upstream.headers);
        leg.upstreamKongMs = hdrLat.upstreamKongMs;
        leg.upstreamEnvoyMs = hdrLat.upstreamEnvoyMs;
      } catch (err) {
        if (leg.canceledByWin || winner || settled) return;
        if (clientAbort.signal.aborted) {
          handleLegFailure(leg, { canFailover: false });
          return;
        }
        const message = leg.timedOutMessage || formatFetchError(err);
        pool.recordAccountFailure(account.id, { status: 0, transportError: message, bucket });
        skippedAccountIds.add(account.id);
        lastFailure = {
          status: 502,
          message: `Could not reach Mistral upstream (${account.name}): ${message}`,
          type: "server_error",
          code: leg.timedOutMessage ? "upstream_first_token_timeout" : "upstream_transport_error",
        };
        handleLegFailure(leg, { canFailover: true });
        return;
      }

      if (leg.canceledByWin || winner || settled) {
        upstream.body?.cancel?.().catch(() => {});
        return;
      }

      if (!upstream.ok) {
        leg.clearFtTimer();
        const errText = await readErrorBodyWithTimeout(upstream, ERROR_BODY_TIMEOUT_MS, leg.abort);
        if (leg.canceledByWin || winner || settled) return;

        const outcome = pool.recordAccountFailure(account.id, {
          status: upstream.status,
          headers: upstream.headers,
          bodyText: errText,
          bucket,
          modelId,
        });

        const failure = {
          status: upstream.status,
          message: parseUpstreamErrorMessage(upstream.status, errText),
          type: classifyErrorType(upstream.status),
          code: outcome.reason.toLowerCase().replace(/\s+/g, "_"),
        };
        lastFailure = failure;

        if (!outcome.sameAccountBucketFailover) {
          skippedAccountIds.add(account.id);
        }

        if (!outcome.failover) {
          handleLegFailure(leg, {
            canFailover: false,
            fatalResult: { account, status: upstream.status, failure },
          });
          return;
        }

        handleLegFailure(leg, { canFailover: true });
        return;
      }

      pool.captureLimits(account.id, upstream.headers, upstream.status);

      // Wait for first meaningful SSE output BEFORE committing HTTP 200 headers
      const transformer = new MistralSseTransformer({
        reasoningOutputMode: settings.reasoningOutputMode,
      });
      leg.transformer = transformer;
      const reader = upstream.body?.getReader() ?? null;
      leg.reader = reader;

      let firstChunkOut = "";
      let firstTokenMs = 0;
      let streamDone = !reader;
      let preCommitErr = null;

      try {
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (leg.canceledByWin || winner || settled) return;
            if (done) {
              streamDone = true;
              const tail = transformer.flush();
              if (tail.length > 0) {
                firstChunkOut += tail;
              }
              if (transformer.sawMeaningfulOutput && firstTokenMs === 0) {
                firstTokenMs = Math.max(1, Date.now() - startedAt);
              }
              break;
            }
            const out = transformer.push(value);
            if (out.length > 0) {
              firstChunkOut += out;
            }
            if (transformer.sawMeaningfulOutput) {
              firstTokenMs = Math.max(1, Date.now() - startedAt);
              break;
            }
          }
        }
      } catch (err) {
        preCommitErr = err;
      } finally {
        leg.clearFtTimer();
      }

      if (leg.canceledByWin || winner || settled) return;

      // Empty HTTP 200 stream EOF (no meaningful token, finish_reason, or [DONE]) is a transport failure
      if (!preCommitErr && streamDone && !transformer.sawMeaningfulOutput) {
        preCommitErr = new Error("Upstream closed HTTP 200 stream before emitting any output");
      }

      if (preCommitErr) {
        if (clientAbort.signal.aborted) {
          handleLegFailure(leg, { canFailover: false });
          return;
        }
        const message = leg.timedOutMessage || formatFetchError(preCommitErr);
        pool.recordAccountFailure(account.id, { status: 0, transportError: message, bucket });
        skippedAccountIds.add(account.id);
        lastFailure = {
          status: 502,
          message: `Mistral stream failed before first token (${account.name}): ${message}`,
          type: "server_error",
          code: leg.timedOutMessage ? "upstream_first_token_timeout" : "upstream_transport_error",
        };
        handleLegFailure(leg, { canFailover: true });
        return;
      }

      if (clientAbort.signal.aborted) {
        handleLegFailure(leg, { canFailover: false });
        return;
      }

      // First leg to emit meaningful output wins synchronously and cancels losing legs!
      const nowWin = Date.now();
      leg.firstChunkOut = firstChunkOut;
      leg.firstTokenMs = firstTokenMs || Math.max(1, nowWin - startedAt);
      leg.winnerTtftMs = Math.max(1, nowWin - leg.startedAt);
      leg.streamDone = streamDone;
      winner = leg;
      cancelAllOtherLegs(leg);
      finishRace();
    } catch (unexpectedErr) {
      if (leg.canceledByWin || winner || settled) return;
      const message = formatFetchError(unexpectedErr);
      pool.recordAccountFailure(account.id, { status: 0, transportError: message, bucket });
      skippedAccountIds.add(account.id);
      lastFailure = {
        status: 502,
        message: `Mistral stream failed unexpectedly (${account.name}): ${message}`,
        type: "server_error",
        code: "upstream_transport_error",
      };
      handleLegFailure(leg, { canFailover: true });
    } finally {
      if (winner !== leg) {
        leg.clearTimers();
        try {
          await leg.reader?.cancel();
        } catch {
          // Ignore already closed stream
        }
        leg.releaseOnce();
      }
    }
  };

  const launchLeg = (candidate, { isHedge = false, hasMoreAfter = false } = {}) => {
    const { account, bucket } = candidate;
    const { payloadBody, payloadBytes, offloadedImages } = payloadFor(bucket);

    triedAccountBuckets.add(`${account.id}:${bucket}`);
    activeAccountIds.add(account.id);
    attemptsLaunched += 1;
    lastAccount = account;

    pool.acquireAccount(account.id);

    const legAbort = new AbortController();
    const leg = {
      account,
      bucket,
      isHedge,
      offloadedImages,
      payloadBytes,
      startedAt: Date.now(),
      abort: legAbort,
      timedOutMessage: "",
      canceledByWin: false,
      released: false,
      ftTimer: null,
      hardTimer: null,
      reader: null,
      transformer: null,
      firstChunkOut: "",
      firstTokenMs: 0,
      winnerTtftMs: 0,
      headersMs: 0,
      upstreamKongMs: -1,
      upstreamEnvoyMs: -1,
      outboundIp: "",
      streamDone: false,
      clearFtTimer() {
        if (this.ftTimer !== null) {
          clearTimeout(this.ftTimer);
          this.ftTimer = null;
        }
      },
      clearTimers() {
        this.clearFtTimer();
        if (this.hardTimer !== null) {
          clearTimeout(this.hardTimer);
          this.hardTimer = null;
        }
      },
      releaseOnce() {
        if (this.released) return;
        this.released = true;
        activeAccountIds.delete(this.account.id);
        activeLegs.delete(this);
        pool.releaseAccount(this.account.id);
      },
    };
    activeLegs.add(leg);

    leg.hardTimer = setTimeout(() => {
      leg.timedOutMessage = "Upstream request hard timeout after 600s";
      leg.abort.abort(new Error(leg.timedOutMessage));
    }, HARD_TIMEOUT_MS);

    // When hedging is enabled, keep racing legs alive up to baseTimeoutMs so legitimate
    // large cold prefills are never killed early while stuck legs lose to parallel hedges.
    // When hedging is disabled, apply adaptive fast-failover caps on non-final attempts.
    const legTimeoutMs = hedgingAllowed
      ? baseTimeoutMs
      : resolveAttemptTimeoutMs(settings, true, {
          hasMoreCandidates: attemptsLaunched < attemptLimit && hasMoreAfter,
          payloadBytes,
        });

    if (legTimeoutMs > 0) {
      leg.ftTimer = setTimeout(() => {
        leg.timedOutMessage = `Upstream first-token timeout after ${Math.round(legTimeoutMs / 1000)}s`;
        leg.abort.abort(new Error(leg.timedOutMessage));
      }, legTimeoutMs);
    }

    void runLeg(leg, payloadBody);
  };

  try {
    const { candidate: firstCandidate, hasMoreAfter } = pickNextCandidate({ requireUnderCap: false });
    if (firstCandidate) {
      launchLeg(firstCandidate, { isHedge: false, hasMoreAfter });
      scheduleNextHedge();
      await raceDone;
    }
  } finally {
    clearHedgeTimer();
    clientAbort.signal.removeEventListener("abort", onRaceClientAbort);
  }

  // Case 1: A winning leg produced meaningful first-token output — commit SSE stream!
  if (winner) {
    const winningLeg = winner;
    try {
      releaseRequestPayloads();
      if (clientAbort.signal.aborted) {
        store.recordRequest({
          sessionId,
          accountId: winningLeg.account.id,
          accountName: winningLeg.account.name,
          proxyKeyId: authResult.keyId,
          model: modelId,
          stream: true,
          status: 499,
          latencyMs: Date.now() - startedAt,
          error: "Client closed connection",
        });
        return;
      }

      pool.recordAccountSuccess(winningLeg.account.id);
      if (sessionId) pool.pinSession(sessionId, winningLeg.account.id);
      store.touchAccountUsed(winningLeg.account.id);

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        ...buildCommonResponseHeaders({
          account: winningLeg.account,
          bucket: winningLeg.bucket,
          failovers,
          hedged: winningLeg.isHedge,
          sessionId,
          offloadedImages: winningLeg.offloadedImages,
        }),
      });
      if (winningLeg.firstChunkOut.length > 0 && !res.writableEnded) {
        res.write(winningLeg.firstChunkOut);
      }

      let streamError = "";
      let firstTokenMs = winningLeg.firstTokenMs;
      try {
        if (winningLeg.reader && !winningLeg.streamDone && !winningLeg.transformer.sentDone) {
          while (true) {
            const { done, value } = await winningLeg.reader.read();
            if (done) break;
            const out = winningLeg.transformer.push(value);
            if (out.length > 0 && !res.writableEnded) {
              if (firstTokenMs === 0) firstTokenMs = Math.max(1, Date.now() - startedAt);
              res.write(out);
            }
            if (winningLeg.transformer.sentDone) break;
          }
          if (!winningLeg.transformer.sentDone) {
            const tail = winningLeg.transformer.flush();
            if (tail.length > 0 && !res.writableEnded) {
              res.write(tail);
            }
          }
        }
      } catch (err) {
        if (!clientAbort.signal.aborted) {
          streamError = err instanceof Error ? err.message : String(err);
        }
      } finally {
        if (!res.writableEnded) res.end();
      }

      const completedCleanly = winningLeg.transformer.sentDone || winningLeg.streamDone;
      const finalStatus = streamError ? 502 : clientAbort.signal.aborted && !completedCleanly ? 499 : 200;
      const finalLatencyMs = Date.now() - startedAt;
      const priced = calculateUsageCost(modelId, winningLeg.transformer.usage, storedModels);
      store.recordRequest({
        sessionId,
        accountId: winningLeg.account.id,
        accountName: winningLeg.account.name,
        proxyKeyId: authResult.keyId,
        model: modelId,
        stream: true,
        status: finalStatus,
        latencyMs: finalLatencyMs,
        firstTokenMs,
        inputTokens: priced.inputTokens,
        cacheReadTokens: priced.cacheReadTokens,
        outputTokens: priced.outputTokens,
        totalTokens: priced.totalTokens,
        costUsd: priced.costUsd,
        unpricedTokens: priced.unpricedTokens,
        error: streamError,
      });
      emitPerf({
        at: Date.now(),
        status: finalStatus,
        stream: true,
        model: modelId,
        accountId: winningLeg.account.id,
        accountName: winningLeg.account.name,
        outboundIp: winningLeg.outboundIp,
        ttftMs: firstTokenMs,
        winnerTtftMs: winningLeg.winnerTtftMs,
        headersMs: winningLeg.headersMs,
        upstreamKongMs: winningLeg.upstreamKongMs,
        upstreamEnvoyMs: winningLeg.upstreamEnvoyMs,
        failovers,
        hedged: winningLeg.isHedge,
        hedgeBlockedByPool,
        attempts: attemptsLaunched,
        latencyMs: finalLatencyMs,
        inputTokens: priced.inputTokens,
        cacheReadTokens: priced.cacheReadTokens,
        outputTokens: priced.outputTokens,
        failureKind: finalStatus === 200 ? "" : finalStatus === 499 ? "client_abort" : "transport",
        error: streamError,
      });
      return;
    } finally {
      winningLeg.clearTimers();
      try {
        await winningLeg.reader?.cancel();
      } catch {
        // Ignore already closed stream
      }
      winningLeg.releaseOnce();
    }
  }

  // Case 2: Client disconnected before any leg succeeded
  if (clientDisconnected || clientAbort.signal.aborted) {
    const abortLatencyMs = Date.now() - startedAt;
    store.recordRequest({
      sessionId,
      accountId: lastAccount?.id ?? "",
      accountName: lastAccount?.name ?? "",
      proxyKeyId: authResult.keyId,
      model: modelId,
      stream: true,
      status: 499,
      latencyMs: abortLatencyMs,
      error: "Client closed connection",
    });
    emitPerf({
      at: Date.now(),
      status: 499,
      stream: true,
      model: modelId,
      accountId: lastAccount?.id ?? "",
      accountName: lastAccount?.name ?? "",
      outboundIp: lastOutboundIp,
      failovers,
      hedgeBlockedByPool,
      attempts: attemptsLaunched,
      latencyMs: abortLatencyMs,
      failureKind: "client_abort",
    });
    return;
  }

  // Case 3: Non-retryable upstream client error (e.g., HTTP 400)
  if (fatalClientError) {
    const fatalLatencyMs = Date.now() - startedAt;
    store.recordRequest({
      sessionId,
      accountId: fatalClientError.account.id,
      accountName: fatalClientError.account.name,
      proxyKeyId: authResult.keyId,
      model: modelId,
      stream: true,
      status: fatalClientError.status,
      latencyMs: fatalLatencyMs,
      error: fatalClientError.failure.message,
    });
    emitPerf({
      at: Date.now(),
      status: fatalClientError.status,
      stream: true,
      model: modelId,
      accountId: fatalClientError.account.id,
      accountName: fatalClientError.account.name,
      outboundIp: lastOutboundIp,
      failovers,
      attempts: attemptsLaunched,
      latencyMs: fatalLatencyMs,
      failureKind: classifyFailureKind(fatalClientError.status, fatalClientError.failure.code),
      error: fatalClientError.failure.message,
    });
    sendOpenAiError(res, fatalClientError.failure.status, fatalClientError.failure.message, {
      type: fatalClientError.failure.type,
      code: fatalClientError.failure.code,
    });
    return;
  }

  // Case 4: All failover / hedged attempts failed
  const failedLatencyMs = Date.now() - startedAt;
  store.recordRequest({
    sessionId,
    accountId: lastAccount?.id ?? "",
    accountName: lastAccount?.name ?? "",
    model: modelId,
    proxyKeyId: authResult.keyId,
    stream: true,
    status: lastFailure.status,
    latencyMs: failedLatencyMs,
    error: lastFailure.message,
  });
  emitPerf({
    at: Date.now(),
    status: lastFailure.status,
    stream: true,
    model: modelId,
    accountId: lastAccount?.id ?? "",
    accountName: lastAccount?.name ?? "",
    outboundIp: lastOutboundIp,
    failovers,
    hedgeBlockedByPool,
    attempts: attemptsLaunched,
    latencyMs: failedLatencyMs,
    failureKind: classifyFailureKind(lastFailure.status, lastFailure.code),
    error: lastFailure.message,
  });
  sendOpenAiError(res, lastFailure.status, lastFailure.message, {
    type: lastFailure.type,
    code: lastFailure.code,
  });
}
