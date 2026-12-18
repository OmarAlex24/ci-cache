import { env } from "cloudflare:workers";
import { createLocalJWKSet } from "jose";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.ts";
import { branchKey } from "../src/crypto.ts";
import { parseDavPath } from "../src/dav/routes.ts";
import type { SessionClaims } from "../src/session/token.ts";
import { TEST_REPO_ID, TEST_SANDBOX_KEY } from "./bindings.ts";
import { sessionToken } from "./helpers.ts";

const app = createApp({ jwks: createLocalJWKSet({ keys: [] }) });

type Who = Partial<SessionClaims>;
const sandbox = (branch: string): Who => ({ tier: "rama", branch, kind: "sandbox" });
const pr = (branch: string): Who => ({ tier: "rama", branch, kind: "ci" });
const main: Who = { tier: "main", branch: "main", kind: "ci" };
const mainRo: Who = { tier: "main-ro", branch: "main", kind: "ci" };

let counter = 0;
const freshPath = () => `a/b/c/${Date.now().toString(16)}${(++counter).toString(16).padStart(6, "0")}`;

async function dav(who: Who | string, method: string, path: string, init: RequestInit = {}) {
  const token = typeof who === "string" ? who : await sessionToken(who);
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return app.request(path, { ...init, method, headers }, env);
}

const put = (who: Who, path: string, body: string) =>
  dav(who, "PUT", `/dav/${path}`, { body, headers: { "content-length": String(new TextEncoder().encode(body).length) } });

describe("WebDAV for sccache", () => {
  it("requires a session token", async () => {
    expect((await app.request("/dav/.sccache_check", {}, env)).status).toBe(401);
    expect((await dav(TEST_SANDBOX_KEY, "GET", "/dav/.sccache_check")).status).toBe(401);
    expect((await dav("x.y", "PROPFIND", "/dav/", { headers: { depth: "0" } })).status).toBe(401);
  });

  it("sandbox writes to its branch; the branch's PR reads it; main does not", async () => {
    const path = freshPath();
    expect((await put(sandbox("feature/s"), path, "object")).status).toBe(201);
    const stored = await env.CACHE.head(`ramas/${TEST_REPO_ID}/${await branchKey("feature/s")}/sccache/${path}`);
    expect(stored?.customMetadata).toEqual({ "writer-kind": "sandbox" });

    const hit = await dav(pr("feature/s"), "GET", `/dav/${path}`);
    expect(hit.status).toBe(200);
    expect(await hit.text()).toBe("object");
    expect((await dav(main, "GET", `/dav/${path}`)).status).toBe(404);
    expect((await dav(mainRo, "GET", `/dav/${path}`)).status).toBe(404);
    expect((await dav(pr("feature/other"), "GET", `/dav/${path}`)).status).toBe(404);
  });

  it("main writes to main/ and branches fall back to main/", async () => {
    const path = freshPath();
    expect((await put(main, path, "from-main")).status).toBe(201);
    expect(await env.CACHE.head(`main/${TEST_REPO_ID}/sccache/${path}`)).not.toBeNull();
    expect(await (await dav(pr("new-branch"), "GET", `/dav/${path}`)).text()).toBe("from-main");
    expect((await dav(mainRo, "GET", `/dav/${path}`)).status).toBe(200);
  });

  it("main-ro does not write (sccache stays read-only)", async () => {
    expect((await put(mainRo, ".sccache_check", "Hello, World!")).status).toBe(403);
  });

  it("turbo and sccache prefixes don't mix", async () => {
    const hash = `${Date.now().toString(16)}ab`;
    await put(main, hash, "dav");
    const turbo = await app.request(`/v8/artifacts/${hash}`, { headers: { authorization: `Bearer ${await sessionToken(main)}` } }, env);
    expect(turbo.status).toBe(404);
  });

  it("tolerates the double slash sccache sends if the endpoint ends in /", async () => {
    await put(sandbox("feature/dbl"), ".sccache_check", "Hello, World!");
    expect((await dav(pr("feature/dbl"), "GET", "/dav//.sccache_check")).status).toBe(200);
  });

  it("PROPFIND Depth 0 on a directory answers 207 with a collection and getlastmodified", async () => {
    for (const path of ["/dav/", "/dav//", "/dav/8/e/f/"]) {
      const res = await dav(mainRo, "PROPFIND", path, { headers: { depth: "0" } });
      expect(res.status, path).toBe(207);
      expect(res.headers.get("content-type")).toContain("application/xml");
      const xml = await res.text();
      expect(xml).toContain("<D:collection/>");
      expect(xml).toContain("<D:getlastmodified>Thu, 01 Jan 1970 00:00:00 GMT</D:getlastmodified>");
      expect(xml).toContain(`<D:href>${path}</D:href>`);
    }
  });

  it("PROPFIND without Depth 0 (listings) → 403; on a file → 404", async () => {
    expect((await dav(main, "PROPFIND", "/dav/", { headers: { depth: "1" } })).status).toBe(403);
    expect((await dav(main, "PROPFIND", "/dav/", { headers: { depth: "infinity" } })).status).toBe(403);
    expect((await dav(main, "PROPFIND", "/dav/")).status).toBe(403);
    expect((await dav(main, "PROPFIND", "/dav/a/b", { headers: { depth: "0" } })).status).toBe(404);
  });

  it("verbs sccache doesn't use → 405", async () => {
    for (const method of ["MKCOL", "DELETE", "MOVE", "COPY", "PROPPATCH", "POST"]) {
      expect((await dav(main, method, "/dav/x")).status, method).toBe(405);
    }
  });

  it("PUT without content-length → 411; on a directory → 400", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });
    expect((await dav(main, "PUT", "/dav/x", { body: stream })).status).toBe(411);
    expect((await dav(main, "PUT", "/dav/x/", { body: "a", headers: { "content-length": "1" } })).status).toBe(400);
  });

  it("validates the path", async () => {
    for (const path of ["/dav/a%20b", "/dav/a/%00", `/dav/${"a".repeat(129)}`, `/dav/${"ab/".repeat(200)}x`]) {
      expect((await dav(main, "GET", path)).status, path).toBe(400);
    }
    expect(() => parseDavPath("/dav/a/../b")).toThrow();
    expect(() => parseDavPath("/dav/./b")).toThrow();
    expect(() => parseDavPath("/davx")).toThrow();
    expect(parseDavPath("/dav//8/e/f/abc")).toEqual({ path: "8/e/f/abc", isDir: false });
    expect(parseDavPath("/dav")).toEqual({ path: "", isDir: true });
  });

  it("Server-Timing separates session, each R2 read and the total", async () => {
    const path = freshPath();
    await put(sandbox("feature/st"), path, "x");
    const timings = (res: Response) =>
      (res.headers.get("server-timing") ?? "").split(",").map((entry) => entry.split(";")[0]);

    const own = await dav(pr("feature/st"), "GET", `/dav/${path}`);
    expect(own.status).toBe(200);
    // A branch reads its prefix and main/ concurrently: both reads show up in the header.
    expect(timings(own)).toEqual(expect.arrayContaining(["session", "r2-own", "r2-main", "total"]));

    // Miss on the branch and on main/.
    const miss = await dav(pr("feature/st-other"), "GET", `/dav/${path}`);
    expect(miss.status).toBe(404);
    expect(timings(miss)).toEqual(expect.arrayContaining(["session", "r2-own", "r2-main", "total"]));
    expect(own.headers.get("server-timing")).toMatch(/r2-own;dur=[0-9.]+/u);
  });

  it("stacked PR reads [own, main, base] and shared pool lets main/ win over shared", async () => {
    const parent = "feature/dav-parent";
    const child = "feature/dav-child";
    const baseOnly = freshPath();
    const shadowed = freshPath();
    await put(sandbox(parent), baseOnly, "from-base");
    await put(sandbox(parent), shadowed, "from-base");
    await put(main, shadowed, "from-main");

    const stacked: Who = { tier: "rama", branch: child, baseBranch: parent, kind: "ci" };
    expect(await (await dav(stacked, "GET", `/dav/${baseOnly}`)).text()).toBe("from-base");
    expect(await (await dav(stacked, "GET", `/dav/${shadowed}`)).text()).toBe("from-main");

    const sharedPath = freshPath();
    const sharedWriter: Who = { tier: "rama", branch: "feat/a", kind: "sandbox", pool: "shared" };
    const sharedReader: Who = { tier: "rama", branch: "feat/b", kind: "ci", pool: "shared" };
    expect((await put(sharedWriter, sharedPath, "from-shared")).status).toBe(201);
    expect(await (await dav(sharedReader, "GET", `/dav/${sharedPath}`)).text()).toBe("from-shared");
    expect((await dav(main, "GET", `/dav/${sharedPath}`)).status).toBe(404);
    await put(main, sharedPath, "from-main");
    expect(await (await dav(sharedReader, "GET", `/dav/${sharedPath}`)).text()).toBe("from-main");
  });
});
