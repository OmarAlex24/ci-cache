// pnpm screenshots: boots the built server on free ports, drives it with headless Chromium
// and writes docs/{overview,repo-detail,setup-prompt}.png from demo mode. Then it checks the
// edge states: no Worker configured, a Worker that can't be reached, and the dashboard server
// going away. Fails on any unexpected console error, page error or failed request, and always
// stops the servers it started.
//
//   pnpm build && pnpm screenshots        (CHROME_PATH=… if Chrome isn't in a usual place)

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";

import { chromium, type Browser, type Page } from "playwright-core";

const root = resolve(import.meta.dirname, "..");
const docs = resolve(root, "docs");
const chrome = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
if (!chrome) throw new Error("No Chrome found: set CHROME_PATH");
if (!existsSync(resolve(root, "dist/index.html"))) throw new Error("Build first: pnpm build");

const FAKE_URL = "https://ci-cache-unreachable.invalid";
const FAKE_KEY = "rk_verify_0123456789SECRET";

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = createServer();
    srv.once("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => ok(port));
    });
  });
}

interface Server {
  base: string;
  stop: () => Promise<void>;
}

const running = new Set<ChildProcess>();

async function startServer(args: string[], env: Record<string, string>): Promise<Server> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server/index.ts", ...args], {
    cwd: root,
    env: { ...process.env, CI_CACHE_URL: "", CI_CACHE_STATS_KEY: "", ...env, PORT: String(port), HOST: "127.0.0.1", DB_PATH: ":memory:" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  let log = "";
  child.stdout?.on("data", (d: Buffer) => (log += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (log += d.toString()));
  const stop = async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    await exited;
    running.delete(child);
  };
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/api/overview`)).ok) return { base, stop };
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  await stop();
  throw new Error(`The server didn't start:\n${log}`);
}

const problems: string[] = [];

/** Collects console errors, page errors, failed requests and HTTP errors, unless `expect` allows them. */
function watch(page: Page, label: string, expect: { failedRequests?: boolean } = {}) {
  page.on("console", (msg) => {
    const text = msg.text();
    // Chrome logs every failed fetch as a console error; only allowed when failures are expected.
    if (expect.failedRequests && /Failed to load resource|ERR_CONNECTION_REFUSED/u.test(text)) return;
    if (msg.type() === "error" || msg.type() === "warning") problems.push(`${label}: console ${msg.type()}: ${text}`);
  });
  page.on("pageerror", (err) => problems.push(`${label}: page error: ${err.message}`));
  page.on("requestfailed", (req) => {
    if (!expect.failedRequests) problems.push(`${label}: request failed: ${req.method()} ${req.url()} (${req.failure()?.errorText})`);
  });
  page.on("response", (res) => {
    if (res.status() >= 400) problems.push(`${label}: HTTP ${res.status()}: ${res.request().method()} ${res.url()}`);
  });
}

async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  // Chart enter animations run ~1.1 s.
  await page.waitForTimeout(1600);
}

function assertNoSecrets(label: string, html: string) {
  if (html.includes(FAKE_KEY) || html.includes("ci-cache-unreachable") || /rk_[A-Za-z0-9]{6,}/u.test(html)) {
    problems.push(`${label}: the page shows the Worker URL or a stats key`);
  }
}

async function demoFlows(browser: Browser) {
  const server = await startServer(["--demo"], {});
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "dark" });
  try {
    const { base } = server;
    const page = await context.newPage();
    watch(page, "demo");

    // Overview, 7 days.
    await page.goto(`${base}/#/?range=7d`);
    await page.getByRole("heading", { name: /Repositories/u }).waitFor();
    await settle(page);
    await page.screenshot({ path: resolve(docs, "overview.png") });
    console.log("overview.png");

    // Range switch: 24h shows hourly buckets, 30d daily ones; back to 7d.
    for (const range of ["24h", "30d", "7d"]) {
      await page.getByRole("button", { name: `Last ${range}` }).click();
      await page.waitForURL(new RegExp(`range=${range}$`, "u"));
      await page.getByRole("heading", { name: /Repositories/u }).waitFor();
      console.log(`range ${range} ok`);
    }
    await settle(page);

    // Drill into the repo with the reuse alert from the alert strip.
    await page.getByRole("link", { name: /Inspect branch/u }).click();
    await page.getByRole("heading", { name: /atlas/u, level: 1 }).waitFor();
    await page.getByText("Fingerprint diff · sandbox vs CI").waitFor();
    await page.getByText("go1.27.4").first().waitFor();
    await settle(page);
    await page.screenshot({ path: resolve(docs, "repo-detail.png") });
    console.log("repo-detail.png");

    // Collapse and reopen the diff row.
    const toggle = page.getByRole("button", { name: /fingerprint diff for feat\/duckdb-ingest/u });
    await toggle.click();
    await page.getByText("Fingerprint diff · sandbox vs CI").waitFor({ state: "detached" });
    await toggle.click();
    await page.getByText("Fingerprint diff · sandbox vs CI").waitFor();
    console.log("diff toggle ok");

    // Back to the overview, through the repo table and browser history.
    await page.getByRole("link", { name: /All repositories/u }).click();
    await page.getByRole("heading", { name: /Repositories/u }).waitFor();
    await page.getByRole("link", { name: /horizon-stack/u }).click();
    await page.getByRole("heading", { name: /horizon-stack/u, level: 1 }).waitFor();
    await page.goBack();
    await page.getByRole("heading", { name: /Repositories/u }).waitFor();
    await page.evaluate("window.scrollTo(0, 0)");
    await settle(page);

    // The setup prompt.
    await page.getByRole("button", { name: /Setup agent prompt/u }).click();
    const dialog = page.getByRole("dialog", { name: "Setup agent prompt" });
    await dialog.waitFor();
    await dialog.getByRole("checkbox", { name: /Go/u }).click();
    await dialog.getByText(/Pin the Go toolchain/u).waitFor();
    await dialog.getByRole("checkbox", { name: /Large archives/u }).click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: resolve(docs, "setup-prompt.png") });
    console.log("setup-prompt.png");

    // Copy works on localhost and confirms with a toast.
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    await dialog.getByRole("button", { name: "Copy prompt" }).click();
    await page.getByText("Prompt copied").waitFor();
    // The page runs in a browser; this tsconfig only knows Node, hence the structural type.
    const copied = await page.evaluate(() =>
      (globalThis as unknown as { navigator: { clipboard: { readText(): Promise<string> } } }).navigator.clipboard.readText(),
    );
    if (!copied.includes("OmarAlex24/ci-cache/setup@v1") || /rk_[A-Za-z0-9]{4}|sk_[A-Za-z0-9]{4}/u.test(copied)) {
      problems.push("demo: the copied prompt is wrong or contains a key");
    }
    console.log("copy ok");

    // Refresh (demo: a new timestamp).
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Refresh" }).click();
    await page.getByText("Demo data refreshed").waitFor();
    console.log("refresh ok");

    // The dashboard server goes away: the last data stays, a banner offers a retry. Requests
    // fail on purpose from here on, so only page errors still count.
    for (const event of ["console", "pageerror", "requestfailed", "response"] as const) page.removeAllListeners(event);
    watch(page, "server gone", { failedRequests: true });
    await server.stop();
    await page.getByRole("button", { name: `Last 24h` }).click();
    await page.getByText("Can't reach the dashboard server").waitFor();
    await page.getByRole("button", { name: "Retry" }).waitFor();
    await page.getByRole("heading", { name: /Repositories/u }).waitFor({ state: "detached" });
    console.log("server gone: error banner ok");
  } finally {
    await context.close();
    await server.stop();
  }
}

async function edgeStates(browser: Browser) {
  // Live mode without CI_CACHE_URL / CI_CACHE_STATS_KEY: setup steps, no fetch to any Worker.
  const unconfigured = await startServer([], {});
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });
  try {
    const page = await context.newPage();
    watch(page, "unconfigured");
    await page.goto(`${unconfigured.base}/`);
    await page.getByText("Connect the dashboard to your Worker").waitFor();
    await page.getByText(/CI_CACHE_STATS_KEY=rk_…/u).waitFor();
    await page.getByText("Not connected").waitFor();
    console.log("unconfigured: setup steps ok");
  } finally {
    await unconfigured.stop();
  }

  // Live mode with a Worker that can't be reached: a poll error, an empty state, no secrets.
  const unreachable = await startServer([], { CI_CACHE_URL: FAKE_URL, CI_CACHE_STATS_KEY: FAKE_KEY });
  try {
    const page = await context.newPage();
    watch(page, "unreachable");
    // The first poll runs at startup; give DNS a moment to fail.
    for (let i = 0; i < 50; i++) {
      const body = (await (await fetch(`${unreachable.base}/api/overview`)).json()) as { lastError: string | null };
      if (body.lastError) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    await page.goto(`${unreachable.base}/`);
    await page.getByText("The last poll of the Worker failed").waitFor();
    await page.getByText("No snapshots yet").waitFor();
    await page.getByRole("button", { name: "Retry now" }).click();
    await page.getByText("Poll failed").waitFor();
    assertNoSecrets("unreachable", await page.content());
    console.log("unreachable Worker: poll error banner ok");
  } finally {
    await context.close();
    await unreachable.stop();
  }
}

const browser = await chromium.launch({ executablePath: chrome, headless: true });
try {
  mkdirSync(docs, { recursive: true });
  await demoFlows(browser);
  await edgeStates(browser);
} finally {
  await browser.close();
  for (const child of running) child.kill("SIGTERM");
}

if (problems.length > 0) {
  console.error(`\n${problems.length} problem(s):\n${problems.join("\n")}`);
  process.exit(1);
}
console.log("\nno unexpected console errors, page errors or failed requests");
