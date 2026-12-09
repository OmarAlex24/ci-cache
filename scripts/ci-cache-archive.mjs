#!/usr/bin/env node
// Sandbox archive CLI. Usage:
//   node ~/.ci-cache/ci-cache-archive.mjs restore|save --key KEY --path PATH [options]
// Cache errors are warnings and exit 0 by default; use --strict for a non-zero exit.
import { restoreArchive, saveArchive } from "../cache/lib/transfer.mjs";

function usage() {
  console.error(`usage: node ci-cache-archive.mjs restore|save --key KEY --path PATH [options]

options:
  --restore-keys KEYS     newline/comma separated prefixes (restore)
  --lookup-only           resolve but do not download (restore)
  --compression-level N   zstd level 1..6 (save, default 3)
  --workspace DIR         workspace root (default: git root or cwd)
  --url URL               worker URL if CI_CACHE_URL is not set
  --audience NAME         OIDC audience (default ci-cache)
  --strict                exit non-zero on cache errors`);
}

function parse(argv) {
  const out = { paths: [], restoreKeys: [] };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      if (index + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++index];
    };
    if (arg === "--key") out.key = value();
    else if (arg === "--path") out.paths.push(value());
    else if (arg === "--restore-keys") out.restoreKeys.push(value());
    else if (arg === "--compression-level") out.compressionLevel = Number(value());
    else if (arg === "--workspace") out.workspace = value();
    else if (arg === "--url") out.url = value();
    else if (arg === "--audience") out.audience = value();
    else if (arg === "--lookup-only") out.lookupOnly = true;
    else if (arg === "--strict") out.strict = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else throw new Error(`unknown option ${arg}`);
  }
  return out;
}

try {
  const [command, ...argv] = process.argv.slice(2);
  const options = parse(argv);
  const wantsHelp = command === "--help" || command === "-h" || options.help;
  if (wantsHelp || !command || !["restore", "save"].includes(command)) {
    usage();
    process.exitCode = wantsHelp ? 0 : 2;
  } else {
    if (!options.key) throw new Error("--key is required");
    const pathInput = options.paths.join("\n");
    if (!pathInput) throw new Error("--path is required");
    const common = {
      key: options.key,
      pathInput,
      url: options.url ?? "",
      audience: options.audience ?? "ci-cache",
      workspace: options.workspace,
    };
    const result = command === "restore"
      ? await restoreArchive({ ...common, restoreKeys: options.restoreKeys, lookupOnly: options.lookupOnly === true })
      : await saveArchive({ ...common, compressionLevel: options.compressionLevel ?? 3 });
    console.log(`ci-cache archive: ${command} ${result.status}${result.matchedKey ? ` (${result.matchedKey})` : ""}`);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const strict = process.argv.includes("--strict");
  if (strict) console.error(`ci-cache archive: error: ${message}`);
  else console.error(`ci-cache archive: warning: ${message}; continuing without the archive cache`);
  process.exitCode = strict ? 1 : 0;
}
