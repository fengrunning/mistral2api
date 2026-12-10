import { createHash, randomBytes } from "node:crypto";
import { ATTRIBUTION_UA, DEFAULT_BASE_URL, LEGAL_KEY } from "./config.js";
import { resolveAccountOutboundIp, upstreamFetch } from "./http-client.js";

const DEFAULT_CONSOLE_BASE = "https://console.mistral.ai";
const SIGN_IN_ATTEMPT_TTL_MS = 5 * 60 * 1000;

function pkcePair() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function safeConsoleUrl(value, consoleBase) {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    const expected = new URL(consoleBase).origin;
    const url = new URL(value);
    if (url.origin !== expected || url.username !== "" || url.password !== "") return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

async function fetchJsonUrl(url, init = {}, timeoutMs = 15000) {
  const response = await upstreamFetch(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: "application/json",
      "user-agent": ATTRIBUTION_UA,
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let payload;
  try {
    payload = text.length > 0 ? JSON.parse(text) : {};
  } catch {
    payload = { raw: text.slice(0, 200) };
  }
  return { status: response.status, ok: response.ok, payload };
}

/**
 * Manages Mistral Console PKCE S256 sign-in attempts in memory.
 * Supports binding a new pool account or re-authenticating an existing account.
 */
export class PkceManager {
  constructor(store, pool, { consoleBase = DEFAULT_CONSOLE_BASE } = {}) {
    this.store = store;
    this.pool = pool;
    this.consoleBase = consoleBase.replace(/\/+$/, "");
    this.attempts = new Map();
  }

  #prune(now = Date.now()) {
    for (const [id, attempt] of this.attempts) {
      if (attempt.expiresAt <= now) this.attempts.delete(id);
    }
  }

  async start({ accountId = "", name = "", baseURL = "", priority = 100 } = {}) {
    let outboundIp = "";
    if (accountId) {
      const existing = this.store.getAccount(accountId);
      if (!existing) {
        const err = new Error("Target account not found.");
        err.status = 404;
        throw err;
      }
      outboundIp = resolveAccountOutboundIp(existing, this.pool?.config);
    } else if (typeof this.store.pickLeastUsedOutboundIp === "function") {
      outboundIp = this.store.pickLeastUsedOutboundIp();
    }

    const { verifier, challenge } = pkcePair();
    const createUrl = `${this.consoleBase}/api/vibe/sign-in`;
    const created = await fetchJsonUrl(createUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code_challenge: challenge, code_challenge_method: "S256" }),
      localAddress: outboundIp,
    });

    if (!created.ok) {
      const err = new Error(`Mistral sign-in could not start (HTTP ${created.status})`);
      err.status = 502;
      throw err;
    }

    const processId = created.payload?.process_id;
    const signInUrl = safeConsoleUrl(created.payload?.sign_in_url, this.consoleBase);
    const pollUrl = safeConsoleUrl(created.payload?.poll_url, this.consoleBase);
    const remoteExpiry = Date.parse(typeof created.payload?.expires_at === "string" ? created.payload.expires_at : "");

    if (
      typeof processId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(processId) ||
      !signInUrl ||
      !pollUrl ||
      !Number.isFinite(remoteExpiry)
    ) {
      const err = new Error("Mistral sign-in returned an unexpected response.");
      err.status = 502;
      throw err;
    }

    this.#prune();
    const expiresAt = Math.min(remoteExpiry, Date.now() + SIGN_IN_ATTEMPT_TTL_MS);
    this.attempts.set(processId, {
      verifier,
      pollUrl,
      expiresAt,
      accountId: String(accountId || ""),
      outboundIp,
      name: String(name || "").trim(),
      baseURL: String(baseURL || "").trim(),
      priority: Number.isFinite(Number(priority)) ? Math.round(Number(priority)) : 100,
    });

    return { processId, signInUrl, expiresAt };
  }

  async poll(processId) {
    const attempt = this.attempts.get(processId);
    if (!attempt) {
      return { httpStatus: 404, body: { status: "unknown", error: "No active sign-in attempt for that processId." } };
    }
    if (Date.now() > attempt.expiresAt) {
      this.attempts.delete(processId);
      return { httpStatus: 200, body: { status: "expired" } };
    }

    const polled = await fetchJsonUrl(attempt.pollUrl, { localAddress: attempt.outboundIp });
    if (!polled.ok) {
      return { httpStatus: 200, body: { status: "pending", warning: `Poll returned HTTP ${polled.status}` } };
    }

    const status = polled.payload?.status;
    if (status === "pending") {
      return { httpStatus: 200, body: { status: "pending" } };
    }

    if (status !== "completed") {
      this.attempts.delete(processId);
      return {
        httpStatus: 200,
        body: {
          status: status === "expired" ? "expired" : status === "denied" ? "denied" : "failed",
          error: typeof polled.payload?.message === "string" ? polled.payload.message : undefined,
        },
      };
    }

    const exchangeToken = polled.payload?.exchange_token;
    if (typeof exchangeToken !== "string" || exchangeToken.length === 0) {
      this.attempts.delete(processId);
      return {
        httpStatus: 502,
        body: { status: "failed", error: "Mistral sign-in completed without an exchange token." },
      };
    }

    const exchangeUrl = `${this.consoleBase}/api/vibe/sign-in/${encodeURIComponent(processId)}/exchange`;
    const exchanged = await fetchJsonUrl(exchangeUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ exchange_token: exchangeToken, code_verifier: attempt.verifier }),
      localAddress: attempt.outboundIp,
    });
    this.attempts.delete(processId);

    const key = typeof exchanged.payload?.api_key === "string" ? exchanged.payload.api_key.trim() : "";
    if (!exchanged.ok || key.length === 0 || !LEGAL_KEY.test(key)) {
      return {
        httpStatus: 502,
        body: { status: "failed", error: `Mistral key exchange failed (HTTP ${exchanged.status}).` },
      };
    }

    const settings = this.store.getSettings();
    let account;
    if (attempt.accountId) {
      account = this.store.updateAccount(attempt.accountId, { apiKey: key });
    }
    if (!account) {
      const count = this.store.listAccounts().length;
      account = this.store.createAccount({
        name: attempt.name || `Mistral Vibe #${count + 1}`,
        apiKey: key,
        baseURL: attempt.baseURL || settings.defaultBaseURL || DEFAULT_BASE_URL,
        outboundIp: attempt.outboundIp,
        priority: attempt.priority,
        enabled: true,
      });
    }

    // Best-effort immediate budget & model refresh so the new account card is populated right away
    try {
      account = await this.pool.refreshAccountBudget(account.id);
    } catch {
      // Non-fatal
    }
    this.pool.discoverAccountModels(account.id).catch(() => {});

    return {
      httpStatus: 200,
      body: { status: "done", account },
    };
  }
}
