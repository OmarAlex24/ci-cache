import { describe, expect, it } from "vitest";

import { branchKey } from "../src/crypto.ts";
import type { SessionClaims } from "../src/session/token.ts";
import {
  getWithFallback,
  headWithFallback,
  readResult,
  sharedPoolKey,
  tierLayout,
  type Protocol,
  type TierLayout,
} from "../src/storage/tiers.ts";
import { untimed } from "../src/timing.ts";

const layout: TierLayout = {
  write: "ramas/1/abc/sccache/",
  read: [
    { prefix: "ramas/1/abc/sccache/", source: "own" },
    { prefix: "main/1/sccache/", source: "main" },
  ],
};

function claims(overrides: Partial<SessionClaims> = {}): SessionClaims {
  return {
    v: 1,
    repoId: 42,
    repo: "acme/widgets",
    tier: "rama",
    branch: "feat/child",
    kind: "ci",
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  };
}

/** Fake bucket: each get stays pending until the test resolves it. */
function fakeBucket(objects: Record<string, string>) {
  const calls: { key: string; resolve: () => void }[] = [];
  const cancelled: string[] = [];
  const pendingRead = (key: string) =>
    new Promise((resolve) => {
      calls.push({ key, resolve: () => resolve(key in objects ? { key } : null) });
    });
  const bucket = {
    head: pendingRead,
    get(key: string) {
      return new Promise((resolve) => {
        calls.push({
          key,
          resolve: () => {
            if (!(key in objects)) return resolve(null);
            const body = new ReadableStream({ cancel: () => void cancelled.push(key) });
            resolve({ key, body, size: objects[key]!.length });
          },
        });
      });
    },
  } as unknown as R2Bucket;
  return { bucket, calls, cancelled };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("tierLayout and readResult", () => {
  it("sharedPoolKey is a 16-char lowercase hex hash that never collides with normal branch names", async () => {
    const key = await sharedPoolKey();
    expect(key).toMatch(/^[0-9a-f]{16}$/u);
    expect(key).not.toBe(await branchKey("shared"));
    expect(key).not.toBe(await branchKey("main"));
    expect(key).toBe(await branchKey("\0shared"));
  });

  it("main and main-ro only read main/, even if pool or baseBranch fields were set", async () => {
    for (const protocol of ["turbo", "sccache", "go", "archive"] as Protocol[]) {
      const mainLayout = await tierLayout(
        claims({ tier: "main", branch: "main", pool: "shared", baseBranch: "feat/x" }),
        protocol,
      );
      expect(mainLayout).toEqual({
        write: `main/42/${protocol}/`,
        read: [{ prefix: `main/42/${protocol}/`, source: "main" }],
      });

      const roLayout = await tierLayout(
        claims({ tier: "main-ro", branch: "main", kind: "sandbox", pool: "shared", baseBranch: "feat/x" }),
        protocol,
      );
      expect(roLayout).toEqual({
        write: null,
        read: [{ prefix: `main/42/${protocol}/`, source: "main" }],
      });
    }
  });

  it("stacked PR uses [own, main, base] for exact protocols and [own, base, main] for archive", async () => {
    const ownKey = await branchKey("feat/child");
    const baseKey = await branchKey("feat/parent");
    const stacked = claims({ baseBranch: "feat/parent" });

    for (const protocol of ["turbo", "sccache", "go"] as Protocol[]) {
      expect(await tierLayout(stacked, protocol)).toEqual({
        write: `ramas/42/${ownKey}/${protocol}/`,
        read: [
          { prefix: `ramas/42/${ownKey}/${protocol}/`, source: "own" },
          { prefix: `main/42/${protocol}/`, source: "main" },
          { prefix: `ramas/42/${baseKey}/${protocol}/`, source: "base" },
        ],
      });
    }

    expect(await tierLayout(stacked, "archive")).toEqual({
      write: `ramas/42/${ownKey}/archive/`,
      read: [
        { prefix: `ramas/42/${ownKey}/archive/`, source: "own" },
        { prefix: `ramas/42/${baseKey}/archive/`, source: "base" },
        { prefix: "main/42/archive/", source: "main" },
      ],
    });
  });

  it("shared pool uses [main, shared] by default, [main, own, shared] for CI with hasBoundKeys, and keeps archives per-branch", async () => {
    const ownKey = await branchKey("feat/child");
    const baseKey = await branchKey("feat/parent");
    const poolKey = await sharedPoolKey();

    for (const protocol of ["turbo", "sccache", "go"] as Protocol[]) {
      // Sandbox in shared pool (even if hasBoundKeys were set) → [main, shared]
      expect(await tierLayout(claims({ kind: "sandbox", pool: "shared", hasBoundKeys: true }), protocol)).toEqual({
        write: `ramas/42/${poolKey}/${protocol}/`,
        read: [
          { prefix: `main/42/${protocol}/`, source: "main" },
          { prefix: `ramas/42/${poolKey}/${protocol}/`, source: "shared" },
        ],
      });

      // CI in shared pool without bound keys → [main, shared]
      expect(await tierLayout(claims({ kind: "ci", pool: "shared" }), protocol)).toEqual({
        write: `ramas/42/${poolKey}/${protocol}/`,
        read: [
          { prefix: `main/42/${protocol}/`, source: "main" },
          { prefix: `ramas/42/${poolKey}/${protocol}/`, source: "shared" },
        ],
      });

      // CI in shared pool with bound keys → [main, own, shared]
      expect(await tierLayout(claims({ kind: "ci", pool: "shared", hasBoundKeys: true }), protocol)).toEqual({
        write: `ramas/42/${poolKey}/${protocol}/`,
        read: [
          { prefix: `main/42/${protocol}/`, source: "main" },
          { prefix: `ramas/42/${ownKey}/${protocol}/`, source: "own" },
          { prefix: `ramas/42/${poolKey}/${protocol}/`, source: "shared" },
        ],
      });
    }

    // Archives stay per-branch even when pool === "shared"
    expect(await tierLayout(claims({ pool: "shared", baseBranch: "feat/parent" }), "archive")).toEqual({
      write: `ramas/42/${ownKey}/archive/`,
      read: [
        { prefix: `ramas/42/${ownKey}/archive/`, source: "own" },
        { prefix: `ramas/42/${baseKey}/archive/`, source: "base" },
        { prefix: "main/42/archive/", source: "main" },
      ],
    });
  });

  it("readResult preserves hit-main for main on rama and hit for own/base/shared", () => {
    const rama = claims({ tier: "rama", pool: "shared" });
    expect(readResult(rama, "main")).toBe("hit-main");
    expect(readResult(rama, "own")).toBe("hit");
    expect(readResult(rama, "base")).toBe("hit");
    expect(readResult(rama, "shared")).toBe("hit");
    expect(readResult(rama, null)).toBe("miss");
    expect(readResult(claims({ tier: "main" }), "main")).toBe("hit");
    expect(readResult(claims({ tier: "main-ro" }), "main")).toBe("hit");
  });
});

describe("getWithFallback", () => {
  it("reads the branch and main/ concurrently (one R2 round trip, not two)", async () => {
    const { bucket, calls } = fakeBucket({ "main/1/sccache/x": "m" });
    const result = getWithFallback(bucket, layout, "x");
    await tick();
    expect(calls.map((call) => call.key)).toEqual(["ramas/1/abc/sccache/x", "main/1/sccache/x"]);
    calls[1]!.resolve();
    calls[0]!.resolve();
    expect((await result)?.source).toBe("main");
  });

  it("prefers the branch even if main/ answers first, and releases main/'s body", async () => {
    const { bucket, calls, cancelled } = fakeBucket({ "ramas/1/abc/sccache/x": "r", "main/1/sccache/x": "m" });
    const result = getWithFallback(bucket, layout, "x");
    await tick();
    calls[1]!.resolve();
    await tick();
    calls[0]!.resolve();
    const hit = await result;
    expect(hit?.source).toBe("own");
    expect(hit?.object).toMatchObject({ key: "ramas/1/abc/sccache/x" });
    await tick();
    expect(cancelled).toEqual(["main/1/sccache/x"]);
  });

  it("prefers main/ over shared (and releases shared's body) on shared-pool layouts", async () => {
    const sharedLayout: TierLayout = {
      write: "ramas/1/pool/turbo/",
      read: [
        { prefix: "main/1/turbo/", source: "main" },
        { prefix: "ramas/1/own/turbo/", source: "own" },
        { prefix: "ramas/1/pool/turbo/", source: "shared" },
      ],
    };
    const { bucket, calls, cancelled } = fakeBucket({
      "main/1/turbo/x": "from-main",
      "ramas/1/own/turbo/x": "from-own",
      "ramas/1/pool/turbo/x": "from-shared",
    });
    const result = getWithFallback(bucket, sharedLayout, "x");
    await tick();
    calls[2]!.resolve();
    calls[1]!.resolve();
    await tick();
    calls[0]!.resolve();
    const hit = await result;
    expect(hit?.source).toBe("main");
    await tick();
    expect(cancelled).toEqual(["ramas/1/own/turbo/x", "ramas/1/pool/turbo/x"]);
  });

  it("null if neither the branch nor main/ has it", async () => {
    const { bucket, calls } = fakeBucket({});
    const result = getWithFallback(bucket, layout, "x");
    await tick();
    for (const call of calls) call.resolve();
    expect(await result).toBeNull();
  });

  it("registers losing fallback stream cleanup with waitUntil when provided", async () => {
    const { bucket, calls, cancelled } = fakeBucket({ "ramas/1/abc/sccache/x": "r", "main/1/sccache/x": "m" });
    const waited: Promise<unknown>[] = [];
    const result = getWithFallback(bucket, layout, "x", untimed, (p) => void waited.push(p));
    await tick();
    calls[0]!.resolve();
    const hit = await result;
    expect(hit?.source).toBe("own");
    expect(waited).toHaveLength(1);
    calls[1]!.resolve();
    await Promise.all(waited);
    expect(cancelled).toEqual(["main/1/sccache/x"]);
  });
});

describe("sequential headWithFallback (Turbo batch query)", () => {
  it("only asks main/ if the branch doesn't have it", async () => {
    const { bucket, calls } = fakeBucket({ "main/1/sccache/x": "m" });
    const result = headWithFallback(bucket, layout, "x", untimed, false);
    await tick();
    expect(calls.map((call) => call.key)).toEqual(["ramas/1/abc/sccache/x"]);
    calls[0]!.resolve();
    await tick();
    expect(calls.map((call) => call.key)).toEqual(["ramas/1/abc/sccache/x", "main/1/sccache/x"]);
    calls[1]!.resolve();
    expect((await result)?.source).toBe("main");
  });

  it("a branch hit makes a single operation", async () => {
    const { bucket, calls } = fakeBucket({ "ramas/1/abc/sccache/x": "r" });
    const result = headWithFallback(bucket, layout, "x", untimed, false);
    await tick();
    calls[0]!.resolve();
    expect((await result)?.source).toBe("own");
    expect(calls).toHaveLength(1);
  });

  it("stacked [own, main, base] stops at main in 2 ops and never touches base", async () => {
    const stackedLayout: TierLayout = {
      write: "ramas/1/child/turbo/",
      read: [
        { prefix: "ramas/1/child/turbo/", source: "own" },
        { prefix: "main/1/turbo/", source: "main" },
        { prefix: "ramas/1/parent/turbo/", source: "base" },
      ],
    };
    const { bucket, calls } = fakeBucket({ "main/1/turbo/x": "m", "ramas/1/parent/turbo/x": "b" });
    const result = headWithFallback(bucket, stackedLayout, "x", untimed, false);
    await tick();
    calls[0]!.resolve();
    await tick();
    calls[1]!.resolve();
    expect((await result)?.source).toBe("main");
    expect(calls.map((call) => call.key)).toEqual(["ramas/1/child/turbo/x", "main/1/turbo/x"]);
  });
});
