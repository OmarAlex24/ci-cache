// Session acquisition and small HTTP helpers shared by the actions and the sandbox CLI.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class CacheClientError extends Error {}

function stripQuotes(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1).replaceAll("'\\''", "'");
  }
  return trimmed;
}

function decodeSessionToken(token) {
  try {
    const [payload] = token.split(".");
    if (!payload) return {};
    const base64 = payload.replaceAll("-", "+").replaceAll("_", "/");
    return JSON.parse(Buffer.from(base64, "base64").toString("utf8"));
  } catch {
    return {};
  }
}

function isTokenFresh(token, now = Math.floor(Date.now() / 1000)) {
  if (!token) return false;
  const claims = decodeSessionToken(token);
  return typeof claims.exp === "number" && Number.isFinite(claims.exp) && claims.exp > now;
}

function findGitTopLevel(startDir) {
  let current;
  try {
    current = fs.realpathSync(startDir);
  } catch {
    current = path.resolve(startDir);
  }
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) {
      try {
        return fs.realpathSync(current);
      } catch {
        return current;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function parseSandboxEnvFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const out = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const match = /^export\s+(CI_CACHE_URL|CI_CACHE_TOKEN)=(.*)$/u.exec(trimmed);
    if (match) out[match[1]] = stripQuotes(match[2]);
    const dirMatch = /^_cce_dir=(.*)$/u.exec(trimmed);
    if (dirMatch) out._cce_dir = stripQuotes(dirMatch[1]);
  }
  return out;
}

function readSandboxEnv(env = process.env, cwd = process.cwd(), now = Math.floor(Date.now() / 1000)) {
  const home = env.HOME ?? os.homedir();
  const sanitize = (parsed) => {
    if (!parsed) return {};
    if (isTokenFresh(parsed.CI_CACHE_TOKEN, now)) return parsed;
    return parsed.CI_CACHE_URL ? { CI_CACHE_URL: parsed.CI_CACHE_URL } : {};
  };
  if (env.CI_CACHE_ENV_FILE) {
    return sanitize(parseSandboxEnvFile(env.CI_CACHE_ENV_FILE));
  }

  const topLevel = findGitTopLevel(cwd);
  if (topLevel) {
    const hash = crypto.createHash("sha256").update(topLevel).digest("hex").slice(0, 16);
    const perCheckout = path.join(home, ".ci-cache", "envs", `${hash}.env`);
    const parsed = parseSandboxEnvFile(perCheckout);
    if (parsed) {
      if (isTokenFresh(parsed.CI_CACHE_TOKEN, now)) return parsed;
      const fallback = parseSandboxEnvFile(path.join(home, ".ci-cache.env"));
      if (fallback && isTokenFresh(fallback.CI_CACHE_TOKEN, now) && (!fallback._cce_dir || fallback._cce_dir === topLevel)) {
        return fallback;
      }
      return sanitize(parsed);
    }
  }

  return sanitize(parseSandboxEnvFile(path.join(home, ".ci-cache.env")));
}

export function maskValue(value) {
  if (value && process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${value}`);
}

async function responseError(response) {
  let detail = `status ${response.status}`;
  try {
    const body = await response.json();
    if (body && typeof body.message === "string") detail += `: ${body.message}`;
  } catch {
    // Generic status is enough; never echo request or credential material.
  }
  return new CacheClientError(`ci-cache request failed (${detail})`);
}

export async function apiFetch(session, pathName, options = {}) {
  const headers = new Headers(options.headers ?? {});
  headers.set("authorization", `Bearer ${session.token}`);
  const response = await fetch(`${session.url}${pathName}`, { ...options, headers });
  if (!response.ok) throw await responseError(response);
  return response;
}

export async function apiJson(session, pathName, body, options = {}) {
  const response = await apiFetch(session, pathName, {
    method: options.method ?? "POST",
    ...options,
    headers: { "content-type": "application/json", ...options.headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return text ? JSON.parse(text) : {};
}

/** Returns { url, token, tier, branch } without ever logging either sensitive value. */
export async function getSession({ url = "", audience = "ci-cache", env = process.env, cwd = process.cwd() } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const envToken = isTokenFresh(env.CI_CACHE_TOKEN, now) ? env.CI_CACHE_TOKEN : "";
  const sandboxEnv = envToken && env.CI_CACHE_URL ? {} : readSandboxEnv(env, cwd, now);
  const cachedUrl = (env.CI_CACHE_URL || sandboxEnv.CI_CACHE_URL || "").replace(/\/$/u, "");
  const cachedToken = envToken || sandboxEnv.CI_CACHE_TOKEN || "";
  if (cachedUrl && cachedToken) {
    maskValue(cachedUrl);
    try {
      maskValue(new URL(cachedUrl).host);
    } catch {}
    maskValue(cachedToken);
    const claims = decodeSessionToken(cachedToken);
    return { url: cachedUrl, token: cachedToken, tier: claims.tier ?? "", branch: claims.branch ?? "" };
  }

  const workerUrl = (url || cachedUrl).replace(/\/$/u, "");
  if (!workerUrl) throw new CacheClientError("ci-cache URL is not set");
  maskValue(workerUrl);
  try {
    maskValue(new URL(workerUrl).host);
  } catch {}
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    throw new CacheClientError("no CI_CACHE_TOKEN; run ci-cache/setup first or source ~/.ci-cache.env");
  }
  const oidcUrl = new URL(requestUrl);
  oidcUrl.searchParams.set("audience", audience);
  const oidcResponse = await fetch(oidcUrl, { headers: { authorization: `Bearer ${requestToken}` } });
  if (!oidcResponse.ok) throw new CacheClientError(`could not request the GitHub OIDC token (status ${oidcResponse.status})`);
  const oidc = (await oidcResponse.json()).value;
  if (!oidc) throw new CacheClientError("GitHub did not return an OIDC token");
  maskValue(oidc);
  const response = await fetch(`${workerUrl}/v1/session`, { method: "POST", headers: { authorization: `Bearer ${oidc}` } });
  if (!response.ok) throw await responseError(response);
  const session = await response.json();
  if (!session.token) throw new CacheClientError("session response did not include a token");
  maskValue(session.token);
  return { url: workerUrl, token: session.token, tier: session.tier ?? "", branch: session.branch ?? "" };
}

export function warn(message) {
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::warning title=ci-cache archive::${message}`);
  else console.error(`ci-cache archive: warning: ${message}`);
}
