import dns from "node:dns/promises";
import net, { isIP } from "node:net";
import tls from "node:tls";
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from "undici";

const CONNECT_TIMEOUT_MS = 15_000;
const KEEP_ALIVE_TIMEOUT_MS = 15_000;
const KEEP_ALIVE_MAX_TIMEOUT_MS = 120_000;
const TCP_KEEP_ALIVE_INITIAL_DELAY_MS = 10_000;
const DNS_CACHE_TTL_MS = 30_000;
const MAX_CACHED_TLS_SESSIONS = 100;

const dnsCache = new Map();
const dnsInFlight = new Map();

function hasProxyEnv(env = process.env) {
  return Boolean(
    String(env.HTTP_PROXY || env.http_proxy || "").trim() ||
      String(env.HTTPS_PROXY || env.https_proxy || "").trim(),
  );
}

function normalizeLocalAddress(localAddress) {
  const ip = String(localAddress ?? "").trim();
  return ip && isIP(ip) > 0 ? ip : "";
}

/**
 * Resolve host to an IP address with a short in-memory TTL cache and round-robin
 * rotation across returned records, avoiding repeated blocking calls into Node's
 * 4-thread libuv DNS threadpool under high concurrency.
 */
async function resolveCachedHost(hostname, family = 0) {
  if (!hostname || isIP(hostname) > 0) {
    return { address: hostname, family: isIP(hostname) };
  }
  const cacheKey = `${hostname}#${family}`;
  const now = Date.now();
  const cached = dnsCache.get(cacheKey);
  if (cached && cached.expiresAt > now && cached.records.length > 0) {
    const picked = cached.records[cached.cursor % cached.records.length];
    cached.cursor = (cached.cursor + 1) % cached.records.length;
    return picked;
  }

  let pending = dnsInFlight.get(cacheKey);
  if (!pending) {
    pending = dns
      .lookup(hostname, { all: true, ...(family > 0 ? { family } : {}) })
      .then((records) => {
        const valid = Array.isArray(records)
          ? records.filter((r) => r && typeof r.address === "string" && r.address.length > 0)
          : [];
        const ipv4Only = family === 0 ? valid.filter((r) => r.family === 4) : valid;
        const chosen = ipv4Only.length > 0 ? ipv4Only : valid;
        if (chosen.length > 0) {
          dnsCache.set(cacheKey, {
            records: chosen,
            cursor: 0,
            expiresAt: Date.now() + DNS_CACHE_TTL_MS,
          });
        }
        return chosen;
      })
      .finally(() => {
        if (dnsInFlight.get(cacheKey) === pending) {
          dnsInFlight.delete(cacheKey);
        }
      });
    dnsInFlight.set(cacheKey, pending);
  }

  const records = await pending;
  if (records.length === 0) {
    return { address: hostname, family };
  }
  const entry = dnsCache.get(cacheKey);
  if (entry && entry.records.length > 0) {
    const picked = entry.records[entry.cursor % entry.records.length];
    entry.cursor = (entry.cursor + 1) % entry.records.length;
    return picked;
  }
  return records[0];
}

function invalidateDnsCache(hostname, family = 0) {
  if (!hostname || isIP(hostname) > 0) return;
  dnsCache.delete(`${hostname}#${family}`);
}

class BoundedTlsSessionCache {
  constructor(maxSize = MAX_CACHED_TLS_SESSIONS) {
    this.maxSize = maxSize;
    this.map = new Map();
  }

  get(key) {
    const val = this.map.get(key);
    if (!val) return undefined;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key, session) {
    if (!key || !session) return;
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
    this.map.set(key, session);
  }

  clear() {
    this.map.clear();
  }
}

/**
 * Build an Undici connector with:
 * - Optional strict `localAddress` egress IP binding (Undici's built-in buildConnector overwrites it)
 * - In-memory TTL DNS caching to avoid starving Node's 4-thread UV_THREADPOOL
 * - Direct `tls.connect` with TLS session ticket resumption (1-RTT reconnects)
 * - Immediate TCP_NODELAY and 10s TCP keep-alive probing
 */
function createUpstreamConnector(localAddress, family, timeoutMs = CONNECT_TIMEOUT_MS) {
  const sessionCache = new BoundedTlsSessionCache();

  return (opts, cb) => {
    const targetHost = opts.hostname || opts.host;
    const protocol = opts.protocol || "https:";
    const port = Number(opts.port) || (protocol === "https:" ? 443 : 80);
    const servername = opts.servername || (isIP(targetHost) === 0 ? targetHost : undefined);
    let settled = false;
    let timer = null;
    let activeSocket = null;

    const done = (err, socket) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      cb(err, socket);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const suffix = localAddress ? ` (localAddress=${localAddress})` : "";
        const err = new Error(`Connect timeout after ${timeoutMs}ms${suffix}`);
        err.code = "UND_ERR_CONNECT_TIMEOUT";
        invalidateDnsCache(targetHost, family);
        activeSocket?.destroy(err);
        done(err, null);
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    }

    const connectWithTarget = (resolvedHost, resolvedFamily) => {
      if (settled) return;
      const effectiveFamily = family > 0 ? family : resolvedFamily;
      let socket;

      if (protocol === "https:") {
        const sessionKey = servername || targetHost;
        const tlsOptions = {
          highWaterMark: 16_384,
          ...(servername ? { servername } : {}),
          session: sessionCache.get(sessionKey),
          ALPNProtocols: ["http/1.1"],
        };
        if (opts.httpSocket) {
          tlsOptions.socket = opts.httpSocket;
        } else {
          tlsOptions.host = resolvedHost;
          tlsOptions.port = port;
          if (localAddress) tlsOptions.localAddress = localAddress;
          if (effectiveFamily > 0) tlsOptions.family = effectiveFamily;
          tlsOptions.autoSelectFamily = false;
        }
        socket = tls.connect(tlsOptions);
        socket.on("session", (session) => {
          sessionCache.set(sessionKey, session);
        });
      } else {
        socket =
          opts.httpSocket ||
          net.connect({
            highWaterMark: 64 * 1024,
            host: resolvedHost,
            port,
            ...(localAddress ? { localAddress } : {}),
            ...(effectiveFamily > 0 ? { family: effectiveFamily } : {}),
            autoSelectFamily: false,
          });
      }

      activeSocket = socket;
      socket.setNoDelay(true);
      socket.setKeepAlive(true, TCP_KEEP_ALIVE_INITIAL_DELAY_MS);

      const readyEvent = protocol === "https:" ? "secureConnect" : "connect";
      socket.once(readyEvent, () => done(null, socket));
      socket.once("error", (err) => {
        if (!opts.httpSocket && err?.code !== "EADDRNOTAVAIL") {
          invalidateDnsCache(targetHost, family);
        }
        done(err, null);
      });
    };

    if (opts.httpSocket || isIP(targetHost) > 0) {
      connectWithTarget(targetHost, isIP(targetHost));
      return;
    }

    resolveCachedHost(targetHost, family).then(
      (resolved) => connectWithTarget(resolved.address, resolved.family),
      (err) => done(err, null),
    );
  };
}

function createUpstreamDispatcher(localAddress = "") {
  const ip = normalizeLocalAddress(localAddress);
  const family = ip ? isIP(ip) : 0;
  const options = {
    // Explicitly disable H2 protocol probing so Undici Pool never serializes concurrent
    // connections behind `kProtocolProbe` on cold start or after idle connection churn.
    allowH2: false,
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    keepAliveMaxTimeout: KEEP_ALIVE_MAX_TIMEOUT_MS,
    headersTimeout: 0,
    bodyTimeout: 0,
    pipelining: 1,
    connect: createUpstreamConnector(ip, family, CONNECT_TIMEOUT_MS),
  };
  if (hasProxyEnv()) {
    return new EnvHttpProxyAgent({
      ...options,
      requestTls: { timeout: CONNECT_TIMEOUT_MS },
      proxyTls: { timeout: CONNECT_TIMEOUT_MS },
    });
  }
  return new Agent(options);
}

export function resolveAccountOutboundIp(account, config = null) {
  const ip = normalizeLocalAddress(account?.outboundIp);
  if (!ip) return "";
  if (config && Array.isArray(config.outboundIps)) {
    if (config.outboundIps.length === 0) return "";
    if (!config.outboundIps.includes(ip)) return "";
  }
  return ip;
}

const dispatchersByIp = new Map();

export function getUpstreamDispatcher(localAddress = "") {
  const key = normalizeLocalAddress(localAddress);
  let dispatcher = dispatchersByIp.get(key);
  if (!dispatcher) {
    dispatcher = createUpstreamDispatcher(key);
    dispatchersByIp.set(key, dispatcher);
  }
  return dispatcher;
}

export function upstreamFetch(url, init = {}) {
  const { localAddress, dispatcher, ...fetchInit } = init;
  return undiciFetch(url, {
    dispatcher: dispatcher ?? getUpstreamDispatcher(localAddress),
    ...fetchInit,
  });
}

export function clearDnsCache() {
  dnsCache.clear();
  dnsInFlight.clear();
}

export async function closeHttpClient() {
  clearDnsCache();
  if (dispatchersByIp.size === 0) return;
  const current = [...dispatchersByIp.values()];
  dispatchersByIp.clear();
  await Promise.allSettled(
    current.map(async (dispatcher) => {
      try {
        await dispatcher.close();
      } catch {
        // Ignore already closed dispatcher
      }
    }),
  );
}
