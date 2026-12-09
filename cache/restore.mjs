import { boolInput, error, input, saveState, setOutput, summary, warning } from "./lib/action.mjs";
import { parseRestoreKeys, restoreArchive } from "./lib/transfer.mjs";

const key = input("key");
const lookupOnly = boolInput("lookup-only");
const failOnMiss = boolInput("fail-on-cache-miss");
let result = null;
let failed = null;
try {
  result = await restoreArchive({
    key,
    restoreKeys: parseRestoreKeys(input("restore-keys")),
    lookupOnly,
    url: input("url"),
    audience: input("audience", "ci-cache"),
  });
} catch (cause) {
  failed = cause instanceof Error ? cause.message : String(cause);
}

const exact = result?.exactMatch === true;
setOutput("cache-hit", exact ? "true" : "false");
setOutput("cache-primary-key", key);
setOutput("cache-matched-key", result?.matchedKey ?? "");
setOutput("cache-tier", result?.tier ?? "");
saveState("key", key);
saveState("exactHit", exact ? "true" : "false");
saveState("sessionTier", result?.sessionTier ?? "");
saveState("matchedKey", result?.matchedKey ?? "");

if (failed) {
  if (failOnMiss) {
    error(failed);
    process.exitCode = 1;
  } else {
    warning(`${failed}; continuing without the archive cache`);
  }
} else if (failOnMiss && !exact) {
  error(`cache miss for primary key ${key}`);
  process.exitCode = 1;
} else if (result) {
  const status = result.status === "miss" ? "miss" : `${result.status} (${result.matchedKey})`;
  summary(`ci-cache archive restore: ${status}`);
}
