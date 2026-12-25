#!/usr/bin/env bash
# Tests for .github/helpdesk/reconcile.sh.
#
# A stubbed `gh` on PATH serves inline fixtures (built with jq, relative to the
# clock at test start) — no network, no GitHub, self-contained. Run from
# anywhere:
#
#   bash .github/helpdesk/tests/reconcile.test.sh
#
# It exercises the documented detection contract end to end: bot-review dedup
# (both bot logins, and that a `— review run failed` notice does NOT count),
# family-heading detection for every heading the contract names plus the
# remediation subset, verdict gating (settle, last-is-remediation, the
# terminal-ish prefilter, per-head verdict dedup, the head-freshness gate for
# a push after the latest family comment), the per-state attempt dedupe
# (pending / successful / failed / backoff / older attempts, PR- and
# mode-boundary titles, and both modes), the sweep-level skips (draft, same-repo conflict, window, bot author) and the
# fork `triage` promotional-screen routing (young forks only, conflicts included,
# never review/verdict, deduped by triage run title) plus `check --mode triage`, the dispatch cost
# bounds (per-sweep ceiling, rolling daily budget), the age gate including the
# ready_for_review transition, the `check` subcommand including `--pr`
# validation, and the step-summary table with its dispatch lead line and
# bound notes. The workflow guards at the end scan the paired mention filter
# and the temp-dir helpdesk surface, and both run-failure notice steps (one
# comment per thread, PATCHed in place) — HELPDESK_WORKFLOW re-points them for the
# RED demonstration).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
reconcile="$here/../reconcile.sh"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
STUB_BIN="$tmp/bin"
FIX="$tmp/fixtures"
mkdir -p "$STUB_BIN" "$FIX"

# --- the stubbed gh ---------------------------------------------------------

cat > "$STUB_BIN/gh" <<'STUB'
#!/usr/bin/env bash
# Stub `gh` for the reconcile tests: serve fixtures from $GH_STUB_DIR.
# Unknown shapes fail loudly so contract drift in reconcile.sh cannot pass
# silently against a stale stub.
set -euo pipefail
dir="${GH_STUB_DIR:?GH_STUB_DIR must be set}"
jq_filter=""
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --jq)
      jq_filter="$2"
      shift 2
      ;;
    *)
      args+=("$1")
      shift
      ;;
  esac
done
cmd="${args[0]:-}"
case "$cmd" in
  pr)
    case "${args[1]:-}" in
      list) cat "$dir/prs.json" ;;
      *)
        echo "stub gh: unsupported pr subcommand: ${args[*]}" >&2
        exit 1
        ;;
    esac
    ;;
  run)
    case "${args[1]:-}" in
      list) cat "$dir/runs.json" ;;
      *)
        echo "stub gh: unsupported run subcommand: ${args[*]}" >&2
        exit 1
        ;;
    esac
    ;;
  api)
    path="${args[1]:-}"
    case "$path" in
      */issues/*/comments)
        n="${path##*/issues/}"
        n="${n%%/*}"
        file="$dir/comments_$n.json"
        ;;
      */issues/*/timeline)
        n="${path##*/issues/}"
        n="${n%%/*}"
        file="$dir/timeline_$n.json"
        ;;
      */pulls/*)
        n="${path##*/pulls/}"
        file="$dir/pulls_$n.json"
        ;;
      *)
        echo "stub gh: unsupported api path: $path" >&2
        exit 1
        ;;
    esac
    [ -f "$file" ] || {
      echo "stub gh: missing fixture $file" >&2
      exit 1
    }
    if [ -n "$jq_filter" ]; then jq -r "$jq_filter" "$file"; else cat "$file"; fi
    ;;
  *)
    echo "stub gh: unsupported command: ${args[*]}" >&2
    exit 1
    ;;
esac
STUB
chmod +x "$STUB_BIN/gh"

export GH_REPO="example/repo"
export GH_STUB_DIR="$FIX"
export PATH="$STUB_BIN:$PATH"

# --- fixture builders -------------------------------------------------------

now="$(jq -n 'now | floor')"
# iso <seconds-ago> -> an ISO-8601 UTC timestamp, exactly as GitHub emits.
iso() { jq -rn --argjson now "$now" --argjson ago "$1" '($now - $ago) | todateiso8601'; }

reset() { rm -f "$FIX"/*.json; echo '[]' > "$FIX/prs.json"; echo '[]' > "$FIX/runs.json"; }

pr_add() {
  jq -n --argjson doc "$(cat "$FIX/prs.json")" --argjson obj "$1" '$doc + [$obj]' \
    > "$FIX/prs.json.tmp"
  mv "$FIX/prs.json.tmp" "$FIX/prs.json"
}

# pr_obj <number> <author-login> <author-is_bot> <draft> <mergeable> \
#        <created_ago_s> <updated_ago_s> [head-owner] [head-name]
# The author object is the real `gh pr list --json author` shape (login +
# is_bot; there is no `.type` — round-1 finding F2).
pr_obj() {
  jq -n \
    --argjson number "$1" --arg login "$2" --argjson is_bot "$3" \
    --argjson draft "$4" --arg mergeable "$5" \
    --arg created "$(iso "$6")" --arg updated "$(iso "$7")" \
    --arg owner "${8:-example}" --arg name "${9:-repo}" \
    '{number: $number, title: ("PR " + ($number | tostring)), isDraft: $draft,
      createdAt: $created, updatedAt: $updated,
      author: {login: $login, is_bot: $is_bot},
      headRepositoryOwner: {login: $owner}, headRepository: {name: $name},
      mergeable: $mergeable}'
}

# comment_obj <login> <body> <created_ago_s>
comment_obj() {
  jq -n --arg login "$1" --arg body "$2" --arg created "$(iso "$3")" \
    '{user: {login: $login}, body: $body, created_at: $created}'
}

# comments <pr> [json-object ...]
comments() {
  local n="$1"
  shift
  if [ $# -eq 0 ]; then
    echo '[]' > "$FIX/comments_$n.json"
    return 0
  fi
  printf '%s\n' "$@" | jq -s '.' > "$FIX/comments_$n.json"
}

# timeline <pr> [ready_ago_s]   (no argument = no ready_for_review events)
timeline() {
  if [ -z "${2:-}" ]; then
    echo '[]' > "$FIX/timeline_$1.json"
  else
    jq -n --arg t "$(iso "$2")" '[{event: "ready_for_review", created_at: $t}]' \
      > "$FIX/timeline_$1.json"
  fi
}

# timeline_push <pr> <ago_s> [committed|head_ref_force_pushed]
# A push event for the head-freshness gate. Fixtures mirror the live shapes:
# `committed` events carry no top-level timestamp (committer.date is the
# fallback), force-pushes carry created_at.
timeline_push() {
  jq -n --arg t "$(iso "$2")" --arg ev "${3:-committed}" \
    'if $ev == "committed"
     then [{event: $ev, committer: {date: $t}}]
     else [{event: $ev, created_at: $t}] end' > "$FIX/timeline_$1.json"
}

# pulls <pr> <head-sha>
pulls() { jq -n --arg sha "$2" '{head: {sha: $sha}}' > "$FIX/pulls_$1.json"; }

# pull_state <pr> <state> <draft:true|false> <user_type> — PR state shape for `check --mode triage`.
pull_state() {
  jq -n --arg state "$2" --arg draft "$3" --arg ut "$4"     '{state: $state, draft: ($draft == "true"), user: {type: $ut}, head: {sha: "1111111111111111111111111111111111111111"}}' \
    > "$FIX/pulls_$1.json"
}

# runs [run-object ...] — the dispatch-run list the attempt dedupe reads.
runs() {
  if [ $# -eq 0 ]; then
    echo '[]' > "$FIX/runs.json"
    return 0
  fi
  printf '%s\n' "$@" | jq -s '.' > "$FIX/runs.json"
}

# run_obj <display-title> <status> <conclusion> <created_ago_s>
# conclusion may be "" for a run that has not completed.
run_obj() {
  jq -n --arg title "$1" --arg status "$2" --arg conclusion "$3" --arg created "$(iso "$4")" \
    '{displayTitle: $title, status: $status, conclusion: $conclusion, createdAt: $created}'
}

# --- assertions -------------------------------------------------------------

total=0
fails=0
check() { # <desc> <expected> <actual>
  total=$((total + 1))
  if [ "$2" = "$3" ]; then
    printf 'PASS  %s\n' "$1"
  else
    printf 'FAIL  %s\n      expected: %s\n      actual:   %s\n' "$1" "$2" "$3"
    fails=$((fails + 1))
  fi
}
contains() { # <desc> <haystack> <needle>
  total=$((total + 1))
  case "$2" in
    *"$3"*) printf 'PASS  %s\n' "$1" ;;
    *)
      printf 'FAIL  %s\n      wanted substring: %s\n      actual: %s\n' "$1" "$3" "$2"
      fails=$((fails + 1))
      ;;
  esac
}
not_contains() { # <desc> <haystack> <needle-not-wanted>
  total=$((total + 1))
  case "$2" in
    *"$3"*)
      printf 'FAIL  %s\n      unwanted substring present: %s\n      actual: %s\n' "$1" "$3" "$2"
      fails=$((fails + 1))
      ;;
    *) printf 'PASS  %s\n' "$1" ;;
  esac
}

# Run `sweep` / `check`. A non-zero exit is a dead run, never "no actions
# emitted": report it as a sentinel no expectation can equal, so the affected
# case fails visibly instead of comparing equal to an empty expectation.
sweep_out() {
  local out
  if ! out="$(bash "$reconcile" sweep 2>/dev/null)"; then
    echo "FATAL: reconcile.sh sweep exited non-zero" >&2
    printf '%s' "FATAL_SWEEP_FAILED"
    return 0
  fi
  printf '%s' "$out"
}
check_out() {
  local out
  if ! out="$(bash "$reconcile" check --pr "$1" --mode "$2" 2>/dev/null)"; then
    echo "FATAL: reconcile.sh check exited non-zero" >&2
    printf '%s' "FATAL_CHECK_FAILED"
    return 0
  fi
  printf '%s' "$out"
}

# ---------------------------------------------------------------------------
# The review path: due, too young, ready-age, created-window.
# ---------------------------------------------------------------------------

reset
pr_add "$(pr_obj 101 alice false false MERGEABLE 2700 300)"
comments 101
timeline 101
check "sweep: a waited PR with no rounds and no bot review is due a review" \
  "review 101" "$(sweep_out)"

reset
pr_add "$(pr_obj 102 alice false false MERGEABLE 600 300)"
comments 102
check "sweep: younger than the review delay is not engaged" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 103 alice false false MERGEABLE 2700 300)"
comments 103
timeline 103 1200
check "sweep: created long ago but marked ready 20m ago is not engaged yet" \
  "" "$(sweep_out)"

reset
pr_add "$(pr_obj 104 alice false false MERGEABLE 2700 300)"
comments 104
timeline 104 2400
check "sweep: ready_for_review 40m ago engages (the wait counts from the transition)" \
  "review 104" "$(sweep_out)"

reset
pr_add "$(pr_obj 134 alice false false MERGEABLE 691200 300)"
comments 134
timeline 134 3600
check "sweep: PRs created beyond the window are skipped regardless of ready age" \
  "" "$(sweep_out)"

# ---------------------------------------------------------------------------
# Bot-review dedup.
# ---------------------------------------------------------------------------

reset
pr_add "$(pr_obj 105 alice false false MERGEABLE 2700 300)"
comments 105 "$(comment_obj 'sir-knight-lop-the-second[bot]' \
  $'### Sir Knight Lop the Second — review \n\n**Verdict:** ✅ all requirements met' 1800)"
check "sweep: a bot review (app login, trailing space) dedups the review" \
  "" "$(sweep_out)"

reset
pr_add "$(pr_obj 106 alice false false MERGEABLE 2700 300)"
comments 106 "$(comment_obj 'github-actions[bot]' \
  $'### Aida — review\n\nlegacy heading' 1800)"
check "sweep: the legacy Aida heading counts as a bot review" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 107 alice false false MERGEABLE 2700 300)"
comments 107 "$(comment_obj 'sir-knight-lop-the-second[bot]' \
  $'### Sir Knight Lop the Second — review run failed\n\nbot side failed' 1800)"
timeline 107
check "sweep: a '— review run failed' notice is NOT a bot review" "review 107" "$(sweep_out)"

# ---------------------------------------------------------------------------
# Family detection → verdict.
# ---------------------------------------------------------------------------

reset
for spec in \
  "111|Agent review — round 1|no blocker finding; approved for merge" \
  "112|QA report — round 1|all pass on the matrix" \
  "113|Design review — round 2|approved; D-1 fixed" \
  "114|UX review — round 1|LGTM" \
  "115|Gates + local evidence|all pass"; do
  n="${spec%%|*}"
  rest="${spec#*|}"
  heading="${rest%%|*}"
  text="${rest#*|}"
  pr_add "$(pr_obj "$n" alice false false MERGEABLE 7200 300)"
  comments "$n" "$(comment_obj alice $'### '"$heading"$'\n\n'"$text" 1200)"
  pulls "$n" "1111111111111111111111111111111111111111"
  timeline "$n"
done
check "sweep: every family heading the contract names yields a settled verdict" \
  "verdict 111
verdict 112
verdict 113
verdict 114
verdict 115" "$(sweep_out)"

reset
pr_add "$(pr_obj 120 alice false false MERGEABLE 7200 300)"
comments 120 \
  "$(comment_obj alice $'### Agent review — round 1\n\nblocker: x' 2400)" \
  "$(comment_obj bob $'### Agent review remediation — round 1\n\nfixed in abc123, no blockers left' 1200)"
pulls 120 "1111111111111111111111111111111111111111"
check "sweep: a thread whose latest family comment is a remediation is not terminal" \
  "" "$(sweep_out)"

reset
pr_add "$(pr_obj 121 alice false false MERGEABLE 7200 300)"
comments 121 "$(comment_obj alice $'### Agent review — round 2\n\nno blocker, approved' 300)"
pulls 121 "1111111111111111111111111111111111111111"
check "sweep: a still-settling thread is not engaged" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 122 alice false false MERGEABLE 7200 300)"
comments 122 "$(comment_obj alice $'### Agent review — round 2\n\nhere is a summary of what I looked at' 1200)"
pulls 122 "1111111111111111111111111111111111111111"
check "sweep: a round with no terminal-ish signal is not engaged" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 123 alice false false MERGEABLE 7200 300)"
comments 123 \
  "$(comment_obj alice $'### Agent review — round 3\n\nno blocker; rounds clean' 1200)" \
  "$(comment_obj 'sir-knight-lop-the-second[bot]' \
    $'### Sir Knight Lop the Second — verdict\n**Head:** 1111111111111111111111111111111111111111\n\n**Requirements:** ✅ all met' 600)"
pulls 123 "1111111111111111111111111111111111111111"
check "sweep: a verdict for the current head dedups" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 124 alice false false MERGEABLE 7200 300)"
comments 124 \
  "$(comment_obj alice $'### Agent review — round 3\n\nno blocker; rounds clean' 1200)" \
  "$(comment_obj 'sir-knight-lop-the-second[bot]' \
    $'### Sir Knight Lop the Second — verdict\n**Head:** 2222222222222222222222222222222222222222\n\n**Requirements:** ❌ additional requirements needed' 600)"
pulls 124 "1111111111111111111111111111111111111111"
timeline_push 124 2400
check "sweep: a verdict for an older head does not dedup a moved head" \
  "verdict 124" "$(sweep_out)"

# ---------------------------------------------------------------------------
# F1(a): the head-freshness gate — a push after the latest review-family
# comment means the rounds predate the head, so the verdict waits.
# ---------------------------------------------------------------------------

reset
pr_add "$(pr_obj 160 alice false false MERGEABLE 7200 300)"
comments 160 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker; rounds clean' 1200)"
pulls 160 "1111111111111111111111111111111111111111"
timeline_push 160 300
err="$tmp/err-stale.txt"
out="$(bash "$reconcile" sweep 2>"$err")"
check "sweep: a push after the latest review-family comment defers the verdict" "" "$out"
contains "sweep: the stale skip says the rounds predate the head" \
  "$(cat "$err")" "rounds predate the head"

reset
pr_add "$(pr_obj 161 alice false false MERGEABLE 7200 300)"
comments 161 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker; rounds clean' 1200)"
pulls 161 "1111111111111111111111111111111111111111"
timeline_push 161 600 head_ref_force_pushed
check "sweep: a force-push after the latest review-family comment also defers" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 162 alice false false MERGEABLE 7200 300)"
comments 162 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker; rounds clean' 1200)"
pulls 162 "1111111111111111111111111111111111111111"
# no timeline fixture for 162: the stub fails loudly and the gate must fail
# OPEN — an unresolvable push lookup must never wedge the verdict path.
check "sweep: an unresolvable push timeline does not block the verdict" \
  "verdict 162" "$(sweep_out)"

# ---------------------------------------------------------------------------
# F1(c): the per-state attempt dedupe — a pending or successful attempt newer
# than the latest family comment already judged this state.
# ---------------------------------------------------------------------------

reset
pr_add "$(pr_obj 165 alice false false MERGEABLE 7200 300)"
comments 165 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker; rounds clean' 1200)"
pulls 165 "1111111111111111111111111111111111111111"
timeline 165
runs "$(run_obj 'Sir Knight Lop the Second — verdict PR #165 (sweep)' in_progress '' 300)"
err="$tmp/err-attempt.txt"
out="$(bash "$reconcile" sweep 2>"$err")"
check "sweep: a pending attempt for this state blocks a re-dispatch" "" "$out"
contains "sweep: the attempt skip names the attempt" "$(cat "$err")" "attempt for this exact state"

reset
pr_add "$(pr_obj 165 alice false false MERGEABLE 7200 300)"
comments 165 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker; rounds clean' 1200)"
pulls 165 "1111111111111111111111111111111111111111"
timeline 165
runs "$(run_obj 'Sir Knight Lop the Second — verdict PR #165' completed success 300)"
check "sweep: a successful attempt newer than the latest round blocks (mention shape too)" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 165 alice false false MERGEABLE 7200 300)"
comments 165 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker; rounds clean' 4000)"
pulls 165 "1111111111111111111111111111111111111111"
timeline 165
runs "$(run_obj 'Sir Knight Lop the Second — verdict PR #165 (sweep)' completed failure 300)"
err="$tmp/err-verdict-backoff.txt"
out="$(FAILED_ATTEMPT_BACKOFF_MINUTES=1440 bash "$reconcile" sweep 2>"$err")"
check "sweep: a young failed attempt backs off instead of retrying" "" "$out"
contains "sweep: the backoff note names the recent failure" \
  "$(cat "$err")" "a recent verdict attempt failed"
contains "sweep: the backoff note names the retry condition" \
  "$(cat "$err")" "retrying after it ages"

reset
pr_add "$(pr_obj 165 alice false false MERGEABLE 7200 300)"
comments 165 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker; rounds clean' 4000)"
pulls 165 "1111111111111111111111111111111111111111"
timeline 165
runs "$(run_obj 'Sir Knight Lop the Second — verdict PR #165 (sweep)' completed failure 2400)"
check "sweep: a failed attempt past the backoff window retries (the retry path)" \
  "verdict 165" "$(FAILED_ATTEMPT_BACKOFF_MINUTES=5 bash "$reconcile" sweep)"

reset
pr_add "$(pr_obj 165 alice false false MERGEABLE 7200 300)"
comments 165 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker; rounds clean' 1200)"
pulls 165 "1111111111111111111111111111111111111111"
timeline 165
runs "$(run_obj 'Sir Knight Lop the Second — verdict PR #165 (sweep)' completed success 3000)"
check "sweep: an attempt older than the latest round does not block (state moved on)" \
  "verdict 165" "$(sweep_out)"

reset
pr_add "$(pr_obj 165 alice false false MERGEABLE 7200 300)"
comments 165 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker; rounds clean' 1200)"
pulls 165 "1111111111111111111111111111111111111111"
timeline 165
runs "$(run_obj 'Sir Knight Lop the Second — verdict PR #1651 (sweep)' completed success 300)"
check "sweep: an attempt for another PR does not block (#165 vs #1651 boundary)" \
  "verdict 165" "$(sweep_out)"

reset
pr_add "$(pr_obj 165 alice false false MERGEABLE 7200 300)"
comments 165 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker; rounds clean' 1200)"
pulls 165 "1111111111111111111111111111111111111111"
timeline 165
runs "$(run_obj 'Sir Knight Lop the Second — review PR #165 (sweep)' completed success 300)"
check "sweep: a review attempt does not block the verdict" "verdict 165" "$(sweep_out)"

# ---------------------------------------------------------------------------
# Cost bounds (2026-09-27): review attempts use the same per-state dedupe as
# verdicts; a young failure backs off before the retry; a sweep has a
# dispatch ceiling and a rolling daily budget. Each case is paired with its
# negative variant (an aged failure DOES retry; being under a bound does not
# hold dispatch back), so the discrimination is visible case by case. The
# backoff cases pin FAILED_ATTEMPT_BACKOFF_MINUTES so a slow machine (fixture
# timestamps are relative to test start) cannot flip them.
# ---------------------------------------------------------------------------

reset
pr_add "$(pr_obj 170 alice false false MERGEABLE 2700 300)"
comments 170
timeline 170
runs "$(run_obj 'Sir Knight Lop the Second — review PR #170 (sweep)' in_progress '' 300)"
err="$tmp/err-review-attempt.txt"
out="$(bash "$reconcile" sweep 2>"$err")"
check "sweep: a pending review attempt blocks a re-dispatch" "" "$out"
contains "sweep: the review-attempt skip names the attempt" \
  "$(cat "$err")" "a review attempt for this exact state is already on record"

reset
pr_add "$(pr_obj 170 alice false false MERGEABLE 2700 300)"
comments 170
timeline 170
runs "$(run_obj 'Sir Knight Lop the Second — review PR #170' completed success 300)"
check "sweep: a successful review attempt (mention shape) blocks a re-dispatch" \
  "" "$(sweep_out)"

reset
pr_add "$(pr_obj 170 alice false false MERGEABLE 2700 300)"
comments 170
timeline 170
runs "$(run_obj 'Sir Knight Lop the Second — review PR #170 (sweep)' completed failure 300)"
err="$tmp/err-review-backoff.txt"
out="$(FAILED_ATTEMPT_BACKOFF_MINUTES=1440 bash "$reconcile" sweep 2>"$err")"
check "sweep: a young failed review attempt backs off" "" "$out"
contains "sweep: the review backoff note names the recent failure" \
  "$(cat "$err")" "a recent review attempt failed"
contains "sweep: the review backoff note names the retry condition" \
  "$(cat "$err")" "retrying after it ages"

reset
pr_add "$(pr_obj 170 alice false false MERGEABLE 2700 300)"
comments 170
timeline 170
runs "$(run_obj 'Sir Knight Lop the Second — review PR #170 (sweep)' completed failure 600)"
check "sweep: a failed review attempt past the backoff window retries" \
  "review 170" "$(FAILED_ATTEMPT_BACKOFF_MINUTES=5 bash "$reconcile" sweep)"

reset
pr_add "$(pr_obj 170 alice false false MERGEABLE 2700 300)"
comments 170
timeline 170
runs "$(run_obj 'Sir Knight Lop the Second — review PR #1701 (sweep)' in_progress '' 300)"
check "sweep: a review attempt for another PR does not block (#170 vs #1701)" \
  "review 170" "$(sweep_out)"

reset
pr_add "$(pr_obj 170 alice false false MERGEABLE 2700 300)"
comments 170
timeline 170
runs "$(run_obj 'Sir Knight Lop the Second — verdict PR #170 (sweep)' in_progress '' 300)"
check "sweep: a verdict attempt does not block the review" "review 170" "$(sweep_out)"

# The dispatch bounds: the per-sweep ceiling keeps the OLDEST by updatedAt and
# notes the rest; the rolling daily budget holds everything at/over the cap.
reset
pr_add "$(pr_obj 301 alice false false MERGEABLE 2700 300)"
pr_add "$(pr_obj 302 alice false false MERGEABLE 2700 600)"
pr_add "$(pr_obj 303 alice false false MERGEABLE 2700 900)"
comments 301
comments 302
comments 303
timeline 301
timeline 302
timeline 303
err="$tmp/err-ceiling.txt"
out="$(SWEEP_MAX_DISPATCH=2 bash "$reconcile" sweep 2>"$err")"
check "sweep: the per-sweep ceiling dispatches the OLDEST first" \
  "review 303
review 302" "$out"
contains "sweep: the ceiling note counts what rides the next sweep" \
  "$(cat "$err")" "1 more due; they ride the next sweep"

reset
pr_add "$(pr_obj 301 alice false false MERGEABLE 2700 300)"
pr_add "$(pr_obj 302 alice false false MERGEABLE 2700 600)"
comments 301
comments 302
timeline 301
timeline 302
err="$tmp/err-ceiling-none.txt"
out="$(SWEEP_MAX_DISPATCH=2 bash "$reconcile" sweep 2>"$err")"
check "sweep: exactly at the ceiling dispatches all (no note)" \
  "review 301
review 302" "$out"
not_contains "sweep: no ceiling note when nothing rides over" \
  "$(cat "$err")" "more due"

reset
pr_add "$(pr_obj 210 alice false false MERGEABLE 2700 300)"
comments 210
timeline 210
runs "$(run_obj 'Sir Knight Lop the Second — review PR #900 (sweep)' completed success 600)" \
     "$(run_obj 'Sir Knight Lop the Second — verdict PR #900 (sweep)' in_progress '' 300)"
summary4="$tmp/summary4.md"
rm -f "$summary4"
err="$tmp/err-daily-cap.txt"
out="$(DAILY_ENGAGEMENT_CAP=2 GITHUB_STEP_SUMMARY="$summary4" bash "$reconcile" sweep 2>"$err")"
check "sweep: the daily budget holds dispatch at the cap" "" "$out"
contains "sweep: the cap note names the count and the cap" \
  "$(cat "$err")" "daily engagement budget reached (2/2); due engagements resume after the window rolls"
contains "summary: the cap note lands in the step summary" \
  "$(cat "$summary4")" "daily engagement budget reached (2/2)"

reset
pr_add "$(pr_obj 210 alice false false MERGEABLE 2700 300)"
comments 210
timeline 210
runs "$(run_obj 'Sir Knight Lop the Second — review PR #900 (sweep)' completed success 600)"
check "sweep: one attempt under the cap does not hold dispatch back" \
  "review 210" "$(DAILY_ENGAGEMENT_CAP=2 bash "$reconcile" sweep)"

reset
pr_add "$(pr_obj 210 alice false false MERGEABLE 2700 300)"
comments 210
timeline 210
runs "$(run_obj 'Sir Knight Lop the Second — review PR #900' completed success 600)"
check "sweep: mention-shape attempts do not spend the daily budget" \
  "review 210" "$(DAILY_ENGAGEMENT_CAP=1 bash "$reconcile" sweep)"

reset
pr_add "$(pr_obj 210 alice false false MERGEABLE 2700 300)"
comments 210
timeline 210
runs "$(run_obj 'Sir Knight Lop the Second — review PR #900 (sweep)' completed success 90000)"
check "sweep: attempts older than the rolling 24h do not count" \
  "review 210" "$(DAILY_ENGAGEMENT_CAP=1 bash "$reconcile" sweep)"

# Fail-open: a run list that gh serves with rc 0 but jq cannot parse must not
# abort the sweep — the attempt lookup and the daily-cap lookup mask their
# failures, the jq error stays a stderr note, and the due dispatch still goes
# out. (The run-list twin of the push-timeline failure case above.)
reset
pr_add "$(pr_obj 175 alice false false MERGEABLE 2700 300)"
comments 175
timeline 175
printf '{not json' > "$FIX/runs.json"
err="$tmp/err-malformed-runs.txt"
rc=0
out="$(bash "$reconcile" sweep 2>"$err")" || rc=$?
check "sweep: a malformed run list does not abort the sweep (rc 0)" "0" "$rc"
check "sweep: the due review still dispatches despite the malformed run list" \
  "review 175" "$out"
contains "sweep: the run-list lookup failure stays a stderr note" \
  "$(cat "$err")" "jq:"

# ---------------------------------------------------------------------------
# Sweep-level skips.
# ---------------------------------------------------------------------------

reset
pr_add "$(pr_obj 130 alice false true MERGEABLE 2700 300)"
check "sweep: drafts are skipped" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 135 dependabot true false MERGEABLE 2700 300)"
check "sweep: bot-authored PRs are skipped (author.is_bot)" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 136 'dependabot[bot]' false false MERGEABLE 2700 300)"
check "sweep: the [bot] login suffix still protects (belt-and-braces)" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 131 alice false false MERGEABLE 2700 300 somebody else)"
check "sweep: a young fork PR gets triage (never review/verdict)" "triage 131" "$(sweep_out)"

reset
pr_add "$(pr_obj 132 alice false false CONFLICTING 2700 300)"
check "sweep: conflicting same-repo PRs are skipped for review/verdict" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 133 alice false false MERGEABLE 2700000 691200)"
check "sweep: PRs not updated within the window are skipped" "" "$(sweep_out)"

# ---------------------------------------------------------------------------
# The `check` subcommand.
# ---------------------------------------------------------------------------

reset
comments 141
check "check: review engages when nothing exists yet" "engage" "$(check_out 141 review)"

reset
comments 141 "$(comment_obj 'sir-knight-lop-the-second[bot]' \
  $'### Sir Knight Lop the Second — review\n\nposted' 600)"
check "check: review skips when a bot review already exists" \
  "skip a bot review comment already exists" "$(check_out 141 review)"

reset
comments 141
check "check: verdict skips without review-family activity" \
  "skip no review-family activity" "$(check_out 141 verdict)"

reset
comments 141 \
  "$(comment_obj alice $'### Agent review — round 1\n\nno blocker' 1200)" \
  "$(comment_obj 'github-actions[bot]' \
    $'### Sir Knight Lop the Second — verdict\n**Head:** 1111111111111111111111111111111111111111' 600)"
pulls 141 "1111111111111111111111111111111111111111"
check "check: verdict skips when a verdict exists for the current head" \
  "skip a verdict already exists for the current head" "$(check_out 141 verdict)"

reset
comments 141 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker' 1200)"
pulls 141 "1111111111111111111111111111111111111111"
check "check: verdict engages when rounds exist and no verdict does" \
  "engage" "$(check_out 141 verdict)"

reset
comments 143 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker' 1200)"
pulls 143 "1111111111111111111111111111111111111111"
timeline_push 143 300
check "check: verdict skips when a push landed after the latest round" \
  "skip rounds predate the head (a push landed after the latest review-family comment)" "$(check_out 143 verdict)"

reset
comments 144 "$(comment_obj alice $'### Agent review — round 1\n\nno blocker' 1200)"
pulls 144 "1111111111111111111111111111111111111111"
# Two push shapes in one fixture — an older force-push and a newer committed
# event: the gate must read the max and see the latest push predates the
# round (committer.date fallback + created_at both exercised).
jq -n --arg old "$(iso 5000)" --arg new "$(iso 2400)" \
  '[{event: "head_ref_force_pushed", created_at: $old}, {event: "committed", committer: {date: $new}}]' \
  > "$FIX/timeline_144.json"
check "check: verdict engages when the latest push predates the round" \
  "engage" "$(check_out 144 verdict)"

set +e
out="$(bash "$reconcile" check --pr abc --mode review 2>&1)"
rc=$?
set -e
check "check: a non-numeric --pr fails with rc 2" "2" "$rc"
contains "check: the failure message names the value" "$out" "positive integer"

# ---------------------------------------------------------------------------
# Promotional `triage` of young fork PRs (sweep + check).
# ---------------------------------------------------------------------------

reset
pr_add "$(pr_obj 401 alice false false MERGEABLE 3600 300 somebody else)"
check "sweep: young non-draft non-bot fork PR emits triage, not review/verdict" \
  "triage 401" "$(sweep_out)"

reset
pr_add "$(pr_obj 402 alice false false CONFLICTING 3600 300 somebody else)"
check "sweep: merge-conflicting young fork PR still gets triage (no merge ref needed)" \
  "triage 402" "$(sweep_out)"

reset
pr_add "$(pr_obj 403 alice false false MERGEABLE 3600 300 somebody else)"
comments 403 "$(comment_obj bob $'### Agent review — round 1\n\napproved, clean' 1200)"
check "sweep: fork PR with review rounds gets triage and NEVER verdict/review" \
  "triage 403" "$(sweep_out)"

reset
pr_add "$(pr_obj 404 alice false true MERGEABLE 3600 300 somebody else)"
check "sweep: draft fork PR is skipped without triage" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 405 dependabot true false MERGEABLE 3600 300 somebody else)"
check "sweep: bot-author fork PR (author.is_bot) is skipped without triage" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 406 'renovate[bot]' false false MERGEABLE 3600 300 somebody else)"
check "sweep: [bot]-login fork PR is skipped without triage" "" "$(sweep_out)"

reset
pr_add "$(pr_obj 407 alice false false MERGEABLE 691200 300 somebody else)"
summary_f="$tmp/summary-fork-old.md"
rm -f "$summary_f"
err="$tmp/err-fork-old.txt"
out="$(GITHUB_STEP_SUMMARY="$summary_f" bash "$reconcile" sweep 2>"$err")"
check "sweep: fork older than WINDOW_DAYS since createdAt emits nothing" "" "$out"
contains "sweep: old fork skip names the promotional-screen window and head" \
  "$(cat "$summary_f")" "| #407 | skip | fork (head somebody/else); outside the 7-day promotional-screen window |"

reset
pr_add "$(pr_obj 407 alice false false MERGEABLE 691200 300 somebody else)"
runs "$(run_obj 'Sir Knight Lop the Second — triage PR #407 (sweep)' completed failure 60)"
err="$tmp/err-fork-old-failed.txt"
out="$(bash "$reconcile" sweep 2>"$err")"
check "sweep: failed screen does NOT bypass the fork createdAt window (forks never fall through)" \
  "" "$out"
not_contains "sweep: no review/verdict leaks from a failed fork triage attempt" "$out" "review"
not_contains "sweep: no verdict leaks from a failed fork triage attempt" "$out" "verdict"

# Same-repo PRs never get `triage` from the sweep (even young and unreviewed).
reset
pr_add "$(pr_obj 408 alice false false MERGEABLE 600 300)"
comments 408
timeline 408
out="$(sweep_out)"
check "sweep: young same-repo PR emits nothing (never triage)" "" "$out"

# Attempt dedupe for `triage` on a young fork (by run title, per (PR, mode)).
reset
pr_add "$(pr_obj 410 alice false false MERGEABLE 3600 300 somebody else)"
runs "$(run_obj 'Sir Knight Lop the Second — triage PR #410 (sweep)' in_progress '' 300)"
err="$tmp/err-triage-pending.txt"
out="$(bash "$reconcile" sweep 2>"$err")"
check "sweep: pending triage attempt dedups (nothing emitted)" "" "$out"
contains "sweep: pending triage skip names the attempt and promotional screen" \
  "$(cat "$err")" "fork: a triage attempt for this exact state is already on record (promotional screen)"

reset
pr_add "$(pr_obj 411 alice false false MERGEABLE 3600 300 somebody else)"
runs "$(run_obj 'Sir Knight Lop the Second — triage PR #411 (sweep)' completed success 600)"
check "sweep: successful triage attempt (non-closing screen posts no comment) dedups" \
  "" "$(sweep_out)"

reset
pr_add "$(pr_obj 412 alice false false MERGEABLE 3600 300 somebody else)"
runs "$(run_obj 'Sir Knight Lop the Second — triage PR #412' completed success 600)"
check "sweep: successful manual-mode triage title (no (sweep) suffix) also dedups" \
  "" "$(sweep_out)"

reset
pr_add "$(pr_obj 413 alice false false MERGEABLE 3600 300 somebody else)"
runs "$(run_obj 'Sir Knight Lop the Second — triage issue #413' completed success 600)"
check "sweep: issue-triage run title does NOT dedupe PR triage for the same number" \
  "triage 413" "$(sweep_out)"

reset
pr_add "$(pr_obj 414 alice false false MERGEABLE 3600 300 somebody else)"
runs "$(run_obj 'Sir Knight Lop the Second — review PR #414 (sweep)' in_progress '' 300)" \
     "$(run_obj 'Sir Knight Lop the Second — verdict PR #414' completed success 300)"
check "sweep: review/verdict attempts do not block promotional triage (mode-bound)" \
  "triage 414" "$(sweep_out)"

reset
pr_add "$(pr_obj 415 alice false false MERGEABLE 3600 300 somebody else)"
runs "$(run_obj 'Sir Knight Lop the Second — triage PR #415 (sweep)' completed failure 300)"
err="$tmp/err-triage-backoff.txt"
out="$(bash "$reconcile" sweep 2>"$err")"
check "sweep: young failed triage attempt backs off (nothing emitted)" "" "$out"
contains "sweep: triage backoff reason names the failure and promotional screen" \
  "$(cat "$err")" "fork: a recent triage attempt failed "

reset
pr_add "$(pr_obj 416 alice false false MERGEABLE 3600 300 somebody else)"
runs "$(run_obj 'Sir Knight Lop the Second — triage PR #416 (sweep)' completed failure 7200)"
check "sweep: failed triage attempt past backoff window retries" \
  "triage 416" "$(sweep_out)"

reset
pr_add "$(pr_obj 417 alice false false MERGEABLE 3600 100 somebody else)"
pr_add "$(pr_obj 418 alice false false MERGEABLE 3600 200 somebody else)"
check "sweep: SWEEP_MAX_DISPATCH bounds promotional triage dispatches" \
  "triage 418" "$(SWEEP_MAX_DISPATCH=1 bash "$reconcile" sweep 2>/dev/null)"

# `check --mode triage`: open non-draft non-bot PR engages (forks welcome);
# closed / draft / bot / failed lookup skip; invalid --pr and --mode rejected.
reset
pull_state 420 open false User
check "check triage: open non-draft human PR engages (no comment fixture needed)" \
  "engage" "$(check_out 420 triage)"

reset
pull_state 420 closed false User
check "check triage: closed PR skips" "skip PR is not open" "$(check_out 420 triage)"

reset
pull_state 420 open true User
check "check triage: draft PR skips" "skip PR is a draft" "$(check_out 420 triage)"

reset
pull_state 420 open false Bot
check "check triage: Bot author skips" "skip bot author" "$(check_out 420 triage)"

reset
# No pulls_420.json fixture: stubbed gh exits 1 -> fail-closed skip.
check "check triage: failed PR API lookup skips (could not verify PR state)" \
  "skip could not verify PR state" "$(check_out 420 triage)"

reset
pull_state 420 merged false User
check "check triage: non-open state (merged/closed) skips" \
  "skip PR is not open" "$(check_out 420 triage)"

set +e
out="$(bash "$reconcile" check --pr abc --mode triage 2>&1)"
rc=$?
set -e
check "check triage: non-numeric --pr rejected with rc 2" "2" "$rc"
contains "check triage: non-numeric --pr names positive integer requirement" "$out" "positive integer"

set +e
out="$(bash "$reconcile" check --pr 0 --mode triage 2>&1)"
rc=$?
set -e
check "check triage: zero --pr rejected with rc 2" "2" "$rc"

set +e
comments 420
out="$(bash "$reconcile" check --pr 420 --mode bogus 2>&1)"
rc=$?
set -e
check "check: unknown --mode rejected with rc 2" "2" "$rc"
contains "check: unknown --mode error lists review|verdict|triage" "$out" "review|verdict|triage"

# ---------------------------------------------------------------------------
# Step summary + stderr detail; empty list.
# ---------------------------------------------------------------------------

reset
pr_add "$(pr_obj 151 alice false false MERGEABLE 2700 300)"
pr_add "$(pr_obj 152 alice false true MERGEABLE 2700 300)"
comments 151
timeline 151
summary="$tmp/summary.md"
rm -f "$summary"
if ! out="$(GITHUB_STEP_SUMMARY="$summary" bash "$reconcile" sweep 2>"$tmp/err.txt")"; then
  echo "FATAL: summary-case sweep exited non-zero" >&2
  exit 1
fi
check "summary case: the review is still the only thing on stdout" "review 151" "$out"
contains "summary: the table carries the action row" "$(cat "$summary")" "| #151 | review |"
contains "summary: the table carries the skip row" "$(cat "$summary")" "| #152 | skip |"
contains "stderr: the skip reason names the draft" "$(cat "$tmp/err.txt")" "draft"
contains "summary: the lead line names the dispatched engagement" \
  "$(cat "$summary")" "Dispatched: review #151"

reset
pr_add "$(pr_obj 153 alice false true MERGEABLE 2700 300)"
comments 153
summary2="$tmp/summary2.md"
rm -f "$summary2"
if ! out="$(GITHUB_STEP_SUMMARY="$summary2" bash "$reconcile" sweep 2>/dev/null)"; then
  echo "FATAL: nothing-due summary-case sweep exited non-zero" >&2
  exit 1
fi
check "summary case: nothing due still prints nothing on stdout" "" "$out"
contains "summary: the lead line says nothing is due" "$(cat "$summary2")" "Dispatched: nothing"

reset
set +e
out="$(bash "$reconcile" sweep 2>/dev/null)"
rc=$?
set -e
check "empty list: rc is 0" "0" "$rc"
check "empty list: no output" "" "$out"

# ---------------------------------------------------------------------------
# The workflow guard: the deployment switch must stay wired.
# ---------------------------------------------------------------------------
# WHY: reconcile.sh's tests cannot see the workflow file, and on 2026-09-27 the
# `reconcile` job's "Check the provider key" step read `${RADIENT_API_KEY:-}`
# with no mapping anywhere in its scope — so every scheduled sweep took the
# disabled-with-a-warning path and the engine was inert while the secret WAS
# configured (lo run 36322977510 / ui run 36322896985). This scan is the guard
# for that class: a step that reads the key, with nothing mapping
# `secrets.RADIENT_API_KEY` into its environment.
#
# CONTRACT: for every step whose block reads RADIENT_API_KEY, a
# `secrets.RADIENT_API_KEY` mapping must be in scope — on the step itself or on
# its job — via an `env:` block. Prints `OK`, or one `FAIL: …` line per
# problem; no network, no `gh`.
#
# HELPDESK_WORKFLOW=<path> overrides the scanned file (default: this repo's
# `.github/workflows/helpdesk.yml`). That is how the guard is demonstrated RED:
# point it at a copy of the pre-fix YAML (or one with the mapping stripped) and
# the run must report a FAIL and exit non-zero.
#
# LIMITS — it is an indentation-based scan of the workflow's committed style,
# not a YAML parser. It understands: indent-2 jobs; indent-6 `- ` steps; an
# `env:` mapping of the exact scalar
# `RADIENT_API_KEY: ${{ secrets.RADIENT_API_KEY }}` (spacing/quotes tolerated)
# at indent 6 under a job `env:` or indent 10 under a step `env:`; and reads
# written as `$RADIENT_API_KEY` / `${RADIENT_API_KEY…}` anywhere in the step
# block. It can NOT see flow-style maps (`env: {RADIENT_API_KEY: …}`), folded
# (`>-`) values, a mapping moved under `defaults:`, re-indented files, or
# reads written without a `$`; a reformat must teach the scan the new shape.
# It errs strict, never silent: an action-input (`with:`) mapping is not env
# scope, a `$RADIENT_API_KEY` mentioned in a step comment counts as a read,
# and a file where no step reads the key at all is reported as vacuous — a
# guard that matches nothing must not pass.
workflow_file="${HELPDESK_WORKFLOW:-$here/../../workflows/helpdesk.yml}"

# The scan itself, from a heredoc so its quoting is exact. See the limits above.
cat > "$tmp/workflow-key-scope.awk" <<'AWK'
BEGIN {
  injobs = 0          # inside the `jobs:` section?
  have_job = 0; job = ""
  jobmap = 0          # job env maps the secret (indent-6 line under an `env:`)
  job_env_open = 0
  si = 0              # steps in the current job
  step_env_open = 0
  nreaders = 0; nproblems = 0
}

function flush_job(   i, nm) {
  if (!have_job) return
  for (i = 1; i <= si; i++) {
    if (sread[i]) {
      nreaders++
      if (!jobmap && !smap[i]) {
        nm = (sname[i] == "") ? "(unnamed step)" : sname[i]
        printf "FAIL: job '%s': step '%s' reads RADIENT_API_KEY but no secrets.RADIENT_API_KEY mapping is in scope (step or job env)\n", job, nm
        nproblems++
      }
    }
  }
  si = 0; jobmap = 0; job_env_open = 0; step_env_open = 0; have_job = 0
  delete sname; delete sread; delete smap
}

{
  body = $0; ind = 0
  while (substr(body, 1, 1) == " ") { ind++; body = substr(body, 2) }

  if (!injobs) {
    if (body == "jobs:") injobs = 1
    next
  }

  # The jobs section ends at the next column-0 KEY. Blank lines and column-0
  # comments (both common between jobs) must not end it.
  if (ind == 0 && body != "" && body !~ /^#/) { flush_job(); injobs = 0; next }

  # A job starts at indent 2 with `name:`.
  if (ind == 2 && body ~ /^[A-Za-z0-9_.-]+:[ \t]*$/) {
    flush_job()
    job = body; sub(/:.*/, "", job)
    have_job = 1
    next
  }

  if (!have_job) next

  # Track an open job-level `env:` block (indent 4).
  if (ind == 4) { job_env_open = (body ~ /^env:[ \t]*$/) ? 1 : 0 }

  # Job-level mapping: indent 6, directly under the job `env:`.
  if (ind == 6 && job_env_open && body ~ /^["]?RADIENT_API_KEY["]?[ \t]*:[ \t]*["]?[$][{][{][ \t]*secrets[.]RADIENT_API_KEY[ \t]*[}][}]/) {
    jobmap = 1; next
  }

  # A step starts at indent 6 with "- ".
  if (ind == 6 && substr(body, 1, 2) == "- ") {
    si++
    sname[si] = ""; sread[si] = 0; smap[si] = 0
    step_env_open = 0
    rest = substr(body, 3)
    if (rest ~ /^name:[ \t]*/) { sname[si] = rest; sub(/^name:[ \t]*/, "", sname[si]) }
    if (rest ~ /[$][{]?RADIENT_API_KEY/) sread[si] = 1
    next
  }

  # Step body: track the step `env:` (indent 8) and everything at indent >= 8.
  if (ind >= 8 && si > 0) {
    if (ind == 8) {
      step_env_open = (body ~ /^env:[ \t]*$/) ? 1 : 0
      if (body ~ /^name:[ \t]*/) { sname[si] = body; sub(/^name:[ \t]*/, "", sname[si]) }
    }
    # Step-level mapping: indent 10, directly under the step `env:`.
    if (ind == 10 && step_env_open && body ~ /^["]?RADIENT_API_KEY["]?[ \t]*:[ \t]*["]?[$][{][{][ \t]*secrets[.]RADIENT_API_KEY[ \t]*[}][}]/) smap[si] = 1
    if (body ~ /[$][{]?RADIENT_API_KEY/) sread[si] = 1
  }
}

END {
  flush_job()
  if (nreaders == 0) {
    printf "FAIL: no RADIENT_API_KEY-reading step found in %s — the scan is vacuous (wrong file, or the reads moved out of the scan's shape)\n", FILENAME
    nproblems++
  }
  if (nproblems == 0) printf "OK\n"
}
AWK

workflow_key_scope() { # <workflow-file>: prints OK, or FAIL: … lines.
  local file="$1"
  if [ ! -f "$file" ]; then
    printf 'FAIL: workflow file not found: %s\n' "$file"
    return 0
  fi
  awk -f "$tmp/workflow-key-scope.awk" "$file"
}

check "workflow guard: every RADIENT_API_KEY-reading step has the secret in scope" \
  "OK" "$(workflow_key_scope "$workflow_file")"

# ---------------------------------------------------------------------------
# The workflow guard, part 2: the engagement's helpdesk surface comes from the
# default branch — extracted to a temp dir, never overlaid onto the checkout.
# ---------------------------------------------------------------------------
# WHY: the engagement job checks out `refs/pull/<n>/merge` and must read its
# surface (prompts, team, roles, setup.sh) from `main` instead — a merge ref
# computed before a helpdesk change carries the old surface and none of the
# new files (on 2026-09-27 a verdict engagement crashed on exactly that:
# `cat: .github/helpdesk/prompts/pr-verdict.md: No such file or directory`,
# lo run 36329557453), and a reviewed PR must not steer its own review by
# editing `.github/helpdesk/**` in its merge ref. The overlay that used to do
# this rewrote and STAGED `.github/helpdesk/**` in the worktree — a live
# review engagement flagged the pre-staged files as unrelated diff noise (lo
# run 36336021019: "two pre-staged files unrelated to this diff"). The fix is
# a temp-dir surface: archive the directory out of `main` into
# `$RUNNER_TEMP/surface` and use it FROM THERE, leaving the checkout exactly
# as the PR defines it.
#
# CONTRACT: in the `review` job of the workflow, a step named `Extract the
# helpdesk surface from the default branch` appears exactly once, sits after
# `Check out the pull request` and before `Install the helpdesk team and roles
# into the runner's lop config`, and its body creates `$RUNNER_TEMP/surface`,
# fetches the default branch, and archives `.github/helpdesk` into it; the
# team install step runs `bash "$RUNNER_TEMP/surface/.github/helpdesk/setup.sh"`;
# the engagement step reads its prompt from
# `$RUNNER_TEMP/surface/.github/helpdesk/prompts/`; and NO step in the job
# rewrites or checks `.github/helpdesk` out into the worktree (the old
# overlay's remove-and-restore commands must be absent). Prints `OK`, or one
# `FAIL: …` line per problem; no network, no `gh`.
#
# HELPDESK_WORKFLOW=<path> overrides the scanned file (same as part 1 above).
#
# LIMITS: textual, like part 1 — it reads the `review` job block by indentation
# and step order from line numbers; it does not parse YAML, resolve `if:`
# expressions, or notice anything about a step whose name it does not match,
# and a reformat (re-indent, rename, folded/one-line step bodies) must teach
# the scan the new shape. A file where the step is missing is reported as a
# FAIL, never a vacuous OK.
cat > "$tmp/workflow-surface-scope.awk" <<'AWK'
BEGIN { in_job = 0; step = ""; en = 0 }
{
  body = $0; ind = 0
  while (substr(body, 1, 1) == " ") { ind++; body = substr(body, 2) }

  # Job keys sit at indent 2 (`review:` etc.); only the review job is scanned.
  if (ind == 2 && body ~ /^[A-Za-z0-9_.-]+:[ \t]*$/) {
    job = body; sub(/:.*/, "", job)
    in_job = (job == "review")
    step = ""
    next
  }
  if (!in_job) next

  # A step starts at indent 6 with `- `; the next step ends an open body.
  if (ind == 6 && substr(body, 1, 2) == "- ") {
    rest = substr(body, 3)
    step = ""
    if (rest ~ /^name:[ \t]*/) { step = rest; sub(/^name:[ \t]*/, "", step) }
    if (step == "Check out the pull request") checkout = NR
    else if (step == "Extract the helpdesk surface from the default branch") { en++; extract = NR }
    else if (step == "Install the helpdesk team and roles into the runner's lop config") setup = NR
    else if (step == "Run the engagement") engage = NR
    next
  }

  # Every step body line, bucketed by step name; `allbody` feeds the absence
  # check for the old overlay commands at the end.
  if (ind >= 8 && step != "") {
    b[step] = b[step] body "\n"
    allbody = allbody body "\n"
  }
}
END {
  prob = 0
  if (en == 0) {
    print "FAIL: no `Extract the helpdesk surface from the default branch` step in the review job"
    prob++
  } else if (en > 1) {
    print "FAIL: the extract step appears " en " times in the review job"
    prob++
  }
  if (en == 1) {
    if (!checkout) {
      print "FAIL: no `Check out the pull request` step in the review job — cannot order the extract against it"
      prob++
    } else if (!(checkout < extract)) {
      print "FAIL: the extract step does not sit after `Check out the pull request`"
      prob++
    }
    if (!setup) {
      print "FAIL: no `Install the helpdesk team and roles into the runner's lop config` step in the review job — cannot order the extract against it"
      prob++
    } else if (!(extract < setup)) {
      print "FAIL: the extract step does not sit before the team install"
      prob++
    }
    if (index(b["Extract the helpdesk surface from the default branch"], "mkdir -p \"$RUNNER_TEMP/surface\"") == 0) {
      print "FAIL: the extract step does not create the temp surface (`mkdir -p \"$RUNNER_TEMP/surface\"`)"
      prob++
    }
    if (index(b["Extract the helpdesk surface from the default branch"], "git fetch --depth=1 origin main") == 0) {
      print "FAIL: the extract step does not fetch the default branch (`git fetch --depth=1 origin main`)"
      prob++
    }
    if (index(b["Extract the helpdesk surface from the default branch"], "git archive FETCH_HEAD .github/helpdesk | tar -x -C \"$RUNNER_TEMP/surface\"") == 0) {
      print "FAIL: the extract step does not archive the surface into the temp dir"
      prob++
    }
    if (index(b["Install the helpdesk team and roles into the runner's lop config"], "bash \"$RUNNER_TEMP/surface/.github/helpdesk/setup.sh\"") == 0) {
      print "FAIL: the team install does not run setup.sh from the temp surface (`bash \"$RUNNER_TEMP/surface/.github/helpdesk/setup.sh\"`)"
      prob++
    }
    if (!engage) {
      print "FAIL: no `Run the engagement` step in the review job — cannot check the prompt path"
      prob++
    } else if (index(b["Run the engagement"], "$RUNNER_TEMP/surface/.github/helpdesk/prompts/") == 0) {
      print "FAIL: the engagement does not read its prompt from the temp surface (`$RUNNER_TEMP/surface/.github/helpdesk/prompts/`)"
      prob++
    }
  }
  if (index(allbody, "rm -rf .github/helpdesk") > 0) {
    print "FAIL: a step still removes `.github/helpdesk` from the worktree (`rm -rf .github/helpdesk`)"
    prob++
  }
  if (index(allbody, "git checkout FETCH_HEAD -- .github/helpdesk") > 0) {
    print "FAIL: a step still checks `.github/helpdesk` out into the worktree (`git checkout FETCH_HEAD -- .github/helpdesk`)"
    prob++
  }
  if (prob == 0) print "OK"
}
AWK

workflow_surface_scope() { # <workflow-file>: prints OK, or FAIL: … lines.
  local file="$1"
  if [ ! -f "$file" ]; then
    printf 'FAIL: workflow file not found: %s\n' "$file"
    return 0
  fi
  awk -f "$tmp/workflow-surface-scope.awk" "$file"
}

check "workflow guard: the helpdesk surface extracts to a temp dir between the PR checkout and the team install, from the default branch" \
  "OK" "$(workflow_surface_scope "$workflow_file")"

# ---------------------------------------------------------------------------
# The workflow guard, part 3: the mention filter is PAIRED — a deliberately
# BROADER job-level `if:` prefilter over the accepted spellings, narrowed
# inside by the guard step's exact-form match.
# ---------------------------------------------------------------------------
# WHY: the job `if:` gates `issue_comment` runs on
# `contains(github.event.comment.body, …)` over the accepted mention spellings
# (`@sir-knight-lop-the-second`, `@aida`, `@Aida` — read them off the trigger
# clauses; keep the list in sync there and here). `contains` is a raw
# substring test, so lookalikes ("@aidan", an email path) pass it; the guard
# step narrows to the exact forms as TOKENS via its `mention_re=` pattern.
# The job side must stay a SUPERSET of the guard — never the same test in two
# dialects — so a comment the guard would accept can never be filtered out
# before the guard ever runs.
#
# CONTRACT: in the `review` and `triage` jobs, (a) the job `if:` carries a
# `contains(github.event.comment.body, '<spelling>')` for every accepted
# spelling; (b) the `Guard the target …` step carries exactly one
# `mention_re='…'` line; (c) the two jobs' patterns are identical; and (d)
# the pattern accepts each accepted spelling as a token and rejects
# lookalikes. Prints `OK`, or one `FAIL: …` line per problem; no network.
#
# HELPDESK_WORKFLOW=<path> overrides the scanned file (same as part 1 above);
# that is how this guard is demonstrated RED against the pre-fix YAML (its
# guard steps carry no `mention_re=`).
#
# LIMITS: textual, like parts 1-2 — it reads the job `if:` clauses and the
# guard steps by indentation and step names; it does not parse YAML or
# evaluate expressions, and a reformat must teach the scan the new shape.
cat > "$tmp/workflow-mention-guard.awk" <<'AWK'
BEGIN {
  mode = (mode == "") ? "scan" : mode
  spelled[1] = "@sir-knight-lop-the-second"; spelled[2] = "@aida"; spelled[3] = "@Aida"
}
function flush_job(   i, active) {
  active = (job == "review" || job == "triage")
  if (active && mode == "scan") {
    for (i = 1; i <= 3; i++) {
      if (index(ifblock, "contains(github.event.comment.body, '" spelled[i] "')") == 0) {
        printf "FAIL: job '%s': the job-level mention prefilter lacks contains(github.event.comment.body, '%s')\n", job, spelled[i]
        problems++
      }
    }
    if (nment == 0) {
      printf "FAIL: job '%s': no mention_re= pattern found in its `Guard the target` step\n", job
      problems++
    } else if (nment > 1) {
      printf "FAIL: job '%s': %d mention_re= patterns found, expected exactly one\n", job, nment
      problems++
    }
  }
  if (active && mode == "patterns" && nment == 1) printf "PATTERN\t%s\t%s\n", job, next_re
  if (active && nment == 1) {
    if (job == "review") review_re = next_re
    if (job == "triage") triage_re = next_re
  }
  job = ""; in_job = 0; ifblock = ""; nment = 0; next_re = ""
}
{
  body = $0; ind = 0
  while (substr(body, 1, 1) == " ") { ind++; body = substr(body, 2) }

  # Job keys sit at indent 2 (`review:` etc.); only review and triage count.
  if (ind == 2 && body ~ /^[A-Za-z0-9_.-]+:[ \t]*$/) {
    flush_job()
    job = body; sub(/:.*/, "", job)
    in_job = (job == "review" || job == "triage")
    in_if = 0; in_guard = 0
    next
  }
  if (!in_job) next

  # The job `if:` clause: `if: >-` at indent 4, values at indent >= 6 until
  # the next indent-4 key (blank lines do not end it).
  if (ind <= 4) { if (body != "") in_if = (body ~ /^if:[ \t]*>-/) ? 1 : 0; next }
  if (in_if) { ifblock = ifblock body "\n"; next }

  # A step starts at indent 6 with `- `; track the guard step's body.
  if (ind == 6 && substr(body, 1, 2) == "- ") {
    in_guard = (substr(body, 3) ~ /^name: Guard the target/) ? 1 : 0
    next
  }
  if (in_guard && ind >= 8) {
    if (match(body, /mention_re='/)) {
      nment++
      rest = substr(body, RSTART + RLENGTH)
      q = index(rest, "'")
      if (q) next_re = substr(rest, 1, q - 1)
    }
  }
}
END {
  flush_job()
  if (mode == "scan") {
    if (review_re != "" && triage_re != "" && review_re != triage_re) {
      print "FAIL: the mention_re= patterns differ between the review and triage guard steps"
      problems++
    }
    if (problems == 0) print "OK"
  }
}
AWK

workflow_mention_scope() { # <workflow-file>: prints OK, or FAIL: … lines.
  local file="$1"
  if [ ! -f "$file" ]; then
    printf 'FAIL: workflow file not found: %s\n' "$file"
    return 0
  fi
  awk -v mode=scan -f "$tmp/workflow-mention-guard.awk" "$file"
}

workflow_mention_pattern() { # <workflow-file> <job>: prints the job's mention_re= pattern.
  awk -v mode=patterns -f "$tmp/workflow-mention-guard.awk" "$1" | awk -F'\t' -v j="$2" '$1 == "PATTERN" && $2 == j { print $3 }'
}

mention_matches() { # <pattern> <text>
  grep -Eq "$1" <<<"$2"
}

check "workflow guard: the mention filter is paired (broad job prefilter, exact guard form) and narrows to the accepted tokens" \
  "OK" "$(workflow_mention_scope "$workflow_file")"

review_re="$(workflow_mention_pattern "$workflow_file" review)"
triage_re="$(workflow_mention_pattern "$workflow_file" triage)"
check "mention guard: both jobs carry the pattern" "present/present" \
  "$(printf '%s/%s' "$([ -n "$review_re" ] && echo present || echo absent)" "$([ -n "$triage_re" ] && echo present || echo absent)")"
check "mention guard: the review and triage patterns are identical" "$review_re" "$triage_re"
for spec in \
  "accept|@aida" \
  "accept|Thanks @Aida!" \
  "accept|cc @sir-knight-lop-the-second — take a look" \
  "accept|(@aida)" \
  "accept|see [@aida](https://example.com/thing)" \
  "reject|@aidan" \
  "reject|@aidacare" \
  "reject|x@aida.com" \
  "reject|@sir-knight-lop-the-seconds" \
  "reject|no mention here"; do
  want="${spec%%|*}"
  text="${spec#*|}"
  if mention_matches "$review_re" "$text"; then got="accept"; else got="reject"; fi
  check "mention guard: ${want}s '${text}'" "$want" "$got"
done

# ---------------------------------------------------------------------------
# The workflow guard, part 4: model/harness pins and `triage` / `triage-pr` wiring.
# ---------------------------------------------------------------------------
# Textual scans of this repo's committed workflow style (same trade-off as the
# guards above): they prove the wiring stays inside its narrow envelope without
# needing PyYAML or a runner.

job_if_block() { # <job-key>: prints the job-level `if:` clause lines
  awk -v want="$1" '
    /^  [A-Za-z0-9_-]+:/ { k = $1; sub(":", "", k); cur_job = k }
    /^    if:/ { in_if = (cur_job == want) ? 1 : 0 }
    in_if {
      if ($0 !~ /^    if:/ && $0 ~ /^    [A-Za-z0-9_-]+:/) { in_if = 0; next }
      print
    }
  ' "$workflow_file"
}

job_block() { # <job-key>: prints all lines belonging to that job key
  awk -v want="$1" '
    /^  [A-Za-z0-9_-]+:/ { k = $1; sub(":", "", k); cur_job = k }
    cur_job == want { print }
  ' "$workflow_file"
}

job_checkout_block() { # <job-key>: prints the step block running actions/checkout
  awk -v want="$1" '
    /^  [A-Za-z0-9_-]+:/ { k = $1; sub(":", "", k); cur_job = k; in_step = 0; printing = 0; next }
    printing && /^      - / { printing = 0; in_step = 0 }
    in_step && /^      - / { stepbuf = $0 "\n"; next }
    printing { print; next }
    cur_job == want && /^      - / { in_step = 1; stepbuf = $0 "\n"; next }
    in_step {
      if ($0 ~ /uses: actions\/checkout@/) { printf "%s", stepbuf; print; printing = 1; in_step = 0 }
      else stepbuf = stepbuf $0 "\n"
    }
  ' "$workflow_file"
}

job_step_block() { # <job-key> <step-name-prefix>
  awk -v want="$1" -v sname="$2" '
    /^  [A-Za-z0-9_-]+:/ { k = $1; sub(":", "", k); cur_job = k; in_step = 0; printing = 0; next }
    printing && /^      - / { printing = 0; in_step = 0 }
    in_step && /^      - / { stepbuf = $0 "\n"; next }
    printing { print; next }
    cur_job == want && /^      - / { in_step = 1; stepbuf = $0 "\n"; next }
    in_step {
      if (index(stepbuf, "name: " sname) > 0) { printf "%s", stepbuf; print; printing = 1; in_step = 0 }
      else stepbuf = stepbuf $0 "\n"
    }
  ' "$workflow_file"
}

mode_block="$(
  awk '
    /^      mode:/ { in_mode = 1; next }
    in_mode && /^      [A-Za-z0-9_-]+:/ { in_mode = 0 }
    in_mode { print }
  ' "$workflow_file"
)"
contains "workflow wiring: mode input keeps review option" "$mode_block" "- review"
contains "workflow wiring: mode input keeps verdict option" "$mode_block" "- verdict"
contains "workflow wiring: mode input adds triage option" "$mode_block" "- triage"
contains "workflow wiring: mode input defaults to review" "$mode_block" "default: review"

review_if="$(job_if_block review)"
contains "workflow wiring: review if still allows PR dispatch/mentions" "$review_if" "inputs.pr != ''"
contains "workflow wiring: review if excludes mode=triage dispatches" "$review_if" "inputs.mode != 'triage'"
not_contains "workflow wiring: review if does NOT exclude mention runs via triage mode" \
  "$review_if" "issue_comment && inputs.mode"

tp_job="$(job_block triage-pr)"
tp_if="$(job_if_block triage-pr)"
tp_co="$(job_checkout_block triage-pr)"
wd_name='workflow_dispatch'

check "workflow wiring: triage-pr job exists in the workflow" "yes" \
  "$([ -n "$tp_job" ] && echo yes || echo no)"
contains "workflow wiring: triage-pr if requires workflow_dispatch" "$tp_if" "github.event_name == '$wd_name'"
contains "workflow wiring: triage-pr if requires inputs.pr" "$tp_if" "inputs.pr != ''"
contains "workflow wiring: triage-pr if requires inputs.mode == 'triage'" "$tp_if" "inputs.mode == 'triage'"
not_contains "workflow wiring: triage-pr if never triggers on issue_comment" "$tp_if" "issue_comment"
not_contains "workflow wiring: triage-pr if never triggers on pull_request" "$tp_if" "pull_request"
not_contains "workflow wiring: triage-pr job has NO mention_re block (no mention trigger)" "$tp_job" "mention_re"
not_contains "workflow wiring: triage-pr never references refs/pull anywhere in the job" "$tp_job" "refs/pull"

check "workflow wiring: triage-pr checkout step is extractable" "yes" \
  "$([ -n "$tp_co" ] && echo yes || echo no)"
contains "workflow wiring: triage-pr checks out with actions/checkout@v7" "$tp_co" "uses: actions/checkout@v7"
contains "workflow wiring: triage-pr checkout uses fetch-depth 1" "$tp_co" "fetch-depth: 1"
not_contains "workflow wiring: triage-pr checkout has NO ref: key" "$tp_co" " ref:"
not_contains "workflow wiring: triage-pr checkout block has no refs/pull string" "$tp_co" "refs/pull"

contains "workflow wiring: triage-pr sets concurrency per PR without cancel-in-progress" \
  "$tp_job" "group: helpdesk-pr-triage-\${{ inputs.pr }}"
contains "workflow wiring: triage-pr cancel-in-progress is false" "$tp_job" "cancel-in-progress: false"
contains "workflow wiring: triage-pr timeout-minutes is 20" "$tp_job" "timeout-minutes: 20"
contains "workflow wiring: triage-pr env MODE is triage" "$tp_job" "MODE: triage"
contains "workflow wiring: triage-pr guard checks state/draft/user.type via gh api" \
  "$tp_job" "[.state, (.draft|tostring), (.user.type // \"\")]"
guard_block="$(job_step_block triage-pr 'Guard the target')"
not_contains "workflow wiring: triage-pr guard does NOT skip merge conflicts" "$guard_block" "mergeable"
not_contains "workflow wiring: triage-pr guard does NOT reject forks by head repo" "$guard_block" "head.repo"
contains "workflow wiring: triage-pr engaged gate runs reconcile.sh check from GITHUB_SHA" \
  "$tp_job" "reconcile.sh?ref=\${GITHUB_SHA}"
contains "workflow wiring: triage-pr runs pr-triage.md prompt from default-branch checkout" \
  "$tp_job" "cat .github/helpdesk/prompts/pr-triage.md"
contains "workflow wiring: triage-pr lop exec session name matches triage run naming" \
  "$tp_job" "--name \"Sir Knight Lop the Second triage: PR #\${PR_NUMBER}\""

run_name_block="$(
  awk '/^run-name:/ { in_rn = 1 } /^on:/ { in_rn = 0 } in_rn { print }' "$workflow_file"
)"
contains "workflow wiring: run-name formats PR runs with inputs.mode (covers triage)" \
  "$run_name_block" "inputs.mode || 'review'"
contains "workflow wiring: run-name appends (sweep) for sweep dispatches (matches attempt_skip_reason)" \
  "$run_name_block" "inputs.source == 'sweep' && ' (sweep)'"

# Harness pin: every local-operator== pin in the workflow must be the SAME single
# version, never a pruned PyPI release (0.62.38 or 0.94.22 both 404 on PyPI).
pin_count="$(grep -c 'local-operator==' "$workflow_file" || true)"
unique_pins="$(grep -oE 'local-operator==[0-9]+\.[0-9]+\.[0-9]+' "$workflow_file" | sort -u)"
check "harness pin: all three model jobs install local-operator (3 pins present)" "3" "$pin_count"
check "harness pin: every pin resolves to the single live version 0.132.39" \
  "local-operator==0.132.39" "$unique_pins"
not_contains "harness pin: pruned 0.62.38 is absent" "$unique_pins" "0.62.38"
not_contains "harness pin: pruned 0.94.22 is absent" "$unique_pins" "0.94.22"

# Model pin: every lop exec call must pass deepseek/deepseek-v4.1-flash-1214 and
# never `--model auto` (and no --effort flag, which the run rejects on auto).
model_flag_count="$(grep -o -- '--model ' "$workflow_file" | wc -l | tr -d ' ')"
unique_models="$(grep -oE -- '--model [^ \\]+' "$workflow_file" | sort -u)"
check "model pin: every lop exec in workflow (3 jobs) passes a --model flag" "3" "$model_flag_count"
check "model pin: all --model flags equal deepseek/deepseek-v4.1-flash-1214" \
  "--model deepseek/deepseek-v4.1-flash-1214" "$unique_models"
not_contains "model pin: --model auto never appears in workflow" "$unique_models" "--model auto"

# Prompt contract guards: close authority exists ONLY in issue-triage and pr-triage
# and stays inside its strict bar; pr-review and pr-verdict remain advisory-only.
issue_prompt="$here/../prompts/issue-triage.md"
pr_triage_prompt="$here/../prompts/pr-triage.md"
pr_review_prompt="$here/../prompts/pr-review.md"
pr_verdict_prompt="$here/../prompts/pr-verdict.md"

check "prompts: pr-triage.md exists" "yes" "$([ -f "$pr_triage_prompt" ] && echo yes || echo no)"
contains "issue-triage prompt: promotional Assessment line present" \
  "$(cat "$issue_prompt")" "**Assessment:** Promotional / vendor-requested (closing as not planned)"
contains "issue-triage prompt: closes only with --reason not planned" \
  "$(cat "$issue_prompt")" "gh issue close \"\$ISSUE_NUMBER\" --reason \"not planned\""
contains "issue-triage prompt: checks authorAssociation" \
  "$(cat "$issue_prompt")" "authorAssociation"
contains "issue-triage prompt: documents custom MCP self-serve alternative" \
  "$(cat "$issue_prompt")" 'lop mcp add <name> --url <url> [--oauth]'
not_contains "issue-triage prompt: blanket never-close advisory rule removed" \
  "$(cat "$issue_prompt")" "Never close or reopen the issue"

contains "pr-triage prompt: exact heading present" \
  "$(cat "$pr_triage_prompt")" "### Sir Knight Lop the Second — triage"
contains "pr-triage prompt: closing Assessment line present" \
  "$(cat "$pr_triage_prompt")" "**Assessment:** Promotional / vendor-requested (closing)"
contains "pr-triage prompt: posts one comment via body file before closing" \
  "$(cat "$pr_triage_prompt")" "gh pr comment \"\$PR_NUMBER\" --body-file \"\$RUNNER_TEMP/helpdesk-pr-triage.md\""
contains "pr-triage prompt: closes via gh pr close" \
  "$(cat "$pr_triage_prompt")" "gh pr close \"\$PR_NUMBER\""
contains "pr-triage prompt: forbids --delete-branch" \
  "$(cat "$pr_triage_prompt")" "NEVER pass \`--delete-branch\` to \`gh pr close\`"
contains "pr-triage prompt: forbids checking out PR code" \
  "$(cat "$pr_triage_prompt")" "NEVER check out PR code"
contains "pr-triage prompt: forbids delegation and code review" \
  "$(cat "$pr_triage_prompt")" "this is not a code review"
contains "pr-triage prompt: documents custom MCP self-serve alternative" \
  "$(cat "$pr_triage_prompt")" 'lop mcp add <name> --url <url> [--oauth]'

not_contains "pr-review prompt stays advisory-only (never closes PRs)" \
  "$(cat "$pr_review_prompt")" "gh pr close"
not_contains "pr-verdict prompt stays advisory-only (never closes PRs)" \
  "$(cat "$pr_verdict_prompt")" "gh pr close"
contains "pr-verdict prompt keeps advisory-only rule" \
  "$(cat "$pr_verdict_prompt")" "**Advisory only.** Never push commits, never merge"

check "mention guard: triage-pr job carries no mention pattern (exact job extraction)" \
  "" "$(workflow_mention_pattern "$workflow_file" triage-pr)"

# --- failure notices: one comment per thread, updated in place -------------
#
# Both `Report a failed run` steps (review job, triage job) must find their
# earlier notice and PATCH it instead of posting a new one — a failing run
# repeats, and each fresh comment was pure noise. The steps' `run:` blocks are
# extracted from the workflow verbatim and executed against a recording `gh`
# stub, so the test exercises the shipped script, not a copy of it.

# notice_step_script <workflow-file> <job-key>: prints the run: block of that
# job's "Report a failed run" step, de-indented.
notice_step_script() {
  awk -v job="$2" '
    /^  [A-Za-z0-9_-]+:$/ { cur = $1; sub(":", "", cur); in_step = 0; in_run = 0; next }
    cur == job && /^      - name: Report a failed run$/ { in_step = 1; next }
    in_step && /^      - / { in_step = 0; in_run = 0 }
    in_step && /^        run: \|$/ { in_run = 1; next }
    in_run {
      if ($0 ~ /^ *$/) { print ""; next }
      if ($0 !~ /^          /) { in_run = 0; in_step = 0; next }
      print substr($0, 11)
    }
  ' "$1"
}

NOTICE_BIN="$tmp/notice-bin"
NOTICE_DIR="$tmp/notice"
mkdir -p "$NOTICE_BIN" "$NOTICE_DIR"
cat > "$NOTICE_BIN/gh" <<'STUB'
#!/usr/bin/env bash
# Recording gh for the failure-notice steps: GET comments serves
# $NOTICE_DIR/comments.json; POST/PATCH log "<verb> <path>" to calls.log and
# copy the body file to body.md. Anything else fails loudly. Fault injection:
# NOTICE_FAIL_GET=1 makes the list call print a non-JSON error page and exit 1
# (a 502 mid-pagination); NOTICE_FAIL_PATCH=1 makes the edit exit 1 after
# logging "PATCH <path> FAILED".
set -euo pipefail
dir="${NOTICE_DIR:?}"
[ "${1:-}" = api ] || { echo "notice stub: unsupported: $*" >&2; exit 1; }
shift
verb=GET path="" body=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) verb="$2"; shift 2 ;;
    -F) body="${2#body=@}"; shift 2 ;;
    --paginate) shift ;;
    *) path="$1"; shift ;;
  esac
done
case "$verb $path" in
  "GET repos/example/repo/issues/"*/comments)
    if [ "${NOTICE_FAIL_GET:-}" = 1 ]; then echo '<html>502 Bad Gateway</html>'; exit 1; fi
    cat "$dir/comments.json"
    ;;
  "PATCH repos/example/repo/issues/comments/"*)
    if [ "${NOTICE_FAIL_PATCH:-}" = 1 ]; then echo "$verb $path FAILED" >> "$dir/calls.log"; exit 1; fi
    echo "$verb $path" >> "$dir/calls.log"
    cp "$body" "$dir/body.md"
    echo '{}'
    ;;
  "POST repos/example/repo/issues/"*/comments | "PATCH repos/example/repo/issues/comments/"*)
    echo "$verb $path" >> "$dir/calls.log"
    cp "$body" "$dir/body.md"
    echo '{}'
    ;;
  *) echo "notice stub: unsupported api call: $verb $path" >&2; exit 1 ;;
esac
STUB
chmod +x "$NOTICE_BIN/gh"

# run_notice <job> <comments-json>: runs the step; prints the recorded calls.
run_notice() {
  rm -f "$NOTICE_DIR/calls.log" "$NOTICE_DIR/body.md"
  printf '%s' "$2" > "$NOTICE_DIR/comments.json"
  notice_step_script "$workflow_file" "$1" > "$NOTICE_DIR/step.sh"
  (
    export PATH="$NOTICE_BIN:$PATH" NOTICE_DIR RUNNER_TEMP="$NOTICE_DIR" \
      GITHUB_SERVER_URL="https://github.com" GITHUB_REPOSITORY="example/repo" \
      GITHUB_RUN_ID="4242" PR_NUMBER="7" ISSUE_NUMBER="9" MODE="verdict"
    bash -euo pipefail "$NOTICE_DIR/step.sh"
  ) || echo "STEP-FAILED"
  cat "$NOTICE_DIR/calls.log" 2>/dev/null || true
}

bot='github-actions[bot]'
review_h='### Sir Knight Lop the Second — verdict run failed'
triage_h='### Sir Knight Lop the Second — triage run failed'
pr_triage_h='### Sir Knight Lop the Second — triage PR run failed'

for job in review triage triage-pr; do
  check "failure notice ($job): the step script is extractable from the workflow" "yes" \
    "$([ -n "$(notice_step_script "$workflow_file" "$job")" ] && echo yes || echo no)"
done

num_for() { [ "$1" = triage ] && echo 9 || echo 7; }
for job in review triage triage-pr; do
  h="$review_h"
  [ "$job" = triage ] && h="$triage_h"
  [ "$job" = triage-pr ] && h="$pr_triage_h"
  n="$(num_for "$job")"

  check "failure notice ($job): no earlier notice -> POST one" \
    "POST repos/example/repo/issues/$n/comments" "$(run_notice "$job" '[]')"
  contains "failure notice ($job): a new notice opens with the heading" "$(head -n 1 "$NOTICE_DIR/body.md")" "$h"
  contains "failure notice ($job): a new notice counts one failure" "$(cat "$NOTICE_DIR/body.md")" "— 1 failure so far"
  contains "failure notice ($job): a new notice links the run" "$(cat "$NOTICE_DIR/body.md")" "https://github.com/example/repo/actions/runs/4242"

  # Pages arrive as separate arrays under --paginate; the notice is on page 2,
  # and was written in the pre-count format (counts as one earlier failure).
  pages="$(jq -nc --arg h "$h" --arg bot "$bot" '[{id: 1, user: {login: "someone"}, body: "hello"}], [{id: 55, user: {login: $bot}, body: ($h + "\n\nold notice. Run log: x")}]')"
  check "failure notice ($job): an earlier notice (later page, old format) -> PATCH it, no POST" \
    "PATCH repos/example/repo/issues/comments/55" "$(run_notice "$job" "$pages")"
  contains "failure notice ($job): an old-format notice becomes the second failure" "$(cat "$NOTICE_DIR/body.md")" "— 2 failures so far"

  counted="$(jq -nc --arg h "$h" --arg bot "$bot" '[{id: 60, user: {login: $bot}, body: ($h + "\n\nx\n\nLast failure: 2026-11-01T00:00:00Z — 5 failures so far (this notice is updated in place, not reposted).\n")}]')"
  check "failure notice ($job): a counted notice -> PATCH it" \
    "PATCH repos/example/repo/issues/comments/60" "$(run_notice "$job" "$counted")"
  contains "failure notice ($job): the count increments" "$(cat "$NOTICE_DIR/body.md")" "— 6 failures so far"
  contains "failure notice ($job): the timestamp is refreshed" "$(cat "$NOTICE_DIR/body.md")" "Last failure: $(date -u +%Y-%m-%d)T"

  # A human quoting the heading, a different mode's heading, and the heading
  # past the first line must all be left alone -> a fresh POST.
  others="$(jq -nc --arg h "$h" --arg bot "$bot" '[
    {id: 70, user: {login: "alice"}, body: ($h + "\n\nquoted")},
    {id: 71, user: {login: $bot}, body: "### Sir Knight Lop the Second — review run failed-ish\n\nx"},
    {id: 72, user: {login: $bot}, body: ("note\n" + $h)}]')"
  check "failure notice ($job): human quotes, other headings and non-first-line headings are not matched" \
    "POST repos/example/repo/issues/$n/comments" "$(run_notice "$job" "$others")"

  # The lookup only picks PATCH vs POST; under -eo pipefail a failed list call
  # or a non-JSON body must degrade to a POST, never abort before any write.
  check "failure notice ($job): the comment list call fails -> still POST" \
    "POST repos/example/repo/issues/$n/comments" "$(NOTICE_FAIL_GET=1 run_notice "$job" "$counted")"
  contains "failure notice ($job): after a failed lookup the notice counts one failure" "$(cat "$NOTICE_DIR/body.md")" "— 1 failure so far"
  check "failure notice ($job): the comment list is not JSON -> still POST" \
    "POST repos/example/repo/issues/$n/comments" "$(run_notice "$job" '<html>oops</html>')"

  # A failed edit falls back to a fresh notice with a warning annotation.
  got="$(NOTICE_FAIL_PATCH=1 run_notice "$job" "$counted")"
  check "failure notice ($job): the PATCH fails -> fall back to POST" \
    "::warning::could not update the earlier failure notice; posting a new one
PATCH repos/example/repo/issues/comments/60 FAILED
POST repos/example/repo/issues/$n/comments" "$got"
  contains "failure notice ($job): the fallback notice keeps the running count" "$(cat "$NOTICE_DIR/body.md")" "— 6 failures so far"
done

# ---------------------------------------------------------------------------

echo
if [ "$fails" -eq 0 ]; then
  echo "reconcile.test.sh: all ${total} checks passed"
else
  echo "reconcile.test.sh: ${fails} of ${total} checks FAILED" >&2
  exit 1
fi
