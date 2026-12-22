#!/usr/bin/env bash
# Score a PR against the REQUIRED contexts, read from the gate itself.
#
# Both readings I used today were wrong in opposite directions. `ok/pend` from
# the rollup divides by what has REGISTERED, so absent checks vanish from the
# denominator and the PR looks closer to green than it is. Diffing against a
# merged sibling's rollup divides by what RAN there — 26 checks, 17 of them
# shard children that feed the aggregates — so it double-counts and the PR
# looks further away than it is.
#
# Only branch protection says what must PASS. Note the endpoint has to be
# called ALONE: chaining it after `gh api .../rules/branches/main` is how I
# missed it, because that returns `[]` and a `-q` filter over `[]` prints
# nothing and exits 0, so an `||` fallback never fires.
#
# ## Exit codes, and why "cannot read the gate" needs its own
#
#   0  every required context passes AND no other context is red
#   1  outstanding — something has not finished
#   2  a required context is RED
#   3  the gate could not be READ, so this script has no answer
#   4  every required context passes, but a NON-REQUIRED one is RED
#   5  every required context passes, but the base is STALE against its branch
#
# ## 5 exists because `strict` is false, so GitHub never says BEHIND
#
# Branch protection here has `required_status_checks.strict = false` (measured
# 2026-11-06), which means GitHub does NOT require a branch to be up to date and
# therefore never reports `mergeStateStatus: BEHIND`. So the header line below
# reads `MERGEABLE/CLEAN` for a PR whose base is fifty commits behind main, with
# every required context green against a tree nobody will merge.
#
# `agrent backend-2` hit exactly that: a watcher reported `10/10 required
# passing` on a head whose base predated a merge — no error, no absent check,
# the right answer to a question they had not meant to ask. Freshness is
# therefore checked FIRST in the reading order (freshness, then presence, then
# value), and it gets its own code rather than exit 2, because a stale base is
# not a failed check — it is a green answer about the wrong tree, and the fix is
# `npm run merge:main`, not a re-run.
#
# It is NOT exit 1: outstanding means "wait", and waiting does not make a stale
# base fresh.
#
# ## The config half of this script lives in a test
#
# `tests/guards/required-checks-always-report.test.ts` pins the same required
# contexts and asserts each has a producing job in `ci.yml` that no path filter
# can skip. That guard answers "can this check ever report?"; this script
# answers "did it report, on this PR, now". Neither referenced the other until
# #2777, which is most of why both get rebuilt from scratch.
#
# ## 4 exists because scoring only the required set made me blind
#
# Scoring the required contexts BY NAME was the right fix for the opposite
# defect (a skipped required check reports as passing, so aggregates score
# absence as green). It also meant a red NON-required check was invisible, and
# that is not hypothetical: `Selector teeth` failed on #1454's own head commit,
# this script printed `9/9 required passing`, I read that as green, and the
# merge shipped a guard whose selector could not fail — the exact defect that
# job exists to catch. The job had done its work; the instrument I was reading
# did not show it.
#
# That specific instance can no longer recur: `Selector teeth` became a
# REQUIRED context on 2026-10-09 (#1477, owner-approved), so a red one is now
# exit 2 — cannot merge — rather than the exit 4 this comment describes. The
# example is kept because the DEFECT is not about that one job: any check
# outside the required set is invisible to a scorer that reads only the
# required set, and there are still ~15 such contexts on a typical PR.
#
# So a non-required red no longer rounds to green. It gets its own code rather
# than 2, because the merge DECISION is still different: a required red cannot
# be merged, a non-required red is a judgement a person has to make. What it
# must not be is unprinted.
#
# A context that declares itself advisory IN ITS OWN NAME — `(non-blocking)` —
# is the repo saying it may fail, so it is reported and does not set the code.
# That rule is read off the name rather than kept as a list here: a second list
# of what may fail is a thing to forget to update.
#
# 3 exists because of a positive control that caught the first version: with an
# unreadable repository the script exited 1, which is also "checks still
# pending", and it never reached its own refusal message because `gh api` died
# under `set -e` first. A caller — the CI monitor this feeds — reads 1 as "keep
# waiting", so a broken probe would have produced `outstanding` for ever
# instead of saying the instrument failed. A failed probe means UNKNOWN, never
# a state of the thing being probed.
set -uo pipefail
PR="${1:?usage: pr-gate-status.sh <pr-number>}"
REPO="${REPO:-RodnaPamet/agri-saas}"

# Not under `set -e`, and captured rather than piped, so a gh failure reaches
# the explicit check below instead of killing the script with whatever exit
# code gh chose.
PROTECTION=$(gh api "repos/$REPO/branches/main/protection" \
    -q '.required_status_checks.contexts[]' 2>/dev/null) || PROTECTION=""
# Not `mapfile`: macOS ships bash 3.2, and this is run by hand on a Mac.
REQUIRED=()
while IFS= read -r context; do REQUIRED+=("$context"); done <<<"$PROTECTION"
# Empty input still gives one, empty, element.
if [ "${#REQUIRED[@]}" -eq 0 ] || [ -z "${REQUIRED[0]}" ]; then
    echo "#$PR  GATE UNREADABLE — cannot list the required contexts for $REPO."
    echo "  Refusing to guess. Do NOT fall back to the rollup: its length is what"
    echo "  has registered, not what must pass."
    exit 3
fi

ROLLUP=$(gh pr view "$PR" --repo "$REPO" \
    --json mergeable,mergeStateStatus,statusCheckRollup,baseRefName,baseRefOid,headRefOid)
echo "#$PR  $(jq -r '"\(.mergeable)/\(.mergeStateStatus)"' <<<"$ROLLUP")"

# FRESHNESS, before presence and value. See the header: `strict` is false, so
# nothing in `mergeStateStatus` carries this and it has to be asked separately.
# Non-fatal on a failed lookup — UNKNOWN is printed as its own state, because
# "could not ask" must never render as "fresh".
# It asks how far the PR's OWN HEAD is behind the base, and that is the whole
# content of #2812.
#
# The first version compared `baseRefOid` with the base branch's tip, which
# asks a DIFFERENT and weaker question: "has the base moved since GitHub last
# recorded it for this PR". That check is real — measured 2026-11-07, it
# reported `STALE — base 589f1ea35, main now 5d927e25a (behind by 2)` on four
# open PRs at once — and my first diagnosis of it, that it compared main's tip
# with main's tip and could never fail, was WRONG.
#
# What it cannot see is the case that matters. `baseRefOid` tracks the base
# branch's head, not the commit this branch forked from, so once it has caught
# up to the base tip the comparison reads FRESH whether or not the BRANCH
# contains the base. Measured on #2810: `baseRefOid` and main were both
# `589f1ea35` while the branch's merge-base was `155939fc7` — 27 commits
# behind, six of them files that PR also changed — and the line printed
# `FRESH (main @ 589f1ea35)`.
#
# So the old check was INCOMPLETE, not vacuous, and this one is strictly
# stronger in both directions: it catches a branch that is behind however
# `baseRefOid` happens to be sitting, and it does NOT report a false STALE
# after you have merged the base in while `baseRefOid` still lags.
#
# `ahead_by` on `compare/<head>...<base>` is the number of base commits the
# head does NOT contain: 0 for a current branch, non-zero for a stale one.
# `headRefOid` is already in the payload above, so this costs no extra round
# trip — it replaces the `git/ref` call rather than adding to it.
#
# Non-fatal on a failed lookup — UNKNOWN is printed as its own state, because
# "could not ask" must never render as "fresh". And `ahead_by` of `0` is the
# only value that reads as fresh: a non-numeric answer is UNKNOWN, not zero,
# since `[ "$BEHIND" -eq 0 ]` on an empty string is a bash error and silence
# would otherwise pass for currency.
stale=0
BASE_REF=$(jq -r '.baseRefName // empty' <<<"$ROLLUP")
HEAD_OID=$(jq -r '.headRefOid // empty' <<<"$ROLLUP")
if [ -z "$BASE_REF" ] || [ -z "$HEAD_OID" ]; then
    printf '  %-38s %s\n' "base freshness" "UNKNOWN — PR has no head/base ref in the payload"
else
    BEHIND=$(gh api "repos/$REPO/compare/$HEAD_OID...$BASE_REF" -q '.ahead_by' 2>/dev/null) || BEHIND=""
    if ! [[ "$BEHIND" =~ ^[0-9]+$ ]]; then
        printf '  %-38s %s\n' "base freshness" \
            "UNKNOWN — could not compare ${HEAD_OID:0:9} against $BASE_REF"
    elif [ "$BEHIND" -eq 0 ]; then
        printf '  %-38s %s\n' "base freshness" \
            "FRESH (head ${HEAD_OID:0:9} contains all of $BASE_REF)"
    else
        printf '  %-38s %s\n' "base freshness" \
            "STALE — head ${HEAD_OID:0:9} is behind $BASE_REF by $BEHIND commit(s)"
        stale=1
    fi
fi

green=0; bad=0; waiting=0
for ctx in "${REQUIRED[@]}"; do
    row=$(jq -r --arg c "$ctx" '[.statusCheckRollup[]? | select((.name // .context)==$c)][0] // empty' <<<"$ROLLUP")
    if [ -z "$row" ]; then
        # ABSENT is not pending and not green. Every aggregate scores absence
        # as neither, which is how a PR reads "nearly green" with a third of
        # its gate not yet registered.
        printf '  %-38s ABSENT\n' "$ctx"; waiting=$((waiting+1)); continue
    fi
    st=$(jq -r '.status // "-"' <<<"$row"); cc=$(jq -r '.conclusion // "-"' <<<"$row")
    case "$cc" in
        SUCCESS|SKIPPED) printf '  %-38s %s\n' "$ctx" "$cc"; green=$((green+1));;
        FAILURE|CANCELLED|TIMED_OUT|ACTION_REQUIRED) printf '  %-38s %s  <-- RED\n' "$ctx" "$cc"; bad=$((bad+1));;
        *) printf '  %-38s %s\n' "$ctx" "$st"; waiting=$((waiting+1));;
    esac
done
echo "  ── ${green}/${#REQUIRED[@]} required passing · ${waiting} outstanding · ${bad} red"

# Everything the rollup carries that branch protection does NOT require. Red
# here blocks nothing on GitHub, which is precisely why it needs printing.
REQ_JSON=$(printf '%s\n' "${REQUIRED[@]}" | jq -R . | jq -s .)
other_bad=0; advisory=0
while IFS=$'\t' read -r name cc; do
    [ -z "$name" ] && continue
    if [[ "$name" == *"non-blocking"* ]]; then
        printf '  %-38s %s  (advisory — self-declared, not scored)\n' "$name" "$cc"
        advisory=$((advisory+1))
    else
        printf '  %-38s %s  <-- RED, not required\n' "$name" "$cc"
        other_bad=$((other_bad+1))
    fi
done < <(jq -r --argjson req "$REQ_JSON" '
    .statusCheckRollup[]?
    | (.name // .context) as $n
    | select(($req | index($n)) == null)
    | select((.conclusion // "") | IN("FAILURE","CANCELLED","TIMED_OUT","ACTION_REQUIRED"))
    | "\($n)\t\(.conclusion)"' <<<"$ROLLUP")

if [ "$other_bad" -gt 0 ]; then
    echo "  ── ${other_bad} NON-REQUIRED context(s) red. GitHub will let this merge; that is"
    echo "     not the same as the change being sound. #1454 merged a dead guard selector"
    echo "     this way, with the required set at 9/9."
fi

if [ "$stale" -gt 0 ]; then
    echo "  ── the base is STALE, so every result above was computed against a tree that"
    echo "     is no longer $BASE_REF. Green here does not mean green after merging."
    echo "     Fix with \`npm run merge:main\`, then re-read — do NOT re-run CI, which"
    echo "     replays the same stale merge commit."
fi

# ── Has the GUARD's pinned context list drifted from live protection? (#2643)
#
# `tests/guards/required-checks-always-report.test.ts` answers "can this check
# ever report?" from `ci.yml`, against a PINNED copy of the required contexts —
# and its own docblock names the one thing it cannot tell you: "A required check
# missing from here is invisible to this guard." A test reaches no API, so the
# pin can only go stale silently.
#
# This script already holds the live list, for its own reasons. Comparing the
# two costs one file read and is the only place in the repo where both halves
# are in scope at once.
#
# It WARNS and does not change the exit code, deliberately. "Is this PR
# mergeable" and "is our guard blind" are different questions, and failing the
# first on the second would block an unrelated merge over repo configuration.
# The gate is read before every merge here, so a prominent line is seen.
PIN_FILE="$(dirname "$0")/../tests/guards/required-checks-always-report.test.ts"
if [ -f "$PIN_FILE" ]; then
    # The pinned array, one entry per line. `sed -n` over the REQUIRED_CHECKS
    # block only — the file names several contexts in prose and in self-tests,
    # and matching those would invent drift that is not there.
    PINNED="$(sed -n '/^const REQUIRED_CHECKS = \[/,/^\];/p' "$PIN_FILE" \
        | grep -oE "'[^']+'" | tr -d "'" | sort)"
    LIVE="$(printf '%s\n' "${REQUIRED[@]}" | sort)"
    MISSING="$(comm -23 <(printf '%s\n' "$LIVE") <(printf '%s\n' "$PINNED"))"
    STALE_PIN="$(comm -13 <(printf '%s\n' "$LIVE") <(printf '%s\n' "$PINNED"))"
    if [ -n "$MISSING" ] || [ -n "$STALE_PIN" ]; then
        echo
        echo "  ── PIN DRIFT: required-checks-always-report.test.ts no longer mirrors protection."
        # Read LINE BY LINE. Every context name here contains spaces —
        # `Selector teeth`, `Coverage (≥60%)`, `Docker Build & Scan` — so an
        # unquoted `printf '%s\n' $MISSING` word-splits and prints `Selector`
        # and `teeth` as two separate contexts. Measured while building this:
        # the one job of these lines is to name the context precisely enough to
        # fix, and splitting it names nothing that exists.
        if [ -n "$MISSING" ]; then
            echo "     required but NOT pinned (the guard is BLIND to these):"
            while IFS= read -r c; do [ -n "$c" ] && echo "       $c"; done <<<"$MISSING"
        fi
        if [ -n "$STALE_PIN" ]; then
            echo "     pinned but no longer required (dead entry):"
            while IFS= read -r c; do [ -n "$c" ] && echo "       $c"; done <<<"$STALE_PIN"
        fi
        echo "     Fix REQUIRED_CHECKS in that file. Not a reason to hold this PR."
    fi
fi

[ "$bad" -gt 0 ] && exit 2
[ "$waiting" -gt 0 ] && exit 1
[ "$other_bad" -gt 0 ] && exit 4
[ "$stale" -gt 0 ] && exit 5
exit 0
