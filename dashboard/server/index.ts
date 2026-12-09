// node server/index.ts [--demo]
// Opens SQLite, seeds the demo or starts the poller, and serves the API plus dist/.

import { serve } from "@hono/node-server";

import { createApp } from "./api.ts";
import { readConfig } from "./config.ts";
import { openDatabase } from "./db.ts";
import { seedDemo, touchDemo } from "./demo.ts";
import { startPoller } from "./poller.ts";

const config = readConfig(process.env, process.argv.slice(2));
for (const warning of config.warnings) console.warn(`ci-cache dashboard: ${warning}`);

const db = openDatabase(config.dbPath);
let sync: () => Promise<unknown>;
let stopPoller = () => {};

if (config.demo) {
  seedDemo(db);
  sync = async () => touchDemo(db);
} else if (config.worker) {
  const poller = startPoller({ db, ...config.worker }, config.pollIntervalSeconds, (line) => console.warn(line));
  // A Refresh within 15 s of the last manual poll answers with its result instead of querying the Worker again.
  let lastManual = 0;
  sync = async () => {
    if (Date.now() - lastManual < 15_000) return;
    lastManual = Date.now();
    await poller.syncNow();
  };
  stopPoller = poller.stop;
} else {
  console.warn("ci-cache dashboard: CI_CACHE_URL and CI_CACHE_STATS_KEY are not both set; serving the setup page (or use --demo)");
  sync = async () => {};
}

const app = createApp({
  db,
  mode: config.demo ? "demo" : "live",
  configured: config.demo || config.worker !== null,
  pollIntervalSeconds: config.pollIntervalSeconds,
  sync,
  staticDir: config.staticDir,
});

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  const mode = config.demo ? "demo data" : config.worker ? `live, polling every ${config.pollIntervalSeconds} s` : "not configured";
  console.log(`ci-cache dashboard: http://${info.address === "::" ? "localhost" : info.address}:${info.port} (${mode})`);
});

function shutdown() {
  stopPoller();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  // Keep-alive connections can hold close() open; don't hang the terminal.
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
