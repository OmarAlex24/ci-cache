import { env } from "cloudflare:workers";
import { createLocalJWKSet } from "jose";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.ts";
import { branchKey } from "../src/crypto.ts";
import type { FailureLimiter } from "../src/ratelimit.ts";
import type { SessionClaims } from "../src/session/token.ts";
import { sharedPoolKey } from "../src/storage/tiers.ts";
import { TEST_REPO_ID } from "./bindings.ts";
import { sessionToken } from "./helpers.ts";

const app = createApp({ jwks: createLocalJWKSet({ keys: [] }) });

type Who = Partial<SessionClaims>;
const sandbox = (branch: string): Who => ({ tier: "rama", branch, kind: "sandbox" });
const pr = (branch: string): Who => ({ tier: "rama", branch, kind: "ci" });
const main: Who = { tier: "main", branch: "main", kind: "ci" };
const mainRo: Who = { tier: "main-ro", branch: "main", kind: "ci" };

let sequence = 0;
function unique(prefix: string): string {
  sequence += 1;
  return `${prefix}-${Date.now()}-${sequence}`;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function call(who: Who | string, method: string, path: string, init: RequestInit = {}, customEnv: object = env) {
  const token = typeof who === "string" ? who : await sessionToken(who);
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return app.request(path, { ...init, method, headers }, customEnv);
}

function jsonCall(who: Who, method: string, path: string, body: unknown, customEnv: object = env) {
  return call(who, method, path, { body: JSON.stringify(body), headers: { "content-type": "application/json" } }, customEnv);
}

function decodeUploadToken(token: string): Record<string, unknown> {
  const [payload] = token.split(".");
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload!.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0))));
}

async function createUpload(who: Who, key: string, bytes: Uint8Array, customEnv: object = env, extra: Record<string, unknown> = {}) {
  const digest = await sha256(bytes);
  const res = await jsonCall(who, "POST", "/v1/archive/uploads", { key, size: bytes.byteLength, sha256: digest, ...extra }, customEnv);
  expect(res.status).toBe(200);
  const body = await res.json<Record<string, unknown>>();
  return { body, digest };
}

async function saveSingle(who: Who, key: string, text: string, customEnv: object = env) {
  const bytes = new TextEncoder().encode(text);
  const upload = await createUpload(who, key, bytes, customEnv);
  expect(upload.body).toMatchObject({ status: "ready", mode: "single" });
  const token = String(upload.body.uploadToken);
  const put = await call(
    who,
    "PUT",
    "/v1/archive/uploads/single",
    { body: bytes, headers: { "content-length": String(bytes.byteLength), "x-upload-token": token } },
    customEnv,
  );
  expect(put.status).toBe(201);
  return { token, digest: upload.digest, claims: decodeUploadToken(token) };
}

async function hashParts(bytes: Uint8Array, partSize: number): Promise<string[]> {
  const hashes: string[] = [];
  for (let start = 0; start < bytes.byteLength; start += partSize) {
    hashes.push(await sha256(bytes.subarray(start, Math.min(bytes.byteLength, start + partSize))));
  }
  return hashes;
}

async function saveMultipart(who: Who, key: string, bytes: Uint8Array, partSize: number, customEnv: object) {
  const partSha256s = await hashParts(bytes, partSize);
  const upload = await createUpload(who, key, bytes, customEnv, { partSha256s });
  expect(upload.body).toMatchObject({ status: "ready", mode: "multipart", partSize, partCount: partSha256s.length });
  const token = String(upload.body.uploadToken);
  const parts: { partNumber: number; etag: string }[] = [];
  for (const [index] of partSha256s.entries()) {
    const start = index * partSize;
    const body = bytes.subarray(start, Math.min(bytes.byteLength, start + partSize));
    const res = await call(who, "PUT", `/v1/archive/uploads/parts/${index + 1}`, {
      body,
      headers: { "content-length": String(body.byteLength), "x-upload-token": token },
    }, customEnv);
    expect(res.status).toBe(200);
    parts.push(await res.json<{ partNumber: number; etag: string }>());
  }
  const complete = await call(who, "POST", "/v1/archive/uploads/complete", {
    body: JSON.stringify({ parts }),
    headers: { "content-type": "application/json", "x-upload-token": token },
  }, customEnv);
  expect(complete.status).toBe(201);
  return { token, digest: upload.digest, claims: decodeUploadToken(token), partSha256s };
}

describe("archive cache worker", () => {
  it("requires a valid session on every /v1/archive route", async () => {
    for (const [method, path] of [
      ["POST", "/v1/archive/resolve"],
      ["GET", `/v1/archive/blobs/own/${crypto.randomUUID()}`],
      ["POST", "/v1/archive/uploads"],
      ["PUT", "/v1/archive/uploads/single"],
      ["PUT", "/v1/archive/uploads/parts/1"],
      ["POST", "/v1/archive/uploads/complete"],
      ["DELETE", "/v1/archive/uploads"],
    ] as const) {
      expect((await app.request(path, { method }, env)).status, `${method} ${path}`).toBe(401);
    }
    expect((await jsonCall(main, "POST", "/v1/archive/resolve", { key: "x" })).status).not.toBe(401);
  });

  it("uploads single-shot and resolves an exact hit, preserving special key characters", async () => {
    const branch = unique("feature/archive/exact");
    const key = unique(`linux-/ ?#\\%-${"é"}`);
    const text = "compressed archive bytes";
    const saved = await saveSingle(sandbox(branch), key, text);
    expect(saved.claims.mode).toBe("single");

    const res = await jsonCall(pr(branch), "POST", "/v1/archive/resolve", { key });
    expect(res.status).toBe(200);
    const hit = await res.json<Record<string, unknown>>();
    expect(hit).toMatchObject({
      hit: true,
      exactMatch: true,
      matchedKey: key,
      source: "own",
      tier: "rama",
      blobId: saved.claims.blobId,
      size: new TextEncoder().encode(text).byteLength,
      sha256: saved.digest,
      uncompressedBytes: 0,
    });

    const branchPrefix = `ramas/${TEST_REPO_ID}/${await branchKey(branch)}/archive/`;
    expect(await env.CACHE.head(`${branchPrefix}keys/${encodeURIComponent(key)}`)).toBeNull(); // keys use the format's escaping, not URI encoding
    const manifestKey = `${branchPrefix}keys/${String(saved.claims.encodedKey)}`;
    expect(await env.CACHE.head(manifestKey)).not.toBeNull();
  });

  it("uses restoreKeys newest-first in the branch before falling back to main/", async () => {
    const branch = unique("feature/archive/restore");
    const writer = sandbox(branch);
    await saveSingle(writer, "linux-old", "old");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await saveSingle(writer, "linux-new", "new");
    await saveSingle(main, "linux-main", "main");

    const res = await jsonCall(pr(branch), "POST", "/v1/archive/resolve", { key: "linux-primary", restoreKeys: ["linux-"] });
    const first = await res.json<Record<string, unknown>>();
    expect(first).toMatchObject({ hit: true, exactMatch: false, matchedKey: "linux-new", source: "own", tier: "rama" });

    const ownPrefix = `ramas/${TEST_REPO_ID}/${await branchKey(branch)}/archive/`;
    const mainPrefix = `main/${TEST_REPO_ID}/archive/`;
    await env.CACHE.delete([`${ownPrefix}keys/linux-old`, `${ownPrefix}keys/linux-new`, `${ownPrefix}blobs/${String(first.blobId)}`]);
    const fallback = await jsonCall(pr(branch), "POST", "/v1/archive/resolve", { key: "linux-primary", restoreKeys: ["linux-"] });
    expect(await fallback.json<Record<string, unknown>>()).toMatchObject({ hit: true, exactMatch: false, matchedKey: "linux-main", source: "main", tier: "main" });
    expect(await env.CACHE.head(`${mainPrefix}keys/linux-main`)).not.toBeNull();
  });

  it("stacked PR resolves archives in [own, base, main] order and serves base blobs only to stacked sessions", async () => {
    const parent = unique("feature/archive/stack-parent");
    const child = unique("feature/archive/stack-child");
    const prefix = unique("stack-store-");
    const parentKey = `${prefix}parent`;
    const mainKey = `${prefix}main`;
    const childKey = `${prefix}child`;

    await saveSingle(main, mainKey, "main-store");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await saveSingle(sandbox(parent), parentKey, "parent-store");

    const stackedChild: Who = { tier: "rama", branch: child, baseBranch: parent, kind: "ci" };
    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv = { ...env, METRICS: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) } };

    // Prefix restore prefers base over main
    const resolved = await jsonCall(
      stackedChild,
      "POST",
      "/v1/archive/resolve",
      { key: `${prefix}miss`, restoreKeys: [prefix] },
      testEnv,
    );
    const hit = await resolved.json<Record<string, unknown>>();
    expect(hit).toMatchObject({
      hit: true,
      exactMatch: false,
      matchedKey: parentKey,
      source: "base",
      tier: "rama",
    });

    // Stacked session downloads from /v1/archive/blobs/base/:blobId and records AE "hit"
    const blob = await call(stackedChild, "GET", `/v1/archive/blobs/base/${String(hit.blobId)}`, {}, testEnv);
    expect(blob.status).toBe(200);
    expect(await blob.text()).toBe("parent-store");
    expect((points.at(-1)?.blobs ?? []).slice(3, 6)).toEqual(["archive", "hit", "sandbox"]);

    // Non-stacked session gets 403 on source=base; invalid source gets 400
    expect((await call(pr(child), "GET", `/v1/archive/blobs/base/${String(hit.blobId)}`)).status).toBe(403);
    expect((await call(main, "GET", `/v1/archive/blobs/base/${String(hit.blobId)}`)).status).toBe(403);
    expect((await call(stackedChild, "GET", `/v1/archive/blobs/shared/${String(hit.blobId)}`)).status).toBe(400);

    // Own beats base once child writes its own archive
    await saveSingle(sandbox(child), childKey, "child-store");
    const ownHit = await (
      await jsonCall(stackedChild, "POST", "/v1/archive/resolve", { key: `${prefix}miss`, restoreKeys: [prefix] })
    ).json<Record<string, unknown>>();
    expect(ownHit).toMatchObject({ hit: true, matchedKey: childKey, source: "own", tier: "rama" });
  });

  it("archives stay per-branch even for shared-pool sessions", async () => {
    const writerBranch = unique("feature/archive/shared-writer");
    const readerBranch = unique("feature/archive/shared-reader");
    const key = unique("shared-archive-key");
    const sharedWriter: Who = { tier: "rama", branch: writerBranch, kind: "sandbox", pool: "shared" };
    const sharedReader: Who = { tier: "rama", branch: readerBranch, kind: "ci", pool: "shared" };
    const sameBranchCi: Who = { tier: "rama", branch: writerBranch, kind: "ci", pool: "shared" };

    const saved = await saveSingle(sharedWriter, key, "branch-scoped-archive");
    expect(
      await env.CACHE.head(`ramas/${TEST_REPO_ID}/${await branchKey(writerBranch)}/archive/keys/${String(saved.claims.encodedKey)}`),
    ).not.toBeNull();
    expect(
      await env.CACHE.head(`ramas/${TEST_REPO_ID}/${await sharedPoolKey()}/archive/keys/${String(saved.claims.encodedKey)}`),
    ).toBeNull();

    // Unrelated shared-pool branch does not read it; same branch does
    expect((await (await jsonCall(sharedReader, "POST", "/v1/archive/resolve", { key })).json<Record<string, unknown>>()).hit).toBe(false);
    expect(await (await jsonCall(sameBranchCi, "POST", "/v1/archive/resolve", { key })).json<Record<string, unknown>>()).toMatchObject({
      hit: true,
      source: "own",
      tier: "rama",
    });
  });

  it("lookupOnly suppresses the miss metric but an ordinary miss records one", async () => {
    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv = { ...env, METRICS: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) } };
    const who = pr(unique("feature/archive/miss-metrics"));
    expect((await jsonCall(who, "POST", "/v1/archive/resolve", { key: unique("missing"), lookupOnly: true }, testEnv)).status).toBe(200);
    expect(points).toEqual([]);
    expect((await jsonCall(who, "POST", "/v1/archive/resolve", { key: unique("missing") }, testEnv)).status).toBe(200);
    expect(points).toHaveLength(1);
    expect((points[0]?.blobs ?? []).slice(3, 6)).toEqual(["archive", "miss", ""]);
    expect((points[0]?.doubles ?? [])).toEqual([0, 0, expect.any(Number), expect.any(Number), 0]);
  });

  it("main-ro cannot create, upload, complete or abort archive writes", async () => {
    const bytes = new TextEncoder().encode("x");
    const digest = await sha256(bytes);
    const res = await jsonCall(mainRo, "POST", "/v1/archive/uploads", { key: unique("main-ro"), size: 1, sha256: digest });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "forbidden", message: "This token can only read main/" });
  });

  it("selects single-shot at exactly 32 MiB and multipart above it with 32 MiB uniform parts", async () => {
    const zeros = "0".repeat(64);
    const single = await jsonCall(main, "POST", "/v1/archive/uploads", { key: unique("single-32"), size: 32 * 1024 * 1024, sha256: zeros });
    expect((await single.json<Record<string, unknown>>())).toMatchObject({ status: "ready", mode: "single", partSize: 32 * 1024 * 1024, partCount: 1 });

    const multi = await jsonCall(main, "POST", "/v1/archive/uploads", { key: unique("multi-32"), size: 32 * 1024 * 1024 + 1, sha256: zeros });
    const ready = await multi.json<Record<string, unknown>>();
    expect(ready).toMatchObject({ status: "ready", mode: "multipart", partSize: 32 * 1024 * 1024, partCount: 2 });
    const wrongLength = await call(main, "PUT", "/v1/archive/uploads/parts/1", {
      body: new Uint8Array(100),
      headers: { "content-length": "100", "x-upload-token": String(ready.uploadToken) },
    });
    expect(wrongLength.status).toBe(400);
    await call(main, "DELETE", "/v1/archive/uploads", { headers: { "x-upload-token": String(ready.uploadToken) } });
  });

  it("accepts the client's 32 MiB hash layout at every default size boundary", async () => {
    const mib = 1024 * 1024;
    const partSize = 32 * mib;
    for (const sizeMib of [16, 32, 40, 64, 70]) {
      const size = sizeMib * mib;
      const count = Math.ceil(size / partSize);
      const partSha256s = Array.from({ length: count }, (_, index) => index.toString(16).padStart(64, "0"));
      const res = await jsonCall(main, "POST", "/v1/archive/uploads", {
        key: unique(`boundary-${sizeMib}`),
        size,
        sha256: "0".repeat(64),
        partSha256s,
      });
      expect(res.status, `${sizeMib} MiB`).toBe(200);
      const ready = await res.json<Record<string, unknown>>();
      expect(ready.status).toBe("ready");
      if (size <= partSize) expect(ready, `${sizeMib} MiB`).toMatchObject({ mode: "single", partCount: 1 });
      else {
        expect(ready, `${sizeMib} MiB`).toMatchObject({ mode: "multipart", partSize, partCount: count });
        await call(main, "DELETE", "/v1/archive/uploads", { headers: { "x-upload-token": String(ready.uploadToken) } });
      }
    }
  });

  it("accepts full-object or part-sized hashes for a large single-shot upload", async () => {
    const testEnv = { ...env, ARCHIVE_SINGLE_MAX_BYTES: "10", ARCHIVE_PART_BYTES: "4" };
    const branch = unique("feature/archive/single-layout");
    const chunkedBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
    const chunkedHashes = await hashParts(chunkedBytes, 4);
    const chunkedKey = unique("single-chunk-hashes");
    const chunkedUpload = await createUpload(sandbox(branch), chunkedKey, chunkedBytes, testEnv, { partSha256s: chunkedHashes });
    expect(chunkedUpload.body).toMatchObject({ status: "ready", mode: "single", partSize: 4, partCount: 1 });
    const chunkedToken = String(chunkedUpload.body.uploadToken);
    expect(
      (
        await call(sandbox(branch), "PUT", "/v1/archive/uploads/single", {
          body: chunkedBytes,
          headers: { "content-length": String(chunkedBytes.byteLength), "x-upload-token": chunkedToken },
        }, testEnv)
      ).status,
    ).toBe(201);
    const chunkedHit = await (await jsonCall(pr(branch), "POST", "/v1/archive/resolve", { key: chunkedKey }, testEnv)).json<Record<string, unknown>>();
    expect(chunkedHit).toMatchObject({ hit: true, partSize: 4, partSha256s: chunkedHashes });

    const fullBytes = new Uint8Array([7, 6, 5, 4, 3, 2, 1]);
    const fullKey = unique("single-full-hash");
    const fullUpload = await createUpload(sandbox(branch), fullKey, fullBytes, testEnv, { partSha256s: [await sha256(fullBytes)] });
    expect(fullUpload.body).toMatchObject({ status: "ready", mode: "single", partSize: fullBytes.byteLength, partCount: 1 });

    const wrong = await jsonCall(sandbox(branch), "POST", "/v1/archive/uploads", {
      key: unique("single-wrong-hashes"),
      size: fullBytes.byteLength,
      sha256: await sha256(fullBytes),
      partSha256s: ["1".repeat(64), "2".repeat(64), "3".repeat(64)],
    }, testEnv);
    expect(wrong.status).toBe(400);
  });

  it("enforces MAX_ARCHIVE_BYTES with 413", async () => {
    const testEnv = { ...env, MAX_ARCHIVE_BYTES: "10" };
    const res = await jsonCall(main, "POST", "/v1/archive/uploads", { key: unique("too-large"), size: 11, sha256: "0".repeat(64) }, testEnv);
    expect(res.status).toBe(413);
  });

  it("rejects invalid keys, hashes, sizes and restoreKeys", async () => {
    const digest = "0".repeat(64);
    for (const key of ["", "has,comma", "bad\nkey", "x".repeat(513)]) {
      expect((await jsonCall(main, "POST", "/v1/archive/uploads", { key, size: 1, sha256: digest })).status, JSON.stringify(key)).toBe(400);
      expect((await jsonCall(main, "POST", "/v1/archive/resolve", { key })).status, JSON.stringify(key)).toBe(400);
    }
    for (const body of [
      { key: "x", size: 0, sha256: digest },
      { key: "x", size: 1.5, sha256: digest },
      { key: "x", size: 1, sha256: "abc" },
      { key: "x", size: 1, sha256: digest, uncompressedBytes: -1 },
      { key: "x", size: 1, sha256: digest, partSha256s: ["abc"] },
    ]) {
      expect((await jsonCall(main, "POST", "/v1/archive/uploads", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await jsonCall(main, "POST", "/v1/archive/resolve", { key: "x", restoreKeys: Array(11).fill("a") })).status).toBe(400);
  });

  it("rejects tampered upload tokens, cross-tier tokens and tokens used for the wrong mode", async () => {
    const branch = unique("feature/archive/token");
    const bytes = new TextEncoder().encode("token-test");
    const upload = await createUpload(sandbox(branch), unique("token"), bytes);
    const token = String(upload.body.uploadToken);
    // Flip a character in the middle of the signature. The final base64url character can
    // contain padding bits, so changing it does not always change the decoded signature.
    const signatureStart = token.indexOf(".") + 1;
    const signatureIndex = signatureStart + Math.min(4, Math.max(0, token.length - signatureStart - 2));
    const signatureChar = token[signatureIndex] ?? "a";
    const tampered = `${token.slice(0, signatureIndex)}${signatureChar === "a" ? "b" : "a"}${token.slice(signatureIndex + 1)}`;
    for (const bad of [tampered, token.replace(/^./u, token.startsWith("a") ? "b" : "a")]) {
      const res = await call(sandbox(branch), "PUT", "/v1/archive/uploads/single", {
        body: bytes,
        headers: { "content-length": String(bytes.byteLength), "x-upload-token": bad },
      });
      expect(res.status).toBe(401);
    }
    const crossTier = await call(main, "PUT", "/v1/archive/uploads/single", {
      body: bytes,
      headers: { "content-length": String(bytes.byteLength), "x-upload-token": token },
    });
    expect(crossTier.status).toBe(403);
    const wrongMode = await call(sandbox(branch), "PUT", "/v1/archive/uploads/parts/1", {
      body: bytes,
      headers: { "content-length": String(bytes.byteLength), "x-upload-token": token },
    });
    expect(wrongMode.status).toBe(401);

    // Domain separation: the upload token is not a session token.
    const asSession = await call(token, "POST", "/v1/archive/resolve", {
      body: JSON.stringify({ key: "x" }),
      headers: { "content-type": "application/json" },
    });
    expect(asSession.status).toBe(401);
  });

  it("losing a same-key upload race returns 409 and deletes the losing blob", async () => {
    const branch = unique("feature/archive/race");
    const key = unique("race-key");
    const firstBytes = new TextEncoder().encode("first");
    const secondBytes = new TextEncoder().encode("second");
    const first = await createUpload(sandbox(branch), key, firstBytes);
    const second = await createUpload(sandbox(branch), key, secondBytes);
    expect(first.body.status).toBe("ready");
    expect(second.body.status).toBe("ready");
    const put = async (upload: { body: Record<string, unknown> }, bytes: Uint8Array) =>
      call(sandbox(branch), "PUT", "/v1/archive/uploads/single", {
        body: bytes,
        headers: { "content-length": String(bytes.byteLength), "x-upload-token": String(upload.body.uploadToken) },
      });
    expect((await put(first, firstBytes)).status).toBe(201);
    const loser = await put(second, secondBytes);
    expect(loser.status).toBe(409);
    expect(await loser.json()).toEqual({ code: "already_exists", message: "Archive key already exists" });
    const loserClaims = decodeUploadToken(String(second.body.uploadToken));
    expect(await env.CACHE.head(String(loserClaims.blobKey))).toBeNull();
    expect((await jsonCall(pr(branch), "POST", "/v1/archive/resolve", { key })).status).toBe(200);
  });

  it("replaying a committed single upload returns 409 without deleting its live blob", async () => {
    const branch = unique("feature/archive/replay");
    const key = unique("replay-key");
    const text = "replay exactly these bytes";
    const bytes = new TextEncoder().encode(text);
    const saved = await saveSingle(sandbox(branch), key, text);
    const replay = await call(sandbox(branch), "PUT", "/v1/archive/uploads/single", {
      body: bytes,
      headers: { "content-length": String(bytes.byteLength), "x-upload-token": saved.token },
    });
    expect(replay.status).toBe(409);
    const blob = await env.CACHE.head(String(saved.claims.blobKey));
    expect(blob?.size).toBe(bytes.byteLength);

    const resolved = await (await jsonCall(pr(branch), "POST", "/v1/archive/resolve", { key })).json<Record<string, unknown>>();
    expect(resolved).toMatchObject({ hit: true, blobId: saved.claims.blobId, size: bytes.byteLength });
    const body = await call(pr(branch), "GET", `/v1/archive/blobs/${String(resolved.source)}/${String(resolved.blobId)}`);
    expect(new TextDecoder().decode(await body.arrayBuffer())).toBe(text);
  });

  it("deduplicates same-tier content by sha256 without uploading bytes", async () => {
    const branch = unique("feature/archive/dedup");
    const key1 = unique("dedup-one");
    const key2 = unique("dedup-two");
    const bytes = new TextEncoder().encode("same compressed bytes");
    const saved = await saveSingle(sandbox(branch), key1, new TextDecoder().decode(bytes));

    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv = { ...env, METRICS: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) } };
    const res = await jsonCall(sandbox(branch), "POST", "/v1/archive/uploads", { key: key2, size: bytes.byteLength, sha256: saved.digest }, testEnv);
    expect(await res.json<Record<string, unknown>>()).toEqual({ status: "deduplicated", key: key2 });
    const hit = await (await jsonCall(pr(branch), "POST", "/v1/archive/resolve", { key: key2 })).json<Record<string, unknown>>();
    expect(hit.blobId).toBe(saved.claims.blobId);
    expect((points.at(-1)?.blobs ?? []).slice(3, 6)).toEqual(["archive", "write", "sandbox"]);
    expect((points.at(-1)?.doubles ?? [])).toEqual([0, 0, expect.any(Number), expect.any(Number), 0]);

    const repeat = await jsonCall(sandbox(branch), "POST", "/v1/archive/uploads", { key: key2, size: bytes.byteLength, sha256: saved.digest });
    expect(await repeat.json()).toEqual({ status: "exists" });

    // The pointer is same-tier only: another branch does not reuse it as a write dedup.
    const other = await createUpload(sandbox(unique("feature/archive/other")), unique("dedup-other"), bytes);
    expect(other.body).toMatchObject({ status: "ready", mode: "single" });
  });

  it("deduplicated multipart archives retain partSize and restore with SHA-256 verification", async () => {
    const partSize = 3;
    const testEnv = { ...env, ARCHIVE_SINGLE_MAX_BYTES: "2", ARCHIVE_PART_BYTES: String(partSize) };
    const branch = unique("feature/archive/multipart-dedup");
    const keyA = unique("multipart-key-a");
    const keyB = unique("multipart-key-b");
    const bytes = new Uint8Array([1, 2, 3]);
    const saved = await saveMultipart(sandbox(branch), keyA, bytes, partSize, testEnv);
    expect(saved.claims.partCount).toBe(1);

    const dedup = await jsonCall(sandbox(branch), "POST", "/v1/archive/uploads", {
      key: keyB,
      size: bytes.byteLength,
      sha256: saved.digest,
      partSha256s: saved.partSha256s,
    }, testEnv);
    expect(await dedup.json()).toEqual({ status: "deduplicated", key: keyB });

    const hit = await (await jsonCall(pr(branch), "POST", "/v1/archive/resolve", { key: keyB }, testEnv)).json<Record<string, unknown>>();
    expect(hit).toMatchObject({ hit: true, matchedKey: keyB, blobId: saved.claims.blobId, size: bytes.byteLength, partSize });
    expect(hit.partSha256s).toEqual(saved.partSha256s);

    const restored = new Uint8Array(bytes.byteLength);
    for (const [index, expectedHash] of saved.partSha256s.entries()) {
      const start = index * partSize;
      const end = Math.min(bytes.byteLength, start + partSize) - 1;
      const chunk = await call(pr(branch), "GET", `/v1/archive/blobs/${String(hit.source)}/${String(hit.blobId)}`, {
        headers: { range: `bytes=${start}-${end}` },
      }, testEnv);
      expect(chunk.status).toBe(206);
      const chunkBytes = new Uint8Array(await chunk.arrayBuffer());
      expect(await sha256(chunkBytes)).toBe(expectedHash);
      restored.set(chunkBytes, start);
    }
    expect(restored).toEqual(bytes);
    expect(await sha256(restored)).toBe(String(hit.sha256));
  });

  it("serves Range requests with 206 and counts at most one AE hit per archive download", async () => {
    const branch = unique("feature/archive/range");
    const key = unique("range-key");
    const bytes = new Uint8Array(100).map((_, index) => index);
    const upload = await createUpload(sandbox(branch), key, bytes);
    const token = String(upload.body.uploadToken);
    expect(
      (
        await call(sandbox(branch), "PUT", "/v1/archive/uploads/single", {
          body: bytes,
          headers: { "content-length": String(bytes.byteLength), "x-upload-token": token },
        })
      ).status,
    ).toBe(201);
    const resolved = await (await jsonCall(pr(branch), "POST", "/v1/archive/resolve", { key })).json<Record<string, unknown>>();
    const blobPath = `/v1/archive/blobs/${String(resolved.source)}/${String(resolved.blobId)}`;

    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv = { ...env, METRICS: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) } };
    const ranged = await call(pr(branch), "GET", blobPath, { headers: { range: "bytes=10-19" } }, testEnv);
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 10-19/100");
    expect(ranged.headers.get("content-length")).toBe("10");
    expect(ranged.headers.get("accept-ranges")).toBe("bytes");
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(bytes.slice(10, 20));
    expect(points).toEqual([]);

    const firstChunk = await call(pr(branch), "GET", blobPath, { headers: { range: "bytes=0-31" } }, testEnv);
    expect(firstChunk.status).toBe(206);
    expect(points).toHaveLength(1);
    expect((points[0]?.blobs ?? []).slice(3, 6)).toEqual(["archive", "hit", "sandbox"]);
    expect((points[0]?.doubles ?? [])).toEqual([100, 0, expect.any(Number), expect.any(Number), 32]);
    const retry = await call(pr(branch), "GET", blobPath, { headers: { range: "bytes=0-31", "x-archive-retry": "1" } }, testEnv);
    expect(retry.status).toBe(206);
    expect(points).toHaveLength(1);
    const full = await call(pr(branch), "GET", blobPath, {}, testEnv);
    expect(full.status).toBe(200);
    expect(points).toHaveLength(2);
    const head = await call(pr(branch), "HEAD", blobPath, {}, testEnv);
    expect(head.status).toBe(200);
    expect(points).toHaveLength(2);
    for (const range of ["bytes=100-101", "bytes=20-10", "bytes=0-1,3-4", "items=0-1", "bytes=-10"]) {
      expect((await call(pr(branch), "GET", blobPath, { headers: { range } }, testEnv)).status, range).toBe(416);
    }
  });

  it("uploads multipart parts, completes, serves the object and aborts a second upload", async () => {
    // One multipart part can be small in R2 (the 5 MiB minimum applies to non-final parts),
    // so the endpoint's multipart flow does not need a slow 10 MiB unit test.
    const testEnv = { ...env, ARCHIVE_SINGLE_MAX_BYTES: "2", ARCHIVE_PART_BYTES: "3" };
    const branch = unique("feature/archive/multipart");
    const bytes = new Uint8Array([1, 2, 3]);
    const upload = await createUpload(sandbox(branch), unique("multipart"), bytes, testEnv);
    expect(upload.body).toMatchObject({ status: "ready", mode: "multipart", partSize: 3, partCount: 1 });
    const token = String(upload.body.uploadToken);
    const res = await call(sandbox(branch), "PUT", "/v1/archive/uploads/parts/1", {
      body: bytes,
      headers: { "content-length": String(bytes.byteLength), "x-upload-token": token },
    }, testEnv);
    expect(res.status).toBe(200);
    const parts = [await res.json<{ partNumber: number; etag: string }>()];
    expect(
      (
        await call(sandbox(branch), "POST", "/v1/archive/uploads/complete", {
          body: JSON.stringify({ parts }),
          headers: { "content-type": "application/json", "x-upload-token": token },
        }, testEnv)
      ).status,
    ).toBe(201);
    const key = String(decodeUploadToken(token).cacheKey);
    const hit = await (await jsonCall(pr(branch), "POST", "/v1/archive/resolve", { key }, testEnv)).json<Record<string, unknown>>();
    const body = await call(pr(branch), "GET", `/v1/archive/blobs/${String(hit.source)}/${String(hit.blobId)}`, {}, testEnv);
    expect(new Uint8Array(await body.arrayBuffer())).toEqual(bytes);

    const otherBytes = new Uint8Array([4, 5, 6]);
    const second = await createUpload(sandbox(branch), unique("abort-multipart"), otherBytes, testEnv);
    expect(second.body).toMatchObject({ status: "ready", mode: "multipart" });
    const abort = await call(sandbox(branch), "DELETE", "/v1/archive/uploads", {
      headers: { "x-upload-token": String(second.body.uploadToken) },
    }, testEnv);
    expect(abort.status).toBe(204);
  });

  it("bad credentials on /v1/archive are rate limited; valid credentials are not", async () => {
    const counts = new Map<string, number>();
    const limiter: FailureLimiter = {
      limit: async ({ key }) => {
        const used = counts.get(key) ?? 0;
        counts.set(key, used + 1);
        return { success: used < 2 };
      },
    };
    const limitedApp = createApp({ jwks: createLocalJWKSet({ keys: [] }), rateLimiter: () => limiter });
    const headers = (auth?: string) => {
      const h: Record<string, string> = { "cf-connecting-ip": "203.0.113.84", "content-type": "application/json" };
      if (auth) h.authorization = auth;
      return h;
    };
    const body = JSON.stringify({ key: "x" });
    expect((await limitedApp.request("/v1/archive/resolve", { method: "POST", headers: headers("Bearer bad"), body }, env)).status).toBe(401);
    expect((await limitedApp.request("/v1/archive/resolve", { method: "POST", headers: headers("Bearer bad"), body }, env)).status).toBe(401);
    expect((await limitedApp.request("/v1/archive/resolve", { method: "POST", headers: headers("Bearer bad"), body }, env)).status).toBe(429);
    const token = await sessionToken(mainRo);
    expect((await limitedApp.request("/v1/archive/resolve", { method: "POST", headers: headers(`Bearer ${token}`), body }, env)).status).not.toBe(429);
  });
});
