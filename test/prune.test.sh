#!/usr/bin/env bash
# bats-like tests for prune/prune.sh: the family rule by direct unit cases, and the
# supersede/scope selection through a fake gh with real-looking keys from the repos.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
PRUNE=$ROOT/prune/prune.sh
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

failures=0
fail() {
  printf 'not ok - %s\n' "$1" >&2
  failures=$((failures + 1))
}
assert_eq() { # <actual> <expected> <label>
  if [[ $1 == "$2" ]]; then printf 'ok - %s\n' "$3"; else fail "$3 (expected [$2], got [$1])"; fi
}
assert_contains() { # <text> <needle> <label>
  if [[ $1 == *"$2"* ]]; then printf 'ok - %s\n' "$3"; else fail "$3 (missing [$2])"; fi
}
assert_not_contains() { # <text> <needle> <label>
  if [[ $1 != *"$2"* ]]; then printf 'ok - %s\n' "$3"; else fail "$3 (unexpected [$2])"; fi
}

family_of() {
  CI_CACHE_PRUNE_NO_MAIN=1 bash -c 'source "$1"; cache_family "$2"' _ "$PRUNE" "$1"
}

h256a=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
h256b=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
h256c=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
h256d=dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd

assert_eq "$(family_of "node-modules-v1-Linux-X64-node-v24.23.0-pnpm-11.28.6-$h256a")" \
  "node-modules-v1-Linux-X64-node-v24.23.0-pnpm-11.28.6" "family: node-modules strips its trailing sha256"
assert_eq "$(family_of "pnpm-store-v1-Linux-X64-$h256a")" "pnpm-store-v1-Linux-X64" "family: pnpm-store strips its trailing sha256"
assert_eq "$(family_of "setup-go-Linux-x64-ubuntu24-go-1.27.4-$h256a")" "setup-go-Linux-x64-ubuntu24-go-1.27.4" "family: setup-go keeps its dotted Go version"
assert_eq "$(family_of "duckdb-v1-v1.1.3-Linux-X64-data-home")" "duckdb-v1-v1.1.3-Linux-X64-data-home" "family: duckdb has no volatile suffix"
assert_eq "$(family_of "playwright-chromium-v1-Linux-X64-1.60.0-data-home")" "playwright-chromium-v1-Linux-X64-1.60.0-data-home" "family: playwright keeps its dotted browser version"
assert_eq "$(family_of "go-quality-v1-Linux-X64-go1.27.3-data-home-$h256a-$h256b")" "go-quality-v1-Linux-X64-go1.27.3-data-home" "family: go-quality strips two trailing hashes"
assert_eq "$(family_of "bun-vyrKTwhw5PEh6pGRz1Zgyle11uQ=")" "bun" "family: bun strips a base64 digest"
assert_eq "$(family_of "golangci-lint-v1-Linux-$h256a-2026-50")" "golangci-lint-v1-Linux" "family: calendar bucket and hash are volatile"
assert_eq "$(family_of "turbo-verificar-Linux-48153703473-1")" "turbo-verificar-Linux" "family: run id and attempt are volatile"
assert_eq "$(family_of "pnpm-verified-v1-Linux-X64-$h256a")" "pnpm-verified-v1-Linux-X64" "family: pnpm-verified stays distinct from pnpm-store"

FIXTURE=$TMP/fixture
BIN=$TMP/bin
mkdir -p "$FIXTURE" "$BIN"
cat >"$FIXTURE/caches.tsv" <<EOF
1	node-modules-v1-Linux-X64-node-v24.23.0-pnpm-11.28.6-$h256a	refs/heads/main	1000	2026-12-08T10:00:00Z
2	node-modules-v1-Linux-X64-node-v24.23.0-pnpm-11.28.6-$h256b	refs/heads/main	2000	2026-12-08T11:00:00Z
3	pnpm-store-v1-Linux-X64-$h256a	refs/heads/main	3000	2026-12-08T09:00:00Z
4	pnpm-store-v1-Linux-X64-$h256b	refs/heads/main	3100	2026-12-08T12:00:00Z
5	pnpm-verified-v1-Linux-X64-$h256c	refs/heads/main	100	2026-12-08T08:00:00Z
6	go-quality-v1-Linux-X64-go1.27.3-data-home-$h256a-$h256b	refs/heads/main	4000	2026-12-08T10:00:00Z
7	go-quality-v1-Linux-X64-go1.27.3-data-home-$h256c-$h256d	refs/heads/main	4100	2026-12-08T11:00:00Z
8	duckdb-v1-v1.1.3-Linux-X64-data-home	refs/heads/main	5000	2026-12-08T10:00:00Z
9	bun-vyrKTwhw5PEh6pGRz1Zgyle11uQ=	refs/heads/main	6000	2026-12-08T10:00:00Z
10	bun-vyrKTwhw5PEh6pGRz1Zgyle11uQ=	refs/heads/main	6100	2026-12-08T11:00:00Z
11	node-cache-Linux-x64-pnpm-$h256a	refs/pull/200/merge	7000	2026-12-08T10:00:00Z
12	node-cache-Linux-x64-pnpm-$h256b	refs/pull/201/merge	8000	2026-12-08T10:00:00Z
13	setup-go-Linux-x64-ubuntu24-go-1.27.4-$h256a	refs/heads/gone	9000	2026-12-08T10:00:00Z
14	setup-go-Linux-x64-ubuntu24-go-1.27.4-$h256b	refs/heads/feature	10000	2026-12-08T10:00:00Z
15	turbo-verificar-Linux-48153703473-1	refs/heads/main	100	2026-12-08T09:00:00Z
16	turbo-verificar-Linux-48153703474-1	refs/heads/main	110	2026-12-08T12:00:00Z
17	setup-go-Linux-x64-ubuntu24-go-1.27.4-$h256c	refs/heads/main	11000	2026-12-08T09:00:00Z
18	setup-go-Linux-x64-ubuntu24-go-1.27.4-$h256d	refs/heads/main	12000	2026-12-08T12:00:00Z
19	node-cache-Linux-x64-pnpm-$h256c	refs/heads/feature-closed	13000	2026-12-08T10:00:00Z
EOF

export FIXTURE FAKE_DELETES=$TMP/deletes
cat >"$BIN/gh" <<'SH_FAKE'
#!/usr/bin/env bash
set -euo pipefail
method=GET
endpoint=""
while (($#)); do
  case $1 in
    api) shift ;;
    --paginate) shift ;;
    --jq) shift 2 ;;
    --method|-X) method=$2; shift 2 ;;
    repos/*) endpoint=$1; shift ;;
    *) shift ;;
  esac
done
if [[ $method == DELETE ]]; then
  printf '%s\n' "${endpoint##*/}" >>"$FAKE_DELETES"
  exit 0
fi
case $endpoint in
  'repos/acme/repo/actions/caches?per_page=100') cat "$FIXTURE/caches.tsv" ;;
  'repos/acme/repo/branches?per_page=100') printf 'main\nfeature\nfeature-closed\n' ;;
  'repos/acme/repo/pulls?state=open&per_page=100') printf '201\n' ;;
  'repos/acme/repo') printf 'main\n' ;;
  'repos/acme/repo/pulls/200')
    if [[ ${FAKE_PR_REPO:-same} == fork ]]; then printf 'closed\tfeature-closed\tacme/fork\n'; else printf 'closed\tfeature-closed\tacme/repo\n'; fi ;;
  *) printf 'unexpected endpoint: %s\n' "$endpoint" >&2; exit 1 ;;
esac
SH_FAKE
chmod +x "$BIN/gh"

run_prune() { # <mode> <dry-run> [pr-number]
  env PATH="$BIN:$PATH" GITHUB_REPOSITORY=acme/repo GH_TOKEN=fake INPUT_MODE="$1" INPUT_DRY_RUN="$2" \
    INPUT_PR_NUMBER="${3:-}" INPUT_HEAD_BRANCH= GITHUB_STEP_SUMMARY="$TMP"/summary.md bash "$PRUNE" 2>&1
}

: >"$TMP/summary.md"
sweep_dry=$(run_prune sweep true)
for id in 1 3 6 9 11 13 15 17; do
  assert_contains "$sweep_dry" "would delete id=$id " "sweep dry-run selects stale/superseded cache $id"
done
for id in 2 4 5 7 8 10 12 14 16 18 19; do
  assert_not_contains "$sweep_dry" "would delete id=$id " "sweep dry-run keeps newest/live/open cache $id"
done
assert_not_contains "$sweep_dry" "deleting id=" "sweep dry-run does not delete"
if [[ ! -s $FAKE_DELETES ]]; then printf 'ok - sweep dry-run made no DELETE call\n'; else fail "sweep dry-run made a DELETE call"; fi
assert_contains "$(cat "$TMP/summary.md")" "### GitHub Actions cache prune" "sweep dry-run writes a job summary"

: >"$FAKE_DELETES"
sweep_real=$(run_prune sweep false)
deleted=$(sort -n "$FAKE_DELETES" | tr '\n' ' ')
assert_eq "$deleted" "1 3 6 9 11 13 15 17 " "sweep real deletes exactly stale/superseded ids"
assert_contains "$sweep_real" "deleted 8 entries" "sweep real reports its deletions"

: >"$FAKE_DELETES"
closed=$(run_prune pr-closed true 200)
assert_contains "$closed" 'would delete id=11 ' "pr-closed selects the pull/200/merge scope"
assert_contains "$closed" 'would delete id=19 ' "pr-closed selects the head branch scope"
assert_not_contains "$closed" 'would delete id=12 ' "pr-closed does not touch another pull request"
assert_not_contains "$closed" 'would delete id=1 ' "pr-closed does not sweep the default branch"

fork_closed=$(FAKE_PR_REPO=fork run_prune pr-closed true 200)
assert_contains "$fork_closed" 'would delete id=11 ' "fork pr-closed still selects the pull scope"
assert_not_contains "$fork_closed" 'would delete id=19 ' "fork pr-closed does not guess a same-named base branch"

if ((failures > 0)); then
  printf '%d prune test(s) failed\n' "$failures" >&2
  exit 1
fi
printf 'all prune tests passed\n'
