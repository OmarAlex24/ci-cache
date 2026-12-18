// Path resolution for the archive cache. Zero dependencies; Node 24+ only.
import fs from "node:fs";
import path from "node:path";

export const ROOT_IDS = { workspace: 1, toolcache: 2, home: 3, abs: 4 };
export const ROOT_NAMES = Object.fromEntries(Object.entries(ROOT_IDS).map(([name, id]) => [id, name]));

const GLOB_CHARS = /[*?[\]{}]/u;

function compareCodepoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function findWorkspace(cwd = process.cwd()) {
  let current = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(cwd);
    current = parent;
  }
}

function insideOrEqual(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function expandHome(input, home) {
  if (input === "~") return home;
  if (input.startsWith("~/")) return path.join(home, input.slice(2));
  return input;
}

function absolutePattern(input, workspace, home) {
  const expanded = expandHome(input, home);
  return path.resolve(workspace, expanded);
}

function matchesGlobSafe(value, pattern) {
  try {
    return path.matchesGlob(value, pattern);
  } catch {
    return false;
  }
}

function plainCovers(pattern, value) {
  if (GLOB_CHARS.test(pattern)) return false;
  return insideOrEqual(pattern, value);
}

/**
 * Resolves actions/cache-style multiline path patterns into per-root relative entries.
 * Relative patterns are workspace-relative. `!` lines exclude matches; directories are
 * recursively enumerated without following symlinks.
 */
export function resolveRoots(pathInput, options = {}) {
  const env = options.env ?? process.env;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const workspace = path.resolve(options.workspace ?? env.GITHUB_WORKSPACE ?? env.CI_CACHE_WORKSPACE ?? findWorkspace(cwd));
  const home = path.resolve(env.HOME ?? cwd);
  const toolcache = env.RUNNER_TOOL_CACHE ? path.resolve(env.RUNNER_TOOL_CACHE) : null;
  const log = options.log ?? (() => {});
  const lines = String(pathInput ?? "").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const includes = [];
  const excludes = [];
  for (const line of lines) {
    if (line.startsWith("!")) {
      const pattern = line.slice(1).trim();
      if (pattern) excludes.push(pattern);
    } else {
      includes.push(line);
    }
  }

  function classify(absolute) {
    // Workspace is deliberately first: on Boat /home/user/<repo> is also inside $HOME.
    if (insideOrEqual(workspace, absolute)) return { id: ROOT_IDS.workspace, name: "workspace", root: workspace };
    if (toolcache && insideOrEqual(toolcache, absolute)) return { id: ROOT_IDS.toolcache, name: "toolcache", root: toolcache };
    if (insideOrEqual(home, absolute)) return { id: ROOT_IDS.home, name: "home", root: home };
    return { id: ROOT_IDS.abs, name: "abs", root: "/" };
  }

  const expandedExcludes = excludes.map((raw) => {
    const homeExpanded = expandHome(raw, home);
    const absolute = path.isAbsolute(homeExpanded) ? path.normalize(homeExpanded) : null;
    const workspaceRelative = path.resolve(workspace, homeExpanded);
    return { raw, absolute, workspaceRelative };
  });

  function isExcluded(absolute, relative) {
    for (const exclusion of expandedExcludes) {
      if (exclusion.absolute && (matchesGlobSafe(absolute, exclusion.absolute) || plainCovers(exclusion.absolute, absolute))) return true;
      if (matchesGlobSafe(absolute, exclusion.workspaceRelative) || plainCovers(exclusion.workspaceRelative, absolute)) return true;
      if (matchesGlobSafe(relative, exclusion.raw) || plainCovers(exclusion.raw, relative)) return true;
      // A plain directory exclusion also covers everything below it.
      if (!GLOB_CHARS.test(exclusion.raw)) {
        const normalized = exclusion.raw.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "");
        const rel = relative.replaceAll("\\", "/");
        if (normalized && (rel === normalized || rel.startsWith(`${normalized}/`))) return true;
      }
    }
    return false;
  }

  const byRoot = new Map();
  const missing = [];
  const seen = new Set();
  const inodeSeen = new Set();
  let uncompressedBytes = 0;
  let fileCount = 0;

  function addEntry(absolute, rootInfo, stat) {
    const normalized = path.resolve(absolute);
    if (seen.has(normalized)) return;
    const relative = path.relative(rootInfo.root, normalized) || ".";
    if (isExcluded(normalized, relative)) return;
    seen.add(normalized);
    let root = byRoot.get(rootInfo.id);
    if (!root) {
      root = { id: rootInfo.id, name: rootInfo.name, root: rootInfo.root, entries: [], fileCount: 0, bytes: 0 };
      byRoot.set(rootInfo.id, root);
    }
    root.entries.push(relative === "" ? "." : relative);
    if (!stat.isDirectory()) {
      fileCount += 1;
      root.fileCount += 1;
    }
    if (stat.isFile()) {
      const inode = `${stat.dev}:${stat.ino}`;
      if (!inodeSeen.has(inode)) {
        inodeSeen.add(inode);
        uncompressedBytes += stat.size;
        root.bytes += stat.size;
      }
    }
  }

  function walk(absolute, rootInfo) {
    let stat;
    try {
      stat = fs.lstatSync(absolute);
    } catch {
      missing.push(absolute);
      log(`ci-cache archive: skipping missing path ${absolute}`);
      return;
    }
    const relative = path.relative(rootInfo.root, path.resolve(absolute)) || ".";
    if (isExcluded(path.resolve(absolute), relative)) return;
    addEntry(absolute, rootInfo, stat);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    let children;
    try {
      children = fs.readdirSync(absolute, { withFileTypes: true });
    } catch {
      log(`ci-cache archive: skipping unreadable directory ${absolute}`);
      return;
    }
    children.sort((a, b) => compareCodepoint(a.name, b.name));
    for (const child of children) walk(path.join(absolute, child.name), rootInfo);
  }

  for (const include of includes) {
    const absolute = absolutePattern(include, workspace, home);
    let matches;
    if (GLOB_CHARS.test(include)) {
      try {
        matches = fs.globSync(absolute).sort();
      } catch {
        matches = [];
      }
    } else {
      matches = fs.existsSync(absolute) ? [absolute] : [];
    }
    if (matches.length === 0) {
      missing.push(absolute);
      log(`ci-cache archive: skipping missing path ${include}`);
      continue;
    }
    for (const match of matches) walk(path.resolve(match), classify(path.resolve(match)));
  }

  const roots = [...byRoot.values()].sort((a, b) => a.id - b.id);
  for (const root of roots) root.entries.sort(compareCodepoint);
  return { roots, includes, excludes, missing, workspace, home, toolcache, fileCount, uncompressedBytes };
}
