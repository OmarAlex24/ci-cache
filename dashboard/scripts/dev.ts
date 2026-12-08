// pnpm dev: the API server (restarts on change) plus Vite with HMR, which proxies /api to it.
// Ctrl-C stops both; if either exits, the other is stopped too.

import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const children: ChildProcess[] = [];

function run(command: string, args: string[]) {
  const child = spawn(command, args, { cwd: root, stdio: "inherit", env: process.env });
  child.on("exit", (code) => stop(code ?? 0));
  children.push(child);
}

let stopping = false;
function stop(code: number) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
  setTimeout(() => process.exit(code), 300).unref();
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

run(process.execPath, ["--watch-path=server", "server/index.ts", ...process.argv.slice(2)]);
run(process.execPath, [resolve(root, "node_modules/vite/bin/vite.js")]);
