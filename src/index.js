const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 15_000;
const RESOLVE_CACHE_MAX = 200;
const resolveCache = new Map();

function resolveCacheSet(key, value) {
  if (resolveCache.size >= RESOLVE_CACHE_MAX) {
    const oldest = resolveCache.keys().next().value;
    if (oldest !== undefined) resolveCache.delete(oldest);
  }
  resolveCache.set(key, value);
}

function isHttp(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function allowedOrigins(env) {
  return new Set(
    (env.MIYAMI_ORIGINS || "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
}

function requestOrigin(request) {
  const origin = request.headers.get("Origin");
  if (origin) return origin;

  const referer = request.headers.get("Referer");
  if (!referer) return null;

  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

function authorize(request, env) {
  const origin = requestOrigin(request);
  if (!origin || !allowedOrigins(env).has(origin)) return null;
  return origin;
}

const DEFAULT_PROXY_HOSTS = [
  "pixeldrain.com",
  "pixeldrain.dev",
  "hubcloud.ist",
  // MangaPill reader pages: CDN 403s unless Referer is mangapill.com.
  "cdn.readdetectiveconan.com",
];

function allowedHosts(env) {
  const extra = (env.PROXY_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return new Set([...DEFAULT_PROXY_HOSTS, ...extra]);
}

function upstreamAllowed(value, env) {
  try {
    const u = new URL(value);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    for (const base of allowedHosts(env)) {
      if (host === base || host.endsWith(`.${base}`)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// PROXY_KEY is the HMAC secret — it never appears in client URLs. The Next
// server mints `sig` over (path, url, referer, exp); the worker verifies.
async function verifySig(url, env) {
  const sig = url.searchParams.get("sig") || "";
  const exp = Number(url.searchParams.get("exp"));
  const target = url.searchParams.get("url") || "";
  if (!sig || !target || !Number.isFinite(exp) || exp * 1000 < Date.now() - 5 * 60 * 1000) return false;
  if (!env.PROXY_KEY) return false;
  const referer = url.searchParams.get("referer") || "";
  const data = `${url.pathname}\n${target}\n${referer}\n${exp}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.PROXY_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hex.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

async function signParams(pathname, target, referer, exp, env) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.PROXY_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${pathname}\n${target}\n${referer}\n${exp}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function corsHeaders(origin) {
  const headers = new Headers({
    "Access-Control-Allow-Headers": "Range, Content-Type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
    Vary: "Origin",
  });
  if (origin) headers.set("Access-Control-Allow-Origin", origin);
  return headers;
}

function textResponse(body, status, origin) {
  const headers = corsHeaders(origin);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  return new Response(body, { status, headers });
}

function jsonResponse(body, status, origin) {
  const headers = corsHeaders(origin);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

function extractDirect(html) {
  const files = [...html.matchAll(/https?:\/\/[^"'<>\s]+\.(?:mkv|mp4|m3u8|avi|webm|zip|rar)[^"'<>\s]*/gi)];
  if (files.length) return { file: files[0][0] };

  const encoded = html.match(/atob\s*\(\s*["']([A-Za-z0-9+/=]{20,})["']\s*\)/i);
  if (encoded) {
    try {
      const decoded = atob(encoded[1]);
      if (/^https?:\/\//.test(decoded)) return { next: decoded };
    } catch {}
  }

  const refresh = html.match(/http-equiv=["']refresh["'][^>]*url=(https?[^"'>\s]+)/i);
  if (refresh) return { next: refresh[1] };

  const location = html.match(/(?:window\.)?location(?:\.href)?\s*=\s*["'](https?[^"']+)["']/i);
  if (location) return { next: location[1] };

  const anchors = [...html.matchAll(/<a[^>]+href=["'](https?[^"']+)["']/gi)].map((match) => match[1]);
  const preferred = anchors.find((href) => /hubcloud|gdrive|pixel|cdn|download|redirect|dlink|workers\.dev/i.test(href));
  if (preferred) return { next: preferred };
  return { next: null };
}

async function handleProxy(request, url, origin) {
  const target = url.searchParams.get("url");
  if (!target || !isHttp(target)) return textResponse("bad url", 400, origin);

  const headers = new Headers({
    Accept: "*/*",
    "User-Agent": USER_AGENT,
  });
  headers.set("Referer", url.searchParams.get("referer") || `${new URL(target).origin}/`);

  const range = request.headers.get("Range");
  if (range) headers.set("Range", range);

  let upstream;
  try {
    upstream = await fetch(target, {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return textResponse("upstream fetch failed", 502, origin);
  }

  const responseHeaders = corsHeaders(origin);
  for (const name of [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "cache-control",
    "etag",
    "last-modified",
  ]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  if (!responseHeaders.has("content-type")) {
    responseHeaders.set("content-type", "application/octet-stream");
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

async function handleResolve(url, origin, env) {
  const start = url.searchParams.get("url");
  if (!start || !isHttp(start)) return textResponse("bad url", 400, origin);

  const cached = resolveCache.get(start);
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      return jsonResponse(cached.data, 200, origin);
    }
    resolveCache.delete(start);
  }

  let current = start;
  let file = null;

  for (let hop = 0; hop < 5 && !file; hop += 1) {
    let response;
    try {
      response = await fetch(current, {
        headers: {
          "User-Agent": USER_AGENT,
          Referer: start,
        },
        redirect: "follow",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      return textResponse("resolve failed", 502, origin);
    }

    current = response.url || current;
    if (!response.ok) {
      return textResponse(`resolve hop failed: ${response.status}`, 502, origin);
    }

    const contentType = response.headers.get("content-type") || "";
    if (!/html/i.test(contentType) && response.headers.get("content-length") !== "0") {
      file = current;
      break;
    }

    const found = extractDirect(await response.text());
    if (found.file) {
      if (!upstreamAllowed(found.file, env)) return textResponse("Forbidden", 403, origin);
      file = found.file;
    } else if (found.next) {
      const next = new URL(found.next, current).href;
      if (!upstreamAllowed(next, env)) return textResponse("Forbidden", 403, origin);
      current = next;
    } else {
      break;
    }
  }

  if (!file) {
    return jsonResponse({ error: "no direct file found" }, 422, origin);
  }

  // Playback-ready signed /proxy URL — the client never mints proxy URLs.
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const sig = await signParams("/proxy", file, start, exp, env);
  const playback = `${url.origin}/proxy?url=${encodeURIComponent(file)}&referer=${encodeURIComponent(start)}&exp=${exp}&sig=${sig}`;
  const data = { url: playback, referer: start, directUrl: file };
  resolveCacheSet(start, { data, expiresAt: Date.now() + CACHE_TTL_MS });
  return jsonResponse(data, 200, origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return jsonResponse({ ok: true }, 200, null);
    const origin = authorize(request, env);
    if (!origin) return textResponse("Forbidden", 403, null);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (request.method !== "GET") {
      return textResponse("Method Not Allowed", 405, origin);
    }

    if (url.pathname === "/proxy" || url.pathname === "/resolve") {
      const target = url.searchParams.get("url") || "";
      if (target.length > 2048) return textResponse("url too long", 400, origin);
      // Dual-accept during rollout: legacy ?key= OR new sig. Remove key branch after Next ships.
      const legacyKey = env.PROXY_KEY && url.searchParams.get("key") === env.PROXY_KEY;
      if (!legacyKey && !(await verifySig(url, env))) return textResponse("Forbidden", 403, origin);
      if (!upstreamAllowed(target, env)) {
        console.log("blocked host:", target.slice(0, 120));
        return textResponse("Forbidden", 403, origin);
      }
    }

    if (url.pathname === "/proxy") return handleProxy(request, url, origin);
    if (url.pathname === "/resolve") return handleResolve(url, origin, env);
    return textResponse("Not Found", 404, origin);
  },
};
