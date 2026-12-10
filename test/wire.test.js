import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAccountImportPayload, parseBatchAccountLines } from "../src/admin-api.js";
import { resolveModelEntry } from "../src/catalogue.js";
import { DEFAULT_GATEWAY_SETTINGS } from "../src/config.js";
import {
  affinityHeader,
  deriveSessionId,
  MistralSseTransformer,
  offloadExcessImages,
  prepareMistralPayload,
  shortToolId,
  stripWireFields,
  toMistralMessages,
  transformNonStreamingResponse,
} from "../src/mistral-wire.js";

describe("Mistral wire translation & cache safety", () => {
  it("normalizes tool call ids deterministically and moves tool images to adjacent user message", () => {
    const messages = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "Read screenshot.png" },
      {
        role: "assistant",
        content: "Reading now.",
        reasoning_content: "Let me inspect the image.",
        tool_calls: [
          {
            id: "chatcmpltool-very-long-id-0001",
            type: "function",
            function: { name: "read_image", arguments: '{"path":"screenshot.png"}' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "chatcmpltool-very-long-id-0001",
        content: [
          { type: "text", text: "Loaded screenshot.png" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
      { role: "user", content: "What do you see?" },
    ];

    const wire = toMistralMessages(messages, { replayReasoning: true });
    assert.equal(wire[0].role, "system");
    assert.equal(wire[2].role, "assistant");
    assert.equal(wire[2].reasoning_content, undefined);
    assert.ok(Array.isArray(wire[2].content));
    assert.equal(wire[2].content[0].type, "thinking");
    assert.equal(wire[2].tool_calls[0].id.length, 9);

    // Tool message is text-only and shares exact normalized 9-char id
    assert.equal(wire[3].role, "tool");
    assert.equal(wire[3].tool_call_id, wire[2].tool_calls[0].id);
    assert.equal(wire[3].content, "Loaded screenshot.png");

    // Buffered tool image flushed right after tool result as a user message
    assert.equal(wire[4].role, "user");
    assert.ok(Array.isArray(wire[4].content));
    assert.equal(wire[4].content[1].type, "image_url");
    assert.equal(wire[4].content[1].image_url, "data:image/png;base64,AAAA");
    assert.equal(wire[5].role, "user");
    assert.equal(wire[5].content, "What do you see?");
  });

  it("preserves all 30 structured tool results without dropping middle history", () => {
    const messages = [
      { role: "system", content: "You are a tool-using agent." },
      { role: "user", content: "Run 30 steps and keep every marker." },
    ];
    const markers = [];

    for (let index = 0; index < 30; index += 1) {
      const id = `call_${index}`;
      const marker = `TOOL_MIDDLE_${index}_${"x".repeat(240)}_END`;
      markers.push(marker);
      messages.push({
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id,
            type: "function",
            function: { name: "step", arguments: JSON.stringify({ index }) },
          },
        ],
      });

      const content =
        index % 4 === 0
          ? [{ type: "input_text", text: marker }]
          : index % 4 === 1
            ? [{ type: "tool_result", content: [{ type: "output_text", text: marker }] }]
            : index % 4 === 2
              ? { type: "tool_result", content: [{ type: "text", text: marker }] }
              : [{ type: "json", json: { marker } }];
      messages.push({ role: "tool", tool_call_id: id, content });
    }

    const wire = toMistralMessages(messages);
    const toolMessages = wire.filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 30);

    for (let index = 0; index < markers.length; index += 1) {
      assert.ok(toolMessages[index].content.includes(markers[index]));
      assert.ok(toolMessages[index].content.length >= markers[index].length);
    }

    const serialized = JSON.stringify(wire);
    for (const marker of markers) assert.ok(serialized.includes(marker));
  });

  it("produces distinct 9-char tool ids even for shared prefixes", () => {
    const a = shortToolId("chatcmpltool-0001", 0);
    const b = shortToolId("chatcmpltool-0002", 0);
    assert.equal(a.length, 9);
    assert.equal(b.length, 9);
    assert.notEqual(a, b);
  });

  it("strips forbidden Mistral wire fields even as first key", () => {
    const raw = JSON.stringify({
      model: "deepseek-v4-1-flash-1017",
      messages: [
        { reasoning_content: "secret", role: "assistant", content: "hi", cache_control: { type: "ephemeral" } },
      ],
    });
    const cleaned = JSON.parse(stripWireFields(raw));
    assert.equal("reasoning_content" in cleaned.messages[0], false);
    assert.equal("cache_control" in cleaned.messages[0], false);
    assert.equal(cleaned.messages[0].content, "hi");
  });

  it("enforces the 20-image cap in fixed quantum-4 batches for prefix cache stability", () => {
    const makeHistory = (count) =>
      Array.from({ length: count }, (_, idx) => ({
        role: "user",
        content: [
          { type: "text", text: `img ${idx + 1}` },
          { type: "image_url", image_url: `data:image/png;base64,IMG${idx + 1}` },
        ],
      }));

    const within = offloadExcessImages(makeHistory(20), { maxImages: 20, countQuantum: 4 });
    assert.equal(within.offloadedCount, 0);

    // 21, 22, 23, 24 images MUST all offload the exact same oldest 4 images so turns 21..24 share a prefix!
    const at21 = offloadExcessImages(makeHistory(21), { maxImages: 20, countQuantum: 4 });
    const at24 = offloadExcessImages(makeHistory(24), { maxImages: 20, countQuantum: 4 });
    assert.equal(at21.offloadedCount, 4);
    assert.equal(at24.offloadedCount, 4);
    assert.deepEqual(at21.messages.slice(0, 21), at24.messages.slice(0, 21));
    assert.match(at21.messages[0].content, /not a failed read/);

    // 25 images retires 8
    const at25 = offloadExcessImages(makeHistory(25), { maxImages: 20, countQuantum: 4 });
    assert.equal(at25.offloadedCount, 8);
  });

  it("restricts x-affinity to *.mistral.ai hosts and handles non-ASCII session ids", () => {
    assert.deepEqual(affinityHeader("https://api.mistral.ai/v1", "sess-123", true), { "x-affinity": "sess-123" });
    assert.deepEqual(affinityHeader("https://example.com/v1", "sess-123", true), {});
    assert.deepEqual(affinityHeader("https://api.mistral.ai/v1", "sess-123", false), {});

    const utf8Affinity = affinityHeader("https://api.mistral.ai/v1", "中文会话-1", true);
    assert.match(utf8Affinity["x-affinity"], /^[0-9a-f]{32}$/);

    const derived = deriveSessionId({}, { messages: [{ role: "user", content: "hello world" }] });
    assert.match(derived, /^auto-[0-9a-f]{16}$/);

    // Recognizes Codex CLI / Claude Code / session affinity headers and prompt_cache_key
    assert.equal(deriveSessionId({}, { prompt_cache_key: "codex-key-99" }), "codex-key-99");
    assert.equal(deriveSessionId({ "x-claude-code-session-id": "cc-sess-1" }, {}), "cc-sess-1");
    assert.equal(deriveSessionId({ "session-id": "hdr-sess-2" }, {}), "hdr-sess-2");
    assert.equal(deriveSessionId({ "x-session-affinity": "aff-sess-3" }, {}), "aff-sess-3");

    // Avoids colliding when unrelated agent conversations share >10 KB of system + <system-reminder> prefix
    const sharedSystem = `You are a coding agent.\n${"Rule line with detailed instructions.\n".repeat(400)}`;
    const sharedReminder = `<system-reminder>\n${"Static workspace rules and boilerplate context.\n".repeat(300)}</system-reminder>`;
    const convA = deriveSessionId({}, {
      messages: [
        { role: "system", content: sharedSystem },
        { role: "user", content: [{ type: "text", text: sharedReminder }, { type: "text", text: "Fix login bug in auth.ts" }] },
      ],
    });
    const convB = deriveSessionId({}, {
      messages: [
        { role: "system", content: sharedSystem },
        { role: "user", content: [{ type: "text", text: sharedReminder }, { type: "text", text: "Add pagination to orders table" }] },
      ],
    });
    assert.notEqual(convA, convB);

    // Stays 100% consistent from Turn 1 -> Turn 2 -> Turn 5 even when assistant reasoning_content is added or stripped
    const convATurn1 = [
      { role: "system", content: sharedSystem },
      { role: "user", content: [{ type: "text", text: sharedReminder }, { type: "text", text: "Fix login bug in auth.ts" }] },
    ];
    const convATurn2WithThinking = [
      ...convATurn1,
      { role: "assistant", content: "Checking auth.ts", reasoning_content: "Let me inspect the token check." },
      { role: "user", content: "Also check refresh tokens" },
    ];
    const convATurn5StrippedThinking = [
      ...convATurn1,
      { role: "assistant", content: "Checking auth.ts" },
      { role: "user", content: "Also check refresh tokens" },
      { role: "assistant", content: "Patched refresh flow" },
      { role: "user", content: "Run tests" },
    ];
    assert.equal(deriveSessionId({}, { messages: convATurn2WithThinking }), convA);
    assert.equal(deriveSessionId({}, { messages: convATurn5StrippedThinking }), convA);
  });

  it("parses multi-format batch account lines cleanly", () => {
    const text = [
      "# comment line",
      "",
      "user1@hotmail.com----PASS123----mstrl_vibeKey1----mstrl_studioKey1",
      "user2@hotmail.com----PASS456----mstrl_vibeKey2",
      "named-acc----mstrl_vibeKey3----mstrl_studioKey3",
      "short-acc|mstrl_vibeKey4",
      "mstrl_vibeKey5",
    ].join("\n");
    const rows = parseBatchAccountLines(text);
    assert.equal(rows.length, 5);
    assert.deepEqual(rows[0], { lineNo: 3, name: "user1@hotmail.com", apiKey: "mstrl_vibeKey1", studioApiKey: "mstrl_studioKey1" });
    assert.deepEqual(rows[1], { lineNo: 4, name: "user2@hotmail.com", apiKey: "mstrl_vibeKey2", studioApiKey: "" });
    assert.deepEqual(rows[2], { lineNo: 5, name: "named-acc", apiKey: "mstrl_vibeKey3", studioApiKey: "mstrl_studioKey3" });
    assert.deepEqual(rows[3], { lineNo: 6, name: "short-acc", apiKey: "mstrl_vibeKey4", studioApiKey: "" });
    assert.deepEqual(rows[4], { lineNo: 7, name: "", apiKey: "mstrl_vibeKey5", studioApiKey: "" });
  });

  it("parses JSON account backups while preserving per-account connection settings", () => {
    const payload = parseAccountImportPayload({
      text: JSON.stringify({
        format: "mistral-vibe-gateway-accounts",
        version: 1,
        accounts: [
          {
            name: "Backup Account",
            apiKey: "mstrl_backup_vibe",
            studioApiKey: "mstrl_backup_studio",
            baseURL: "https://example.test/v1",
            enabled: false,
            priority: 7,
          },
        ],
      }),
    });
    assert.equal(payload.source, "json");
    assert.deepEqual(payload.entries[0], {
      lineNo: 1,
      name: "Backup Account",
      apiKey: "mstrl_backup_vibe",
      studioApiKey: "mstrl_backup_studio",
      baseURL: "https://example.test/v1",
      enabled: false,
      priority: 7,
    });
    assert.throws(() => parseAccountImportPayload({ text: "{\"accounts\": [}" }), /有效的 JSON/);
  });
  it("prepares full Mistral payload with stop, max_tokens clamp, and reasoning_effort", () => {
    const modelEntry = resolveModelEntry("deepseek-v4-1-flash-1017");
    const { body } = prepareMistralPayload(
      {
        model: "deepseek-v4-1-flash-1017",
        messages: [{ role: "user", content: "hi" }],
        max_completion_tokens: 999999,
        stop: ["END", "STOP"],
        stream: true,
        stream_options: { include_usage: true },
      },
      { modelEntry, settings: DEFAULT_GATEWAY_SETTINGS },
    );
    assert.equal(body.max_tokens, 128000);
    assert.deepEqual(body.stop, ["END", "STOP"]);
    assert.equal(body.reasoning_effort, "high");
    assert.deepEqual(body.metadata, { call_source: "vibe_code" });
    assert.equal("stream_options" in body, false);

    const { body: withoutMeta } = prepareMistralPayload(
      { model: "deepseek-v4-1-flash-1017", messages: [{ role: "user", content: "hi" }] },
      { modelEntry, settings: { ...DEFAULT_GATEWAY_SETTINGS, callSource: "" } },
    );
    assert.equal("metadata" in withoutMeta, false);

    // Studio/API fallback bucket omits metadata.call_source even when callSource is configured
    const { body: apiBucketBody } = prepareMistralPayload(
      { model: "deepseek-v4-1-flash-1017", messages: [{ role: "user", content: "hi" }] },
      { modelEntry, settings: DEFAULT_GATEWAY_SETTINGS, bucket: "api" },
    );
    assert.equal("metadata" in apiBucketBody, false);
  });

  it("transforms Mistral thinking blocks in both non-streaming and streaming SSE modes", () => {
    const rawNonStream = {
      id: "cmpl-1",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: [{ type: "text", text: "step 1" }] },
              { type: "text", text: "final answer" },
            ],
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 200,
        total_tokens: 1200,
        prompt_tokens_details: { cached_tokens: 800 },
      },
    };

    const { response: rcResp, usage } = transformNonStreamingResponse(rawNonStream, {
      reasoningOutputMode: "reasoning_content",
    });
    assert.equal(rcResp.choices[0].message.reasoning_content, "step 1");
    assert.equal(rcResp.choices[0].message.content, "final answer");
    assert.deepEqual(usage, { inputTokens: 200, cacheReadTokens: 800, outputTokens: 200, totalTokens: 1200 });

    const { response: tagResp } = transformNonStreamingResponse(rawNonStream, {
      reasoningOutputMode: "think_tags",
    });
    assert.equal(tagResp.choices[0].message.content, "<think>\nstep 1\n</think>\nfinal answer");

    // SSE stream including trailing event without blank line
    const enc = new TextEncoder();
    const sse = new MistralSseTransformer({ reasoningOutputMode: "reasoning_content" });
    const chunk1 = sse.push(
      enc.encode(
        'data: {"id":"1","choices":[{"index":0,"delta":{"content":[{"type":"thinking","thinking":[{"type":"text","text":"hmm"}]}]}}]}\n\n',
      ),
    );
    assert.ok(chunk1.includes('"reasoning_content":"hmm"'));

    const chunk2 = sse.push(
      enc.encode(
        'data: {"id":"1","choices":[{"index":0,"delta":{"content":[{"type":"text","text":"ok"}]},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":30}}}',
      ),
    );
    assert.equal(chunk2, ""); // buffered until flush
    const flushed = sse.flush();
    assert.ok(flushed.includes('"content":"ok"'));
    assert.ok(flushed.includes("data: [DONE]"));
    assert.deepEqual(sse.usage, { inputTokens: 20, cacheReadTokens: 30, outputTokens: 10, totalTokens: 60 });

    // Plain-text fast-path chunks with CRLF, split across TCP packets, and final usage capture
    const fastSse = new MistralSseTransformer({ reasoningOutputMode: "reasoning_content" });
    const partA = fastSse.push(
      enc.encode('data: {"id":"f1","choices":[{"index":0,"delta":{"content":"Hel'),
    );
    assert.equal(partA, "");
    const partB = fastSse.push(
      enc.encode('lo "}}]}\r\n\r\ndata: {"id":"f1","choices":[{"index":0,"delta":{"content":"world"}}],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}\n\ndata: [DONE]\n\n'),
    );
    assert.ok(partB.includes('"content":"Hello "'));
    assert.ok(partB.includes('"content":"world"'));
    assert.ok(partB.includes("data: [DONE]"));
    assert.deepEqual(fastSse.usage, { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, totalTokens: 120 });

    // Leading empty role chunk does NOT mark meaningful output until real content/reasoning/tool_calls arrive
    const roleSse = new MistralSseTransformer({ reasoningOutputMode: "reasoning_content" });
    const roleOut = roleSse.push(
      enc.encode('data: {"id":"r1","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n'),
    );
    assert.ok(roleOut.includes('"role":"assistant"'));
    assert.equal(roleSse.sawMeaningfulOutput, false);
    const tokenOut = roleSse.push(
      enc.encode('data: {"id":"r1","choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\n'),
    );
    assert.ok(tokenOut.includes('"content":"Hi"'));
    assert.equal(roleSse.sawMeaningfulOutput, true);
  });
});
