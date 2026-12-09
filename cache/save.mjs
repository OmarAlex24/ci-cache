import { boolInput, input, readState, summary, warning } from "./lib/action.mjs";
import { saveArchive } from "./lib/transfer.mjs";

const key = input("key") || readState("key");
const exactHit = readState("exactHit") === "true";
const sessionTier = readState("sessionTier");
const skipOnHit = boolInput("skip-save-on-main-hit", true);

if (!key) {
  warning("no archive key was provided; skipping save");
} else if (exactHit && skipOnHit) {
  summary("ci-cache archive save: skipped (exact cache hit)");
} else if (sessionTier === "main-ro") {
  summary("ci-cache archive save: skipped (main-ro is read-only)");
} else {
  try {
    const result = await saveArchive({
      key,
      pathInput: input("path"),
      compressionLevel: Number(input("compression-level", "3")),
      url: input("url"),
      audience: input("audience", "ci-cache"),
    });
    summary(`ci-cache archive save: ${result.status} (${result.bytes} bytes)`);
  } catch (cause) {
    warning(`${cause instanceof Error ? cause.message : String(cause)}; continuing without saving the archive cache`);
  }
}
