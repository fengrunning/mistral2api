import { ATTRIBUTION_UA, DEFAULT_BASE_URL, DEFAULT_GATEWAY_SETTINGS } from "./config.js";
import { resolveAccountOutboundIp, upstreamFetch } from "./http-client.js";
import {
  extractContentParts,
  MistralSseTransformer,
  prepareMistralPayload,
} from "./mistral-wire.js";

const MIN_HARD_TIMEOUT_MS = 120_000;
const MAX_PREVIEW_CHARS = 4_000;
const TEST_PROMPT = "hi";

function formatFetchError(err) {
  const base = err instanceof Error ? err.message : String(err);
  const cause = err && typeof err === "object" ? err.cause : undefined;
  if (!cause) return base;
  const code = typeof cause.code === "string" ? cause.code : "";
  const detail = typeof cause.message === "string" ? cause.message : "";
  const extra = [code, detail].filter(Boolean).join(": ");
  return extra ? `${base} (${extra})` : base;
}

function parseUpstreamError(status, rawText) {
  const text = String(rawText || "").trim();
  if (text.length === 0) return `Mistral answered HTTP ${status}`;
  try {
    const parsed = JSON.parse(text);
    const message = parsed?.error?.message || parsed?.message || parsed?.detail;
    if (typeof message === "string" && message.trim().length > 0) return message.trim().slice(0, 1_200);
  } catch {
    // Fall through to HTML/plain-text handling below.
  }
  const titleMatch = /<title>([^<]{1,200})<\/title>/i.exec(text);
  if (titleMatch) return titleMatch[1].trim();
  return text.slice(0, 1_200);
}

function appendCapped(current, addition) {
  if (current.length >= MAX_PREVIEW_CHARS) return current;
  return current + addition.slice(0, MAX_PREVIEW_CHARS - current.length);
}

function inspectTransformedSse(text, accumulator) {
  let sawDone = false;
  let sawOutput = false;

  for (const rawEvent of String(text || "").split(/\r?\n\r?\n/)) {
    const payload = rawEvent
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
      .trim();
    if (payload.length === 0) continue;
    if (payload === "[DONE]") {
      sawDone = true;
      continue;
    }

    let event;
    try {
      event = JSON.parse(payload);
    } catch {
      continue;
    }

    const delta = event?.choices?.[0]?.delta;
    if (!delta || typeof delta !== "object") continue;

    const answerText = extractContentParts(delta.content)
      .filter((part) => part.kind === "text")
      .map((part) => part.text)
      .join("");
    const reasoningText = extractContentParts(delta.reasoning_content)
      .filter((part) => part.kind === "text")
      .map((part) => part.text)
      .join("");
    const hasToolCall = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;

    if (answerText.length > 0) {
      accumulator.answer = appendCapped(accumulator.answer, answerText);
      sawOutput = true;
    }
    if (reasoningText.length > 0) {
      accumulator.reasoning = appendCapped(accumulator.reasoning, reasoningText);
      sawOutput = true;
    }
    if (hasToolCall) sawOutput = true;
  }

  return { sawDone, sawOutput };
}

/**
 * Run a short, real streaming request against one concrete account.
 * This intentionally bypasses pool selection, cooldowns, request logs, and failover so
 * the dashboard test reflects exactly the selected account and never disturbs routing.
 */
export async function runAccountStreamTest({ account, modelId, modelEntry, settings, bucket = "vibe", config = null }) {
  const startedAt = Date.now();
  const bearerKey = bucket === "api" ? account.studioApiKey || account.apiKey : account.apiKey;
  const baseURL = (account.baseURL || settings.defaultBaseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const resultBase = {
    accountId: account.id,
    accountName: account.name,
    model: modelId,
    bucket,
    status: 0,
    firstTokenMs: 0,
    latencyMs: 0,
    prompt: TEST_PROMPT,
    preview: "",
    usage: null,
  };

  if (!bearerKey) {
    return {
      ...resultBase,
      ok: false,
      error: `账号「${account.name}」没有可用于 ${bucket === "api" ? "Studio/API" : "Vibe Code"} 的密钥。`,
    };
  }

  const { payloadJson } = prepareMistralPayload(
    {
      model: modelId,
      messages: [{ role: "user", content: TEST_PROMPT }],
      max_tokens: 512,
      temperature: 0,
      stream: true,
    },
    { modelEntry, settings, bucket },
  );

  const firstTokenTimeoutSec = Number.isFinite(Number(settings.firstTokenTimeoutSec))
    ? Number(settings.firstTokenTimeoutSec)
    : DEFAULT_GATEWAY_SETTINGS.firstTokenTimeoutSec;
  const firstTokenTimeoutMs = firstTokenTimeoutSec > 0 ? firstTokenTimeoutSec * 1_000 : 0;
  const hardTimeoutMs = Math.max(
    MIN_HARD_TIMEOUT_MS,
    firstTokenTimeoutMs > 0 ? firstTokenTimeoutMs + 30_000 : 0,
  );

  const controller = new AbortController();
  let abortMessage = "";
  const hardTimer = setTimeout(() => {
    abortMessage = `账号流式测试超过 ${Math.round(hardTimeoutMs / 1_000)}s，已中止。`;
    controller.abort();
  }, hardTimeoutMs);
  let firstTokenTimer = null;
  if (firstTokenTimeoutMs > 0) {
    firstTokenTimer = setTimeout(() => {
      abortMessage = `Upstream first-token timeout after ${Math.round(firstTokenTimeoutMs / 1_000)}s`;
      controller.abort();
    }, firstTokenTimeoutMs);
  }
  const clearFirstTokenTimer = () => {
    if (firstTokenTimer !== null) {
      clearTimeout(firstTokenTimer);
      firstTokenTimer = null;
    }
  };

  const transformer = new MistralSseTransformer({
    reasoningOutputMode: settings.reasoningOutputMode,
  });
  const accumulator = { answer: "", reasoning: "" };
  let reader = null;
  let upstreamStatus = 0;
  let firstTokenMs = 0;

  try {
    let upstream;
    try {
      upstream = await upstreamFetch(`${baseURL}/chat/completions`, {
        method: "POST",
        headers: {
          "user-agent": ATTRIBUTION_UA,
          "content-type": "application/json",
          accept: "text/event-stream",
          authorization: `Bearer ${bearerKey}`,
          ...(settings.bypassRewrite ? { "x-bili-passthrough": "1" } : {}),
        },
        body: payloadJson,
        signal: controller.signal,
        localAddress: resolveAccountOutboundIp(account, config),
      });
    } catch (err) {
      return {
        ...resultBase,
        ok: false,
        status: upstreamStatus,
        latencyMs: Date.now() - startedAt,
        error: abortMessage || formatFetchError(err),
      };
    }

    upstreamStatus = upstream.status;
    if (!upstream.ok) {
      const rawError = await upstream.text().catch(() => "");
      return {
        ...resultBase,
        ok: false,
        status: upstream.status,
        latencyMs: Date.now() - startedAt,
        error: parseUpstreamError(upstream.status, rawError),
      };
    }

    reader = upstream.body?.getReader() ?? null;
    if (!reader) {
      return {
        ...resultBase,
        ok: false,
        status: upstream.status,
        latencyMs: Date.now() - startedAt,
        error: "上游返回了空响应体。",
      };
    }

    let sawOutput = false;
    let sawDone = false;
    while (!sawDone) {
      const { done, value } = await reader.read();
      if (done) break;
      const out = transformer.push(value);
      if (out.length === 0) continue;
      const inspected = inspectTransformedSse(out, accumulator);
      sawDone = inspected.sawDone;
      if (inspected.sawOutput) {
        sawOutput = true;
        if (firstTokenMs === 0) {
          firstTokenMs = Math.max(1, Date.now() - startedAt);
          clearFirstTokenTimer();
        }
      }
    }

    if (!sawDone) {
      const tail = transformer.flush();
      if (tail.length > 0) {
        const inspected = inspectTransformedSse(tail, accumulator);
        if (inspected.sawOutput) {
          sawOutput = true;
          if (firstTokenMs === 0) firstTokenMs = Math.max(1, Date.now() - startedAt);
        }
      }
    }

    const preview = accumulator.answer.trim() || accumulator.reasoning.trim();
    return {
      ...resultBase,
      ok: sawOutput,
      status: upstream.status,
      firstTokenMs,
      latencyMs: Date.now() - startedAt,
      preview: preview || (sawOutput ? "（模型返回了工具调用，未返回文本）" : ""),
      usage: transformer.usage,
      ...(sawOutput ? {} : { error: "上游流式请求已结束，但没有返回可展示的内容。" }),
    };
  } catch (err) {
    return {
      ...resultBase,
      ok: false,
      status: upstreamStatus,
      firstTokenMs,
      latencyMs: Date.now() - startedAt,
      preview: accumulator.answer.trim() || accumulator.reasoning.trim(),
      error: abortMessage || formatFetchError(err),
    };
  } finally {
    clearFirstTokenTimer();
    clearTimeout(hardTimer);
    try {
      await reader?.cancel();
    } catch {
      // Reader may already be closed.
    }
  }
}
