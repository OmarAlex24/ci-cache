#!/usr/bin/env node
// End-to-end proof for /v1/go and cmd/ci-cache-go: real `go build` and `go test`
// invocations against `wrangler dev`, across branch, main, read-only and offline cases.
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { check, mintSession, ROOT, run, startWorker } from "./lib.mjs";

const REPO = "acme/e2e-go";
const REPO_ID = 555000333;
const BRANCH = "feature/go-e2e";

const worker = await startWorker();
const work = mkdtempSync(join(tmpdir(), "ci-cache-go-e2e-"));

function parseMajorMinor(output) {
  const match = /go version go(\d+)\.(\d+)/.exec(output);
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : { major: 0, minor: 0 };
}

async function resolveGo() {
  const system = await run("go", ["version"]);
  check(system.code === 0, "a system Go toolchain is installed");
  const version = parseMajorMinor(system.stdout);
  if (version.major > 1 || (version.major === 1 && version.minor >= 24)) {
    return { command: "go", env: {} };
  }
  // Go 1.23 does not have the stable protocol. Use the requested 1.24 toolchain and then
  // invoke its binary directly so every isolated HOME below doesn't download it again.
  const probe = await run("go", ["env", "GOROOT"], { env: { ...process.env, GOTOOLCHAIN: "go1.24.2" } });
  check(probe.code === 0 && probe.stdout.trim() !== "", "Go 1.24.2 is available through GOTOOLCHAIN");
  return { command: join(probe.stdout.trim(), "bin", "go"), env: { GOTOOLCHAIN: "local" } };
}

const go = await resolveGo();

function writeModule(dir) {
  mkdirSync(join(dir, "lib"), { recursive: true });
  mkdirSync(join(dir, "cmd", "app"), { recursive: true });
  writeFileSync(join(dir, "go.mod"), "module example.com/cachee2e\n\ngo 1.24\n");
  writeFileSync(
    join(dir, "lib", "lib.go"),
    `package lib

func Multiply(a, b int) int {
	product := 0
	for i := 0; i < b; i++ {
		product += a
	}
	return product
}

func Answer() int { return Multiply(6, 7) }
`,
  );
  writeFileSync(
    join(dir, "lib", "lib_test.go"),
    `package lib

import "testing"

func TestAnswer(t *testing.T) {
	if Answer() != 42 {
		t.Fatal("wrong answer")
	}
}
`,
  );
  writeFileSync(
    join(dir, "cmd", "app", "main.go"),
    `package main

import (
	"fmt"

	"example.com/cachee2e/lib"
)

func main() { fmt.Println(lib.Answer()) }
`,
  );
}

function stats(dir) {
  if (!existsSync(dir)) return {};
  const total = {};
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
    const parsed = JSON.parse(readFileSync(join(dir, file), "utf8"));
    for (const [key, value] of Object.entries(parsed)) total[key] = (total[key] ?? 0) + value;
  }
  return total;
}

async function goRun(name, args, cwd, env) {
  const result = await run(go.command, args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: env.HOME,
      GOPATH: join(env.HOME, "go"),
      GIT_TERMINAL_PROMPT: "0",
      ...go.env,
      ...env,
    },
  });
  if (result.code !== 0) {
    console.error(result.stdout);
    console.error(result.stderr);
  }
  check(result.code === 0, `${name} exits 0`);
  return result;
}

async function buildAndTest(name, checkout, home, cacheEnv) {
  const l1 = join(home, "l1");
  const statDir = join(home, "stats");
  mkdirSync(l1, { recursive: true });
  mkdirSync(statDir, { recursive: true });
  const env = {
    HOME: home,
    GOFLAGS: "-trimpath",
    GOCACHEPROG: join(work, "bin", "ci-cache-go"),
    CI_CACHE_GO_DIR: l1,
    CI_CACHE_GO_STATS_DIR: statDir,
    ...cacheEnv,
  };
  const build = await goRun(`${name}: go build`, ["build", "./..."], checkout, env);
  const test = await goRun(`${name}: go test`, ["test", "./..."], checkout, env);
  return { build, test, stats: stats(statDir), statDir, l1, env };
}

async function token(tier, branch, kind = "ci") {
  return mintSession({ repoId: REPO_ID, repo: REPO, tier, branch, kind });
}

try {
  console.log("1. build ci-cache-go and create the sample module");
  mkdirSync(join(work, "bin"));
  const client = await run(go.command, ["build", "-trimpath", "-o", join(work, "bin", "ci-cache-go"), "."], {
    cwd: join(ROOT, "cmd", "ci-cache-go"),
    env: { ...process.env, ...go.env, CGO_ENABLED: "0" },
  });
  check(client.code === 0, `cmd/ci-cache-go builds${client.code ? `: ${client.stderr}` : ""}`);
  const source = join(work, "source");
  writeModule(source);

  console.log("2. cold rama build writes to the branch");
  const checkout1 = join(work, "checkout-one");
  cpSync(source, checkout1, { recursive: true });
  const home1 = join(work, "home-one");
  mkdirSync(home1, { recursive: true });
  const branchToken = await token("rama", BRANCH, "sandbox");
  const cold = await buildAndTest("cold rama", checkout1, home1, {
    CI_CACHE_GO_URL: worker.url,
    CI_CACHE_GO_TOKEN: branchToken,
  });
  check(cold.stats.writes > 0, `cold build wrote cache objects (stats ${JSON.stringify(cold.stats)})`);
  check(cold.stats.bytes_written > 0, "cold build wrote nonzero bytes");
  check(cold.stats.remote_writes > 0, `cold build completed remote writes (stats ${JSON.stringify(cold.stats)})`);
  check(cold.stats.remote_writes_dropped === 0, `cold build dropped no remote writes (stats ${JSON.stringify(cold.stats)})`);
  check(cold.stats.bytes_written_wire > 0 && cold.stats.bytes_written_wire <= cold.stats.bytes_written, `cold build accounted wire bytes (stats ${JSON.stringify(cold.stats)})`);
  check(cold.stats.remote_errors === 0, `cold build had no remote errors (stats ${JSON.stringify(cold.stats)})`);

  console.log("2b. the Worker negotiates gzip explicitly without Content-Encoding");
  const plain = Buffer.from("ci-cache gzip negotiation object ".repeat(128));
  const compressed = gzipSync(plain, { level: 1 });
  const actionId = randomBytes(32).toString("hex");
  const outputId = createHash("sha256").update(plain).digest("hex");
  const putObject = await fetch(`${worker.url}/v1/go/${actionId}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${branchToken}`,
      "content-length": String(compressed.length),
      "x-go-output-id": outputId,
      "x-go-encoding": "gzip",
    },
    body: compressed,
  });
  check(putObject.status === 201, `gzip object PUT returns 201 (got ${putObject.status})`);
  const encodedHit = await fetch(`${worker.url}/v1/go/${actionId}`, {
    headers: { authorization: `Bearer ${branchToken}`, "x-go-accept-encoding": "gzip" },
  });
  check(encodedHit.status === 200, "gzip object is served when accepted");
  check(encodedHit.headers.get("x-go-encoding") === "gzip", "gzip hit carries x-go-encoding");
  check(encodedHit.headers.get("content-encoding") === null, "gzip framing never uses Content-Encoding");
  check(Buffer.from(await encodedHit.arrayBuffer()).equals(compressed), "gzip hit returns the exact stored wire bytes");
  const unaccepted = await fetch(`${worker.url}/v1/go/${actionId}`, { headers: { authorization: `Bearer ${branchToken}` } });
  check(unaccepted.status === 404, "gzip object is a clean miss without x-go-accept-encoding");
  const unacceptedHead = await fetch(`${worker.url}/v1/go/${actionId}`, { method: "HEAD", headers: { authorization: `Bearer ${branchToken}` } });
  check(unacceptedHead.status === 404, "gzip HEAD is a clean miss without x-go-accept-encoding");
  const encodedHead = await fetch(`${worker.url}/v1/go/${actionId}`, {
    method: "HEAD",
    headers: { authorization: `Bearer ${branchToken}`, "x-go-accept-encoding": "gzip" },
  });
  check(encodedHead.status === 200 && encodedHead.headers.get("x-go-encoding") === "gzip", "gzip HEAD succeeds when accepted");

  console.log("3. fresh checkout/HOME/L1 reuses the remote branch cache");
  const checkout2 = join(work, "checkout-two");
  cpSync(source, checkout2, { recursive: true });
  const home2 = join(work, "home-two");
  mkdirSync(home2, { recursive: true });
  const warm = await buildAndTest("warm rama", checkout2, home2, {
    CI_CACHE_GO_URL: worker.url,
    CI_CACHE_GO_TOKEN: branchToken,
  });
  check(warm.stats.remote_hits > 0, `second checkout has remote hits (stats ${JSON.stringify(warm.stats)})`);
  check(warm.stats.bytes_read > 0, "second checkout downloaded nonzero bytes");
  check(warm.stats.local_hits > 0, "the repeated go test also exercises the L1 index");
  check(warm.stats.remote_errors === 0, `warm build had no remote errors (stats ${JSON.stringify(warm.stats)})`);
  check(warm.stats.remote_writes_dropped === 0, `warm build dropped no remote writes (stats ${JSON.stringify(warm.stats)})`);
  check(warm.stats.bytes_read_wire > 0 && warm.stats.bytes_read_wire <= warm.stats.bytes_read, `warm build accounted wire read bytes (stats ${JSON.stringify(warm.stats)})`);

  console.log("4. main-ro reads main/ and a forbidden write does not break the build");
  const seedMainCheckout = join(work, "checkout-main-seed");
  cpSync(source, seedMainCheckout, { recursive: true });
  const seedMainHome = join(work, "home-main-seed");
  mkdirSync(seedMainHome, { recursive: true });
  const mainToken = await token("main", "main");
  await buildAndTest("main seed", seedMainCheckout, seedMainHome, {
    CI_CACHE_GO_URL: worker.url,
    CI_CACHE_GO_TOKEN: mainToken,
  });
  const roCheckout = join(work, "checkout-main-ro");
  cpSync(source, roCheckout, { recursive: true });
  const roHome = join(work, "home-main-ro");
  mkdirSync(roHome, { recursive: true });
  const roToken = await token("main-ro", "main");
  const ro = await buildAndTest("main-ro", roCheckout, roHome, {
    CI_CACHE_GO_URL: worker.url,
    CI_CACHE_GO_TOKEN: roToken,
    // Deliberately no CI_CACHE_GO_READONLY: the 403 circuit-breaker path must fail open.
  });
  check(ro.stats.remote_hits > 0, `main-ro has remote hits from main/ (stats ${JSON.stringify(ro.stats)})`);
  check(ro.stats.writes > 0, "main-ro still has a usable local L1 after write rejection");
  check(ro.stats.remote_writes_dropped > 0, `main-ro write rejections are reported as dropped (stats ${JSON.stringify(ro.stats)})`);

  console.log("5. an unreachable Worker degrades to a local build");
  const offlineCheckout = join(work, "checkout-offline");
  cpSync(source, offlineCheckout, { recursive: true });
  const offlineHome = join(work, "home-offline");
  mkdirSync(offlineHome, { recursive: true });
  const offline = await buildAndTest("offline", offlineCheckout, offlineHome, {
    CI_CACHE_GO_URL: "http://127.0.0.1:1",
    CI_CACHE_GO_TOKEN: "not-a-real-session",
  });
  check(offline.stats.writes > 0, `offline build wrote locally (stats ${JSON.stringify(offline.stats)})`);
  check(offline.stats.remote_errors > 0, "offline remote errors are counted, not fatal");
  check(offline.stats.remote_writes_dropped > 0, `offline failed writes are reported as dropped (stats ${JSON.stringify(offline.stats)})`);

  console.log("e2e go: OK");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  if (process.env.VERBOSE) console.error(worker.log());
  process.exitCode = 1;
} finally {
  await worker.stop();
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
