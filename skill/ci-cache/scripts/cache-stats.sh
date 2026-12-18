#!/usr/bin/env bash
# Reads ci-cache metrics for one repo: /v1/stats (hit rates, writer attribution, and
# protocol x kind breakdown), /v1/stats/branches (reuseStatus, reuseAlert, partialReuseAlert,
# orphans, and KEY + check fingerprint diffs), and, with --storage, /v1/stats/storage.
#
#   cache-stats.sh <owner/repo | repoId> [--range 1h|24h|7d|30d|90d] [--branch <name>] [--storage] [--json]
#
# Env:
#   CI_CACHE_URL        your Worker's URL (else read from $CI_CACHE_KEYS_DIR/url), e.g. https://ci-cache.<your-subdomain>.workers.dev
#   CI_CACHE_STATS_KEY  rk_ key; if unset, read from $CI_CACHE_KEYS_DIR/keys.env
#   CI_CACHE_KEYS_DIR   default ~/.config/ci-cache
#
# The key goes to curl through stdin (-H @-): never on the command line, never printed.
set -euo pipefail
set +x

usage() { sed -n '2,15s/^# \{0,1\}//p' "$0" >&2; exit 2; }

target="" range=7d branch="" json=false storage=false
while [[ $# -gt 0 ]]; do
  case $1 in
    --range) range=${2:-}; shift 2 ;;
    --branch) branch=${2:-}; shift 2 ;;
    --storage) storage=true; shift ;;
    --json) json=true; shift ;;
    -h | --help) usage ;;
    -*) usage ;;
    *) target=$1; shift ;;
  esac
done
[[ -n $target ]] || usage
case $range in 1h | 24h | 7d | 30d | 90d) ;; *) echo "bad --range: $range" >&2; exit 2 ;; esac
command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }

# CI_CACHE_URL, else the url file next to keys.env (one line, the Worker's URL).
url=${CI_CACHE_URL:-$(cat "${CI_CACHE_KEYS_DIR:-$HOME/.config/ci-cache}/url" 2>/dev/null || true)}
[[ -n $url ]] || { echo "CI_CACHE_URL is not set: export your Worker's URL or put it in ~/.config/ci-cache/url (https://ci-cache.<your-subdomain>.workers.dev)" >&2; exit 1; }
url=${url%/}
if [[ $target =~ ^[1-9][0-9]*$ ]]; then
  repo_id=$target
else
  repo_id=$(gh api "repos/$target" --jq .id) || { echo "could not resolve the id of $target" >&2; exit 1; }
fi

key=${CI_CACHE_STATS_KEY:-}
if [[ -z $key ]]; then
  env_file=${CI_CACHE_KEYS_DIR:-$HOME/.config/ci-cache}/keys.env
  [[ -r $env_file ]] || { echo "no CI_CACHE_STATS_KEY and no $env_file" >&2; exit 1; }
  key=$(sed -n 's/^CI_CACHE_STATS_KEY=//p' "$env_file" | head -1)
  key=${key//\"/}
  key=${key//\'/}
fi
[[ $key == rk_* ]] || { echo "the stats key must be an rk_ key" >&2; exit 1; }

echo "ci-cache stats: $url, repo $target (id $repo_id), range $range" >&2

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
get() { # <path> <query> <output>
  local path=$1 query=$2 out=$3 status
  status=$(printf 'Authorization: Bearer %s\n' "$key" |
    curl -sS --retry 2 -H @- -o "$out" -w '%{http_code}' "$url$path?$query") ||
    { echo "could not reach $url" >&2; exit 1; }
  if [[ $status != 200 ]]; then
    echo "GET $path answered $status: $(jq -r '.message // empty' "$out" 2>/dev/null)" >&2
    exit 1
  fi
}
get /v1/stats "repo=$repo_id&range=$range" "$tmp/stats.json"
get /v1/stats/branches "repo=$repo_id&range=$range&includeDiff=true" "$tmp/branches.json"
if [[ $storage == true ]]; then get /v1/stats/storage "" "$tmp/storage.json"; fi
unset key

if [[ $json == true ]]; then
  if [[ $storage == true ]]; then
    jq -n --slurpfile s "$tmp/stats.json" --slurpfile b "$tmp/branches.json" --slurpfile t "$tmp/storage.json" \
      '{stats: $s[0], branches: $b[0], storage: $t[0]}'
  else
    jq -n --slurpfile s "$tmp/stats.json" --slurpfile b "$tmp/branches.json" '{stats: $s[0], branches: $b[0]}'
  fi
  exit 0
fi

render_stats() {
  jq -r '
    def pct: if . == null then "-" else "\(. * 1000 | round / 10) %" end;
    def mb: "\(. / 1048576 * 10 | round / 10) MB";
    def sec: "\((. // 0) / 1000 | round) s";
    def row($name; $c): "\($name)\t\($c.requests)\t\($c.hits)\t\($c.hitsFromMain)\t\($c.hitsFromSandbox // 0)\t\($c.misses)\t\($c.writes)\t\($c.hitRate | pct)\t\($c.bytesRead | mb)\t\($c.bytesWritten | mb)\t\($c.timeSavedMs | sec)";
    "scope\trequests\thits\tfrom-main\tfrom-sandbox\tmisses\twrites\thit-rate\tread\twritten\tsaved",
    row("total"; .totals),
    (.byTier | to_entries[] | select(.value.requests > 0) | row("tier:" + .key; .value)),
    (.byKind | to_entries[] | select(.value.requests > 0) | row("kind:" + .key; .value)),
    (.byProtocol | to_entries[] | select(.value.requests > 0) | row("protocol:" + .key; .value)),
    ((.byProtocolKind // {}) | to_entries[] | .key as $p | .value | to_entries[] | select(.value.requests > 0) | row("\($p):\(.key)"; .value))
  ' "$tmp/stats.json"
}

render_branches() {
  jq -r --arg branch "$branch" '
    def ratio:
      if .sandboxWrites == 0 then "-"
      elif (.reuseStatus // "") == "unreachable_main" then "main-dead"
      elif .ciReads == 0 then "no-ci"
      else "\(.ciHitsOnSandboxObjects / .sandboxWrites * 1000 | round / 10) %" end;
    def status_col:
      .reuseStatus // (if .sandboxWrites == 0 then "ci_only" elif .ciReads == 0 then "no_ci" elif .reuseAlert then "alert" else "ok" end);
    def alerts:
      [(.byProtocol // {}) | to_entries[] |
        if .value.reuseAlert then "\(.key):alert"
        elif .value.partialReuseAlert then "\(.key):partial"
        else empty end] | join(",");
    def row: "\(.branch)\t\(status_col)\t\(.sandboxWrites)\t\(.ciReads)\t\(.ciHits)\t\(.ciHitsOnSandboxObjects)\t\(ratio)\t\(.reuseAlert)\t\(.partialReuseAlert // false)\t\(alerts)";
    def keys: (.fingerprintDiff // [])[]? | select(.class == "KEY") | "  KEY \(.item): sandbox=\(.sandbox) ci=\(.ci)";
    def checks_summary:
      [(.fingerprintDiff // [])[]? | select(.class == "check")] as $c |
      if ($c | length) > 0 then
        "  check (\($c | length)): " + ([$c[:4][] | "\(.item) (\(.sandbox) vs \(.ci))"] | join("; ")) + (if ($c | length) > 4 then " (+\(($c | length) - 4) more)" else "" end)
      else empty end;
    "branch\tstatus\tsandbox-writes\tci-reads\tci-hits\tfrom-sandbox\treuse\talert\tpartial\tprotocol-flags",
    (.branches[] | select($branch == "" or .branch == $branch) | row, keys, checks_summary)
  ' "$tmp/branches.json"
}

render_storage() {
  jq -r --argjson repo "$repo_id" '
    def mb: "\(. / 1048576 * 10 | round / 10) MB";
    def row($r): [
      ($r.repo // ($r.repoId | tostring)), ($r.totalBytes | mb), ($r.totalObjects | tostring),
      ($r.main.bytes | mb), ($r.rama.bytes | mb), ($r.activeBranches | tostring),
      ($r.byProtocol.turbo.bytes | mb), ($r.byProtocol.sccache.bytes | mb), ($r.byProtocol.go.bytes | mb), ($r.byProtocol.archive.bytes | mb)
    ] | join("\t");
    "repo\ttotal\tobjects\tmain\tbranches\tactive-branches\tturbo\tsccache\tgo\tarchive",
    (.repos[] | select(.repoId == $repo) | row(.)), empty
  ' "$tmp/storage.json" 2>/dev/null || true
}

table() { if command -v column >/dev/null; then column -t -s $'\t'; else cat; fi; }
render_stats | table
jq -r '
  def sec: "\((. // 0) / 1000 | round) s";
  "time saved (Turbo only): total \(.totals.timeSavedMs | sec) (from main: \(.totals.timeSavedFromMainMs | sec), from sandbox: \(.totals.timeSavedFromSandboxMs | sec), from CI branch: \(.totals.timeSavedFromCiBranchMs | sec))"
' "$tmp/stats.json"
echo
render_branches | table
jq -r '
  if .orphans != null then
    def mb: "\(. / 1048576 * 10 | round / 10) MB";
    "\norphans: main/master dead writes=\(.orphans.mainBranchWrites) (\(.orphans.mainBranchBytes | mb)), no-ci branches=\(.orphans.noCiBranches) (writes=\(.orphans.noCiWrites), \(.orphans.noCiBytes | mb))"
  else empty end
' "$tmp/branches.json"
echo
echo "reuse = ci-hits-on-sandbox-objects / sandbox-writes (main-dead: unreachable main writes; no-ci: CI never read that branch)."
echo "reuseAlert fires per protocol at >= $(jq .reuseAlertMinWrites "$tmp/branches.json") sandbox writes with ciReads > 0 and 0 reused (excluding main/master); partialReuseAlert fires when < 50% reused with >= N CI misses."
if [[ $storage == true ]]; then
  echo
  echo "storage ($(jq -r .source "$tmp/storage.json"), generated $(jq -r .generatedAt "$tmp/storage.json")):"
  render_storage | table
fi
