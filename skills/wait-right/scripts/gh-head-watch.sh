#!/bin/sh
set -eu

interval=30; grace=120; heartbeat=720; deadline=''; label=''; exit_on_terminal=0
repo=''; sha=''; contexts=''
while [ "$#" -gt 0 ]; do
  case $1 in
    --repo) repo=$2; shift 2 ;;
    --sha) sha=$2; shift 2 ;;
    --contexts) contexts=$2; shift 2 ;;
    --interval) interval=$2; shift 2 ;;
    --grace) grace=$2; shift 2 ;;
    --heartbeat) heartbeat=$2; shift 2 ;;
    --deadline) deadline=$2; shift 2 ;;
    --label) label=$2; shift 2 ;;
    --exit-on-terminal) exit_on_terminal=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
if [ -z "$repo" ] || [ -z "$sha" ] || [ -z "$contexts" ]; then
  echo "usage: gh-head-watch.sh --repo owner/name --sha full-sha --contexts a,b [options]" >&2
  exit 2
fi
command -v gh >/dev/null || { echo "gh is required" >&2; exit 2; }
owner=${repo%%/*}; name=${repo#*/}

query='query($owner: String!, $name: String!, $sha: GitObjectID!) {
  repository(owner: $owner, name: $name) { object(oid: $sha) { ... on Commit {
    statusCheckRollup { contexts(first: 100) { nodes { __typename
      ... on CheckRun { name status conclusion }
      ... on StatusContext { context state } } } } } } } }'
filter='[(.data.repository.object.statusCheckRollup.contexts.nodes // [])[]
  | if .__typename == "CheckRun"
    then {n: .name, s: (if .status == "COMPLETED" then (.conclusion | ascii_downcase) else "pending" end)}
    else {n: .context, s: (.state | ascii_downcase | if . == "expected" then "pending" else . end)}
    end]
  | group_by(.n)[]
  | "\(.[0].n)\t\(if any(.[]; .s == "pending") then "pending" else .[-1].s end)"'

tmp=$(mktemp -d "${TMPDIR:-/tmp}/gh-head-watch.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
printf '%s\n' "$contexts" | tr ',' '\n' > "$tmp/contexts"
start=$(date +%s); next_heartbeat=$((start + heartbeat)); failures=0; all_emitted=0

state_of() {
  awk -F '\t' -v ctx="$1" '$1 == ctx { print $2; found = 1 } END { if (!found) print "absent" }' \
    "$tmp/observed"
}

summary() {
  out=''; i=0
  while IFS= read -r ctx; do
    i=$((i + 1))
    out="$out${out:+ }$ctx=$(cat "$tmp/state.$i" 2>/dev/null || printf absent)"
  done < "$tmp/contexts"
  printf '%s' "$out"
}

while :; do
  now=$(date +%s); elapsed=$((now - start))
  if [ -n "$deadline" ] && [ "$elapsed" -ge "$deadline" ]; then
    printf 'TIMEOUT: %s %s\n' "${label:-$repo@$sha}" "$(summary)"
    exit 2
  fi
  if gh api graphql -f query="$query" -f owner="$owner" -f name="$name" -f sha="$sha" \
    --jq "$filter" > "$tmp/observed" 2> "$tmp/error"; then
    failures=0; all_terminal=1; i=0
    while IFS= read -r ctx; do
      i=$((i + 1)); state=$(state_of "$ctx")
      printf '%s\n' "$state" > "$tmp/state.$i"
      case $state in
        absent) all_terminal=0; [ "$elapsed" -ge "$grace" ] || continue ;;
        pending) all_terminal=0 ;;
      esac
      emitted=$(cat "$tmp/emitted.$i" 2>/dev/null || true)
      if [ "$state" != "$emitted" ]; then
        echo "$ctx=$state"
        printf '%s\n' "$state" > "$tmp/emitted.$i"
      fi
    done < "$tmp/contexts"
    if [ "$all_terminal" -eq 1 ] && [ "$all_emitted" -eq 0 ]; then
      echo "all-terminal: $(summary)"; all_emitted=1
      [ "$exit_on_terminal" -eq 0 ] || exit 0
    fi
  else
    failures=$((failures + 1))
    [ "$failures" -ne 3 ] || echo "poll-error: $failures consecutive: $(head -n 1 "$tmp/error")"
  fi
  now=$(date +%s)
  if [ "$now" -ge "$next_heartbeat" ]; then
    printf 'heartbeat %s %s\n' "$(date -u +%H:%M:%SZ)" "$(summary)"
    next_heartbeat=$((next_heartbeat + heartbeat))
  fi
  sleep "$interval"
done
