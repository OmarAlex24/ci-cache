// Session acquisition and small HTTP helpers shared by the actions and the sandbox CLI.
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

function readSandboxEnv(env = process.env) {
  const file = env.CI_CACHE_ENV_FILE ?? path.join(env.HOME ?? os.homedir(), ".ci-cache.env");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return {};
  }
  const out = {};
  for (const line of text.split("\n")) {
    const match = /^export\s+(CI_CACHE_URL|CI_CACHE_TOKEN)=(.*)$/u.exec(line.trim());
    if (match) out[match[1]] = stripQuotes(match[2]);
  }
  return out;
}

export function maskValue(value) {
  if (value && process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${value}`);
}

function decodeSessionToken(token) {
  try {
    const [payload] = token.split(".");
    const base64 = payload.replaceAll("-", "+").replaceAll("_", "/");
    return JSON.parse(Buffer.from(base64, "base64").toString("utf8"));
  } catch {
    return {};
  }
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
export async function getSession({ url = "", audience = "ci-cache", env = process.env } = {}) {
  const sandboxEnv = readSandboxEnv(env);
  const cachedUrl = (env.CI_CACHE_URL || sandboxEnv.CI_CACHE_URL || "").replace(/\/$/u, "");
  const cachedToken = env.CI_CACHE_TOKEN || sandboxEnv.CI_CACHE_TOKEN || "";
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
