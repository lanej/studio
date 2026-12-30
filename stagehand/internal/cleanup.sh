#!/usr/bin/env bash
# Preview or remove idle worktrees for one repository or a project tree.
set -euo pipefail

AGE_HOURS="${WORKTREE_CLEANUP_AGE_HOURS:-24}"
TASK_STALE_HOURS="${WORKTREE_TASK_STALE_HOURS:-24}"
BASE_BRANCH="${WORKTREE_CLEANUP_BASE_BRANCH:-}"
APPLY=0
RECHECK=0
REFRESH=0
WIP_PUSH=0
FORCE=0
ACCEPT_DIRTY=0
ACCEPT_IGNORED=0
ACCEPT_UNMERGED=0
ACCEPT_RECENT=0
JSON=0
INTEGRATED=0
TARGET_WORKTREE=""
MIN_SIZE=""
MIN_SIZE_KIB=""
CONFLICT_FILES=5
target_seen=0
SIZE_CACHE_SECONDS=900
SIZE_CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/git-worktree-cleanup"

usage() {
    cat <<'EOF'
Usage: stagehand prune [OPTIONS] [DIRECTORY]
       stagehand prune [OPTIONS] --worktree PATH
       stagehand prune --all [OPTIONS]

Inside a repository, checks its registered worktrees wherever they live on disk.
Otherwise, discovers repositories recursively below the current directory.
Pass DIRECTORY to scan that project tree from anywhere, e.g. ~/src.
Use --all to inspect previously registered repositories.
Linked checkouts of the same repository are checked only once. Dependency,
build, and managed worktree directories are excluded from repository discovery.
Discovery stops at each repository; repositories nested inside it are excluded.

By default, only idle, clean worktrees merged into their repository's base branch whose
HEAD commit is older than the age threshold are eligible. Primary and locked worktrees are
retained, as are ignored files other than disposable dependency/build caches.
Requires lsof to check for processes using a worktree. Dry-run by default;
eligibility is checked again before removal. Branches are never deleted.
When archive cleanup is enabled, an exact Codex owner archived past the grace
period can qualify under the ordinary prune checks.
Run stagehand config to see the selected file and settings. Use
stagehand config --archive-cleanup on or stagehand config --archive-cleanup off
to change protection. Session titles match paths; stagehand status shows owners.
Missing linked checkouts can appear as remove-registration when Git marks them
prunable and a branch or tag preserves HEAD. Run a missing --worktree target
from a surviving checkout of its repository. Worktree rechecks before apply.
With --integrated, also accepts a named branch whose complete file tree is
identical to the base's file tree.
The branch must retain HEAD, preserving its original commits after squash or
rebase integration. Detached non-ancestor commits are retained.
With --wip-push, idle worktrees can instead be preserved on unique wip/cleanup
branches, including dirty and unmerged work. Only GitHub push URLs owned by
explicitly approved owners are allowed. Changes are committed, pushed, and verified before
removal. The age threshold applies to HEAD before the WIP commit. Ignored
artifacts, locks, active processes, and unfinished Git operations still prevent
cleanup. Dry-run shows the proposed recovery branch without committing or pushing.
Each --accept-* flag relaxes only its named check:
--accept-dirty discards tracked edits, untracked files, and hidden index edits.
--accept-ignored discards ignored artifacts beyond disposable build caches.
--accept-unmerged accepts HEAD retained by the checkout's named local branch.
--accept-recent bypasses the age threshold, including with --wip-push.
--force bypasses all retention checks in bulk or targeted mode, including
tasks, locks, processes, operations, missing optional metadata and merge ancestry.
Minimum HEAD age still applies to live and missing checkouts; unknown ages are
retained unless the threshold is zero (-a 0). --accept-recent does not override
a positive age threshold in force mode. Missing checkouts qualify for registration cleanup even with absent parents.
Primary checkouts, unrelated nested checkouts and changed registration identities
are not removed. Explicit selection filters still apply. Force can discard
unreferenced commits and local files. Preview is the default; add -y to remove.
--force, --accept-dirty, --accept-ignored, and --accept-unmerged exclude
--wip-push. All branches are preserved.

Shows allocated disk usage; the combined reclaimable total includes only
removal candidates. Actual savings may vary with shared filesystem blocks.
STATUS shows the action and accepted conditions observed for that checkout,
e.g. force-remove (dirty,unmerged,recent). Unused exceptions are omitted.
Rows are sorted by disk usage, smallest first; unknown sizes are listed last.
Sizes are cached for 15 minutes under $XDG_CACHE_HOME/git-worktree-cleanup
(default: ~/.cache/git-worktree-cleanup). AGE shows HEAD commit age;
SIZE AGE shows disk-estimate freshness.
--min-size retains checkouts below the requested allocated disk usage.
Size filtering uses fresh measurements, including before removal; unknown
sizes are retained. This filter also applies with --force and --wip-push.
Directory identity changes invalidate cached sizes. Eligibility is never cached.
Terminal progress on stderr shows completed and missing repositories.
NO_COLOR disables color. With --all, skipped paths appear in --json
under missing_repositories. Missing registrations remain in the registry
unless eligible for temporary repository archival.
Checks for unresolved index conflicts and whether unmerged HEADs conflict
with the base branch, without changing working files (requires Git 2.38+).
Below the table, merge conflicts list the top five files by combined changed
lines on HEAD and the base since their common ancestor, with per-side +/- stats.
Binary or unavailable line counts are labeled; omitted files are counted.
CODEX SESSION shows the most recently updated primary conversation matching
the worktree path (or a subdirectory), plus a count of other matches. Reads
Codex's local state database without modifying it; unavailable metadata is labeled.

  -a HOURS   minimum HEAD commit age (default: 24h; env WORKTREE_CLEANUP_AGE_HOURS)
  --task-stale-hours HOURS  label known inactive owners stale (default: 24h;
             env WORKTREE_TASK_STALE_HOURS). Does not release task protection.
  -b BRANCH  base ref for every repository (default: each repository's
             origin/HEAD, else local main/master; env WORKTREE_CLEANUP_BASE_BRANCH)
  --apply, -y  remove eligible checkouts and registrations
  --refresh  remeasure sizes and update their cache entries
  --min-size SIZE  minimum allocated disk usage, e.g. 512M or 1GiB
             K/M/G/T and KiB/MiB/GiB/TiB are binary; KB/MB/GB/TB are decimal.
             Bare values and B are bytes; fractional values are accepted.
  --wip-push preserve work on an explicitly approved remote before removal
  --accept-dirty     discard tracked edits, untracked files, and hidden index edits
  --accept-ignored   discard ignored artifacts beyond disposable build caches
  --accept-unmerged  accept unmerged HEAD retained by the checkout's local branch
  --accept-recent    bypass the age threshold
  --force    bypass retention policy, not minimum HEAD age or selection filters
  --json     emit a structured report for preview or apply
  --worktree PATH  inspect only this registered checkout; excludes DIRECTORY
  --integrated    also accept changes already integrated into the base
  --conflict-files N  maximum files per merge-conflict report (default: 5)
  -h         show this help

Examples:
  stagehand prune --min-size 1GiB ~/src
  stagehand prune --min-size 1GiB -y ~/src
  stagehand prune --accept-dirty --worktree /path/to/checkout
  stagehand prune --accept-dirty -y --worktree /path/to/checkout
  stagehand prune --accept-unmerged --accept-recent ~/src
  stagehand prune --force --worktree /path/to/checkout
  stagehand prune --force -y --worktree /path/to/checkout
  stagehand prune --force ~/src
  stagehand prune --force -y ~/src
EOF
}

parse_min_size() {
    local amount unit multiplier
    [[ "$1" =~ ^([0-9]+([.][0-9]+)?)([[:alpha:]]*)$ ]] || return 1
    amount="${BASH_REMATCH[1]}"
    unit="$(printf '%s' "${BASH_REMATCH[3]}" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
    case "$unit" in
        ""|b) multiplier=1 ;;
        k|kib) multiplier=1024 ;;
        m|mib) multiplier=1048576 ;;
        g|gib) multiplier=1073741824 ;;
        t|tib) multiplier=1099511627776 ;;
        kb) multiplier=1000 ;;
        mb) multiplier=1000000 ;;
        gb) multiplier=1000000000 ;;
        tb) multiplier=1000000000000 ;;
        *) return 1 ;;
    esac
    # WHY: Decimal string arithmetic keeps inclusive thresholds exact at byte boundaries.
    awk -v amount="$amount" -v multiplier="$multiplier" 'BEGIN {
        split(amount, parts, /[.]/)
        decimals = length(parts[2])
        digits = parts[1] parts[2]
        sub(/^0+/, "", digits)
        if (digits == "") digits = "0"
        bytes = ""
        carry = 0
        for (i = length(digits); i > 0; i--) {
            product = substr(digits, i, 1) * multiplier + carry
            bytes = (product % 10) bytes
            carry = int(product / 10)
        }
        if (carry) bytes = sprintf("%.0f", carry) bytes
        quotient = ""
        remainder = 0
        for (i = 1; i <= length(bytes); i++) {
            remainder = remainder * 10 + substr(bytes, i, 1)
            quotient = quotient int(remainder / 1024)
            remainder %= 1024
        }
        sub(/^0+/, "", quotient)
        if (length(quotient) > decimals) {
            whole = substr(quotient, 1, length(quotient) - decimals)
            fraction = substr(quotient, length(quotient) - decimals + 1)
        } else {
            whole = "0"
            fraction = quotient
        }
        if (length(whole) > 16 || (length(whole) == 16 && ("x" whole) > "x9007199254740991")) exit 1
        kib = whole + (fraction ~ /[1-9]/ || remainder > 0)
        if (kib > 9007199254740991) exit 1
        printf "%.0f\n", kib
    }'
}

while getopts ":a:b:yh-:" opt; do
    case "$opt" in
        a) AGE_HOURS="$OPTARG" ;;
        b) BASE_BRANCH="$OPTARG" ;;
        y) APPLY=1 ;;
        h) usage; exit 0 ;;
        -) case "$OPTARG" in
               refresh) REFRESH=1 ;;
               wip-push) WIP_PUSH=1 ;;
               force) FORCE=1 ;;
               accept-dirty) ACCEPT_DIRTY=1 ;;
               accept-ignored) ACCEPT_IGNORED=1 ;;
               accept-unmerged) ACCEPT_UNMERGED=1 ;;
               accept-recent) ACCEPT_RECENT=1 ;;
               json) JSON=1 ;;
               integrated) INTEGRATED=1 ;;
               min-size)
                   [[ "$OPTIND" -le $# ]] || { usage >&2; exit 1; }
                   MIN_SIZE="${!OPTIND}"
                   OPTIND=$(( OPTIND + 1 ))
                   [[ -n "$MIN_SIZE" ]] || { echo "error: min-size requires a size" >&2; exit 1; }
                   ;;
               task-stale-hours)
                   [[ "$OPTIND" -le $# ]] || { usage >&2; exit 1; }
                   TASK_STALE_HOURS="${!OPTIND}"
                   OPTIND=$(( OPTIND + 1 ))
                   ;;
               conflict-files)
                   [[ "$OPTIND" -le $# ]] || { usage >&2; exit 1; }
                   CONFLICT_FILES="${!OPTIND}"
                   OPTIND=$(( OPTIND + 1 ))
                   ;;
               worktree)
                   [[ "$OPTIND" -le $# ]] || { usage >&2; exit 1; }
                   TARGET_WORKTREE="${!OPTIND}"
                   OPTIND=$(( OPTIND + 1 ))
                   [[ -n "$TARGET_WORKTREE" ]] || { usage >&2; exit 1; }
                   ;;
               *) usage >&2; exit 1 ;;
           esac ;;
        *) usage >&2; exit 1 ;;
    esac
done
shift $((OPTIND - 1))
[[ $# -le 1 ]] || { usage >&2; exit 1; }
if [[ "$FORCE" -eq 1 && "$WIP_PUSH" -eq 1 ]]; then
    echo "error: --force excludes --wip-push" >&2
    exit 1
fi
if [[ "$FORCE" -eq 1 ]]; then
    ACCEPT_DIRTY=1 ACCEPT_IGNORED=1 ACCEPT_UNMERGED=1 ACCEPT_RECENT=0
fi
if [[ "$WIP_PUSH" -eq 1 && ( "$ACCEPT_DIRTY" -eq 1 || "$ACCEPT_IGNORED" -eq 1 || "$ACCEPT_UNMERGED" -eq 1 ) ]]; then
    echo "error: --accept-dirty, --accept-ignored, and --accept-unmerged exclude --wip-push" >&2
    exit 1
fi
if [[ "$JSON" -eq 1 && "$APPLY" -eq 1 ]]; then
    echo "error: the cleanup engine only inspects in JSON mode" >&2
    exit 1
fi
[[ "$AGE_HOURS" =~ ^[0-9]{1,15}$ ]] \
    || { echo "error: age must be a nonnegative integer of at most 15 digits" >&2; exit 1; }
[[ "$TASK_STALE_HOURS" =~ ^[0-9]{1,6}$ ]] \
    || { echo "error: task-stale-hours must be a nonnegative integer up to 999999" >&2; exit 1; }
export WORKTREE_MANAGER_TASK_STALE_HOURS="$(( 10#$TASK_STALE_HOURS ))"
if [[ -n "$MIN_SIZE" ]] && ! MIN_SIZE_KIB="$(parse_min_size "$MIN_SIZE")"; then
    echo "error: invalid or too-large min-size; use a nonnegative size such as 512M or 1GiB" >&2
    exit 1
fi
[[ "$CONFLICT_FILES" =~ ^[0-9]{1,6}$ ]] \
    || { echo "error: conflict-files must be a nonnegative integer up to 999999" >&2; exit 1; }
CONFLICT_FILES=$(( 10#$CONFLICT_FILES ))
SCAN_TREE=1
if [[ -n "$TARGET_WORKTREE" ]]; then
    [[ $# -eq 0 ]] || { echo "error: --worktree excludes DIRECTORY" >&2; exit 1; }
    if [[ ! -e "$TARGET_WORKTREE" && ! -L "$TARGET_WORKTREE" ]]; then
        if [[ "$FORCE" -eq 1 ]]; then
            TARGET_WORKTREE="$("$WORKTREE_MANAGER_EXECUTABLE" internal-force-path "$TARGET_WORKTREE")" || exit 1
        else
            target_parent="$(cd -- "$(dirname -- "$TARGET_WORKTREE")" 2>/dev/null && pwd -P)" || {
                echo "error: the missing worktree's parent directory is unavailable" >&2
                exit 1
            }
            TARGET_WORKTREE="$target_parent/$(basename -- "$TARGET_WORKTREE")"
        fi
        ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
            echo "error: inspect a missing worktree from a surviving checkout of its repository" >&2
            exit 1
        }
    else
        TARGET_WORKTREE="$(cd "$TARGET_WORKTREE" && pwd -P)"
        ROOT="$(git -C "$TARGET_WORKTREE" rev-parse --show-toplevel)"
        [[ "$ROOT" == "$TARGET_WORKTREE" ]] || { echo "error: specify the checkout root" >&2; exit 1; }
    fi
    SCAN_TREE=0
elif [[ $# -eq 0 ]] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    ROOT="$(git rev-parse --show-toplevel)"
    SCAN_TREE=0
else
    ROOT="${1:-$PWD}"
fi
[[ -d "$ROOT" ]] || { echo "error: not a directory: $ROOT" >&2; exit 1; }
ROOT="$(cd "$ROOT" && pwd -P)"
REQUESTED_BASE="$BASE_BRANCH"
AGE_SECONDS=$(( 10#$AGE_HOURS * 3600 ))
NOW=$(date +%s)

presentation="${WORKTREE_MANAGER_PRESENTATION:-0}"
if [[ "$presentation" == 1 ]]; then
    # Descriptor 3 is reused by conflict inspection; reserve a separate event channel.
    exec 9>&3 3>&-
fi

if [[ "$JSON" -eq 0 && "$presentation" == 0 ]]; then
    if [[ "$APPLY" -eq 1 ]]; then
        echo "Applying cleanup."
    else
        echo "Dry-run (pass -y to remove)."
    fi
    echo
fi

to_remove=() removal_repos=() removal_bases=() removal_primaries=()
removal_urls=() removal_branches=() removal_stale_heads=() removal_force_heads=()
repositories=() repository_ids=() scan_bases=() scan_ids=() scan_listings=()
repositories_checked=0 errors=0
row_status=() row_reason=() row_size=() row_path=()
row_action=() row_accepted_conditions=() row_task_protection=()
row_repo=() row_repo_full=() row_base=()
row_age=() row_age_seconds=()
row_codex=()
row_size_age=()
row_push=()
row_kib=() row_registration_head=()
status_width=6 reason_width=6 size_width=11
repo_width=10 base_width=4 size_age_width=8
age_width=8
codex_width=13
push_width=7
reclaim_kib=0 unknown_sizes=0
GREEN="" YELLOW="" CYAN="" RED="" MAGENTA="" BLUE="" GRAY="" RESET=""
if [[ -t 1 && -z "${NO_COLOR+x}" && "${TERM:-dumb}" != dumb ]]; then
    GREEN=$'\033[32m' YELLOW=$'\033[33m' CYAN=$'\033[36m' RESET=$'\033[0m'
    RED=$'\033[31m' MAGENTA=$'\033[35m' BLUE=$'\033[34m' GRAY=$'\033[90m'
fi

cache_ready=0
stat_args=(-c '%d:%i:%W')
if [[ ! -L "$SIZE_CACHE_DIR" ]] \
    && (umask 077; mkdir -p "$SIZE_CACHE_DIR" 2>/dev/null) \
    && [[ -O "$SIZE_CACHE_DIR" && -w "$SIZE_CACHE_DIR" ]]; then
    cache_ready=1
fi

checked_worktrees=0
missing_repositories=0
scratch="$(mktemp -d "${TMPDIR:-/tmp}/worktree-cleanup.XXXXXX")"

# Preview workers never share mutable scratch files or alter registration state.
activity_file="$scratch/activity"
cleanup_run_id="${scratch##*.}"
preview_limit="${WORKTREE_MANAGER_PREVIEW_WORKERS:-8}"
[[ "$preview_limit" =~ ^[1-8]$ ]] || preview_limit=8
preview_active=0
preview_count=0
preview_next=0
preview_pids=() preview_ids=() preview_paths=() preview_repos=() preview_bases=()

# Fixed-arity NUL records keep arbitrary checkout paths and titles lossless.
# Only the parent engine writes, so concurrent workers cannot interleave frames.
report_event() {
    [[ "$presentation" == 1 ]] || return 0
    printf '%s\0' "$@" >&9 || true
}

progress_columns=0
progress_active=0
progress_rows=0
live_lines=0
live_start=0
live_header="Worktrees — status / HEAD age / disk usage"
live_paths=() live_results=()
registered_live=0
progress_fill="" progress_missing="" progress_reset=""
if [[ -t 2 && "${TERM:-dumb}" != dumb && "$JSON" -eq 0 ]]; then
    read -r progress_rows progress_columns < <(stty size <&2 2>/dev/null) || progress_columns=80
    [[ "$progress_rows" =~ ^[1-9][0-9]*$ ]] || progress_rows=24
    [[ "$progress_columns" =~ ^[1-9][0-9]*$ ]] || progress_columns=80
    if [[ -z "${NO_COLOR+x}" ]]; then
        progress_fill=$'\033[36m' progress_missing=$'\033[33m' progress_reset=$'\033[0m'
    fi
fi

clear_progress() {
    if (( live_lines )); then
        printf '\033[%sA\r\033[J' "$live_lines" >&2
        live_lines=0
    fi
    if (( progress_active )); then
        printf '\r\033[K' >&2
        progress_active=0
    fi
}

show_progress() {
    if [[ "$presentation" == 1 ]]; then
        report_event phase "$1"
        return 0
    fi
    (( progress_columns )) || return 0
    printf '\r\033[K%s%s' "${1:0:progress_columns-1}" "${2:-}" >&2
    progress_active=1
}

repository_progress() {
    if [[ "$presentation" == 1 ]]; then
        report_event repositories "$1" "$2" "$3" "$missing_repositories"
        return 0
    fi
    (( progress_columns && $3 && !live_lines )) || return 0
    local phase="$1" done_count="$2" total="$3" label count
    local detail="" missing="" skipped=0 width filled complete absent pending
    printf -v count '%*s/%s' "${#total}" "$done_count" "$total"
    label="$phase repositories $count"
    if [[ "$phase" == Scanning ]]; then
        detail="  $checked_worktrees worktrees"
        (( checked_worktrees != 1 )) || detail="  1 worktree"
    fi
    if (( missing_repositories )); then
        missing="  $missing_repositories missing"
    fi

    # Keep the bar on one line. Counts stay readable even without color.
    width=$(( progress_columns - ${#label} - ${#detail} - ${#missing} - 4 ))
    if (( width < 6 )); then
        if [[ "$phase" == Scanning ]]; then
            label="Scan $count"
            detail="  $checked_worktrees wt"
        else
            label="Find $count"
        fi
        width=$(( progress_columns - ${#label} - ${#detail} - ${#missing} - 4 ))
    fi
    if (( width < 6 )); then
        detail="" missing=""
        width=$(( progress_columns - ${#label} - 4 ))
    fi
    if (( width < 1 )); then
        show_progress "$label"
        return
    fi
    (( width <= 24 )) || width=24
    filled=$(( done_count * width / total ))
    if [[ "$phase" == Discovering ]] && (( missing_repositories )); then
        skipped=$(( (missing_repositories * width + total - 1) / total ))
        (( skipped <= filled )) || skipped=$filled
    fi
    printf -v complete '%*s' "$(( filled - skipped ))" ''
    printf -v absent '%*s' "$skipped" ''
    printf -v pending '%*s' "$(( width - filled ))" ''
    local bar="${progress_fill}${complete// /█}${progress_missing}${absent// /▒}${progress_reset}${pending// /░}"
    show_progress "$label" " [$bar]$detail${progress_missing}$missing${progress_reset}"
}

# Keep a bounded terminal window rather than scrolling one progress line per
# check. Full rows remain in the final, sorted report (and JSON is unchanged).
live_row() {
    local i="$1" name line path_width=$(( progress_columns / 3 ))
    if [[ "$registered_live" -eq 1 ]]; then
        printf -v name '%q' "${live_paths[i]}"
    else
        printf -v name '%q' "${live_paths[i]#"$REPOSITORY"/}"
    fi
    if (( ${#name} > path_width )); then
        name="…${name: -$(( path_width - 1 ))}"
    fi
    printf -v line '%-*s  %s' "$path_width" "$name" "${live_results[i]:-pending}"
    printf '%s\033[K' "${line:0:progress_columns-1}" >&2
}

live_render() {
    local current="$1" total="${#live_paths[@]}" start=0 limit=$(( progress_rows - 3 )) i
    (( total && limit > 0 && progress_columns >= 48 )) || return 0
    if (( current >= limit )); then
        start=$(( current - limit + 1 ))
    fi
    clear_progress
    live_start="$start"
    printf '%s\033[K\n' "${live_header:0:progress_columns-1}" >&2
    live_lines=1
    for (( i=start; i<total && i<start+limit; i++ )); do
        live_row "$i"
        printf '\n' >&2
        live_lines=$(( live_lines + 1 ))
    done
}

live_add() {
    if [[ "$presentation" == 1 ]]; then
        report_event pending "$1" "${2:-${REPOSITORY:-}}"
        return 0
    fi
    local known
    for known in ${live_paths[@]+"${live_paths[@]}"}; do
        [[ "$known" != "$1" ]] || return 0
    done
    live_paths+=("$1")
    live_results+=("pending")
}

live_begin() {
    if [[ "$presentation" == 1 ]]; then
        local field candidate
        while IFS= read -r -d '' field; do
            case "$field" in
                worktree\ *)
                    candidate="${field#worktree }"
                    [[ "$candidate" != "$REPOSITORY" ]] || continue
                    [[ -z "$TARGET_WORKTREE" || "$candidate" == "$TARGET_WORKTREE" ]] || continue
                    live_add "$candidate" "$REPOSITORY"
                    ;;
            esac
        done < "$1"
        return 0
    fi
    (( progress_columns )) || return 0
    local field candidate
    if [[ "$registered_live" -eq 0 ]]; then
        live_paths=() live_results=()
    fi
    while IFS= read -r -d '' field; do
        case "$field" in
            worktree\ *)
                candidate="${field#worktree }"
                [[ "$candidate" != "$REPOSITORY" ]] || continue
                [[ -z "$TARGET_WORKTREE" || "$candidate" == "$TARGET_WORKTREE" ]] || continue
                if [[ "$registered_live" -eq 1 ]]; then
                    live_add "$candidate"
                else
                    live_paths+=("$candidate")
                    live_results+=("pending")
                fi
                ;;
        esac
    done < "$1"
    live_render 0
}

live_worktree() {
    if [[ "$presentation" == 1 ]]; then
        # Eligibility values are emitted as a structured row, not this legacy detail.
        if [[ "$2" == checking ]]; then
            report_event checking "$1" "$REPOSITORY" "$BASE_BRANCH"
        fi
        return 0
    fi
    (( progress_columns && ${#live_paths[@]} )) || return 0
    local i
    for (( i=0; i<${#live_paths[@]}; i++ )); do
        if [[ "${live_paths[i]}" == "$1" ]]; then
            live_results[i]="$2"
            local offset=$(( i - live_start + 1 )) distance
            if (( live_lines && offset > 0 && offset < live_lines )); then
                distance=$(( live_lines - offset ))
                printf '\033[%sA\r' "$distance" >&2
                live_row "$i"
                printf '\033[%sB\r' "$distance" >&2
            else
                live_render "$i"
            fi
            return 0
        fi
    done
}

# Invoked by the EXIT trap.
# shellcheck disable=SC2329
cleanup() {
    local pid
    for pid in ${preview_pids[@]+"${preview_pids[@]}"}; do
        [[ -z "$pid" ]] || kill "$pid" 2>/dev/null || true
    done
    for pid in ${preview_pids[@]+"${preview_pids[@]}"}; do
        [[ -z "$pid" ]] || wait "$pid" 2>/dev/null || true
    done
    clear_progress
    rm -r -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

check_worktree() {
    if [[ -n "$TARGET_WORKTREE" ]]; then
        [[ "$1" == "$TARGET_WORKTREE" ]] || return 0
        target_seen=1
    fi
    [[ "$1" == "$PRIMARY_WORKTREE" ]] && return 0
    checked_worktrees=$(( checked_worktrees + 1 ))
    repository_progress Scanning "$repositories_checked" "${#repositories[@]}"
    if [[ "$APPLY" -eq 0 ]]; then
        preview_enqueue "$@"
        return 0
    fi
    live_worktree "$1" "checking"
    local previous_rows="${#row_status[@]}"
    if [[ ! -e "$1" && ! -L "$1" ]]; then
        evaluate_stale "$@"
    elif [[ -n "$BASE_BRANCH" || "$WIP_PUSH" -eq 1 || "$FORCE" -eq 1 ]]; then
        evaluate "$@"
    fi
    if (( ${#row_status[@]} > previous_rows )); then
        live_worktree "$1" "${row_task_protection[previous_rows]:-${row_reason[previous_rows]}} / ${row_age[previous_rows]} / ${row_size[previous_rows]}"
    else
        live_worktree "$1" "retained"
    fi
}

human_size() {
    awk -v kib="$1" 'BEGIN {
        split("KiB MiB GiB TiB PiB", units, " ")
        i = 1
        while (kib >= 1024 && i < 5) { kib /= 1024; i++ }
        printf "%.1f %s", kib, units[i]
    }'
}

human_age() {
    local seconds="$1" prefix=""
    if (( seconds < 0 )); then
        prefix="in "
        seconds=$(( -seconds ))
    fi
    if (( seconds >= 31536000 )); then
        printf '%s%sy %sd' "$prefix" "$(( seconds / 31536000 ))" "$(( seconds % 31536000 / 86400 ))"
    elif (( seconds >= 86400 )); then
        printf '%s%sd %sh' "$prefix" "$(( seconds / 86400 ))" "$(( seconds % 86400 / 3600 ))"
    elif (( seconds >= 3600 )); then
        printf '%s%sh %sm' "$prefix" "$(( seconds / 3600 ))" "$(( seconds % 3600 / 60 ))"
    elif (( seconds >= 60 )); then
        printf '%s%sm %ss' "$prefix" "$(( seconds / 60 ))" "$(( seconds % 60 ))"
    else
        printf '%s%ss' "$prefix" "$seconds"
    fi
}

size_cache_file() {
    local key
    CACHE_FILE=""
    [[ "$cache_ready" -eq 1 ]] || return 0
    if [[ "$APPLY" == 0 && "$1" == "${path:-}" && "${scan_size_key:-}" =~ ^[0-9a-f]{40}$ ]]; then
        CACHE_FILE="$SIZE_CACHE_DIR/$scan_size_key"
        return 0
    fi
    if key="$(printf '%s' "$1" | git hash-object --stdin 2>/dev/null)" \
        && [[ "$key" =~ ^[0-9a-f]{40,64}$ ]]; then
        CACHE_FILE="$SIZE_CACHE_DIR/$key"
    fi
}

measure_size() {
    local path="$1" fresh="${2:-0}" canonical identity="" when kib version saved_at saved_identity saved_kib extra elapsed temp
    MEASURED_KIB="" MEASURED_AGE="-"
    canonical="$(cd "$path" 2>/dev/null && pwd -P)" || canonical="$path"
    size_cache_file "$canonical"
    if [[ ! -d "$path" ]]; then
        [[ -z "$CACHE_FILE" ]] || rm -f -- "$CACHE_FILE" 2>/dev/null || true
        return 0
    fi
    # Probe the installed stat, since macOS can have GNU tools first on PATH.
    if ! identity="$(stat -L "${stat_args[@]}" "$canonical" 2>/dev/null)"; then
        if identity="$(stat -L -f '%d:%i:%B' "$canonical" 2>/dev/null)"; then
            stat_args=(-f '%d:%i:%B')
        else
            identity=""
        fi
    fi
    when="$(date +%s)"
    if [[ "$REFRESH" -eq 0 && "$fresh" -eq 0 && -n "$identity" && -n "$CACHE_FILE" \
        && -f "$CACHE_FILE" && ! -L "$CACHE_FILE" ]] \
        && IFS=' ' read -r version saved_at saved_identity saved_kib extra 2>/dev/null < "$CACHE_FILE" \
        && [[ "$version" == v1 && "$saved_identity" == "$identity" && -z "$extra" \
        && "$saved_at" =~ ^[0-9]{1,12}$ && "$saved_kib" =~ ^[0-9]{1,15}$ ]]; then
        elapsed=$(( when - 10#$saved_at ))
        if (( elapsed >= 0 && elapsed < SIZE_CACHE_SECONDS )); then
            MEASURED_KIB=$(( 10#$saved_kib ))
            if (( elapsed < 60 )); then
                MEASURED_AGE="cached ${elapsed}s"
            else
                MEASURED_AGE="cached $(( elapsed / 60 ))m"
            fi
            return 0
        fi
    fi
    # A failed refresh must not leave a previously valid estimate reusable.
    [[ -z "$CACHE_FILE" ]] || rm -f -- "$CACHE_FILE" 2>/dev/null || true
    if kib="$(du -sk "$canonical" 2>/dev/null)" && [[ "${kib%%[[:space:]]*}" =~ ^[0-9]+$ ]]; then
        MEASURED_KIB="${kib%%[[:space:]]*}"
        MEASURED_AGE="fresh"
        # Cache writes are optional and atomic; a failed write never affects cleanup.
        if [[ -n "$identity" && -n "$CACHE_FILE" && ! -L "$CACHE_FILE" && ! -d "$CACHE_FILE" ]] \
            && temp="$(mktemp "$SIZE_CACHE_DIR/.size.XXXXXX" 2>/dev/null)"; then
            if ! printf 'v1 %s %s %s\n' "$when" "$identity" "$MEASURED_KIB" > "$temp" \
                || ! mv -f -- "$temp" "$CACHE_FILE" 2>/dev/null; then
                rm -f -- "$temp" 2>/dev/null || true
            fi
        fi
    fi
    return 0
}

add_row() {
    local size="$3" repo="${5:-${REPOSITORY:-$4}}" base="${6:-${BASE_BRANCH:--}}" size_age="${7:--}" push="${8:--}" kib="${9:-}"
    local age_seconds="${10:-}" age="-"
    local accepted="${11:-}" status="$1"
    [[ -z "$accepted" ]] || status+=" ($accepted)"
    local codex="-"
    if [[ "$codex_metadata" == available ]]; then
        printf '%s\0' "$4" >> "$scratch/session-paths"
    elif [[ "$codex_metadata" == unavailable ]]; then
        codex="unavailable"
    fi
    [[ -z "$age_seconds" ]] || age="$(human_age "$age_seconds")"
    local full_repo="$repo"
    [[ "$repo" != "$ROOT"/* ]] || repo="${repo#"$ROOT"/}"
    if [[ "$size" == - && "${preview_importing:-0}" == 0 ]]; then
        measure_size "$4"
        size_age="$MEASURED_AGE"
        kib="$MEASURED_KIB"
        if [[ -n "$MEASURED_KIB" ]]; then
            size="$(human_size "$MEASURED_KIB")"
        elif [[ -d "$4" ]]; then
            size="unknown"
        fi
    fi
    row_action+=("$1") row_status+=("$status") row_accepted_conditions+=("$accepted")
    row_reason+=("$2") row_size+=("$size") row_path+=("$4")
    local protection="" display_reason="$2"
    if [[ "$2" == "active task" ]]; then
        protection="${CHECK_TASK_PROTECTION:-managed task protected}"
        display_reason="$protection"
    fi
    row_task_protection+=("$protection")
    row_repo+=("$repo") row_repo_full+=("$full_repo") row_base+=("$base")
    row_age+=("$age") row_age_seconds+=("$age_seconds")
    row_codex+=("$codex")
    row_size_age+=("$size_age")
    row_push+=("$push")
    row_kib+=("$kib") row_registration_head+=("${12:-}")
    (( ${#push} > push_width )) && push_width=${#push}
    (( ${#age} > age_width )) && age_width=${#age}
    (( ${#codex} > codex_width )) && codex_width=${#codex}
    (( ${#size_age} > size_age_width )) && size_age_width=${#size_age}
    (( ${#repo} > repo_width )) && repo_width=${#repo}
    (( ${#base} > base_width )) && base_width=${#base}
    (( ${#status} > status_width )) && status_width=${#status}
    (( ${#display_reason} > reason_width )) && reason_width=${#display_reason}
    (( ${#size} > size_width )) && size_width=${#size}
    if [[ "${preview_worker_running:-0}" == 0 && "${preview_importing:-0}" == 0 ]]; then
        report_row "$(( ${#row_status[@]} - 1 ))"
    fi
    return 0
}

report_row() {
    local i="$1"
    [[ "$presentation" == 1 ]] || return 0
    report_event row "${row_path[i]}" "${row_repo_full[i]}" "${row_base[i]}" "${row_status[i]}" \
        "${row_task_protection[i]:-${row_reason[i]}}" "${row_age[i]}" "${row_size[i]}" "${row_size_age[i]}" \
        "${row_codex[i]}" "${row_push[i]}" "${row_action[i]}" "${row_kib[i]}"
}

report_summary() {
    [[ "$presentation" == 1 ]] || return 0
    local i details
    for (( i=0; i<${#row_status[@]}; i++ )); do
        report_row "$i"
        if [[ -f "$scratch/conflicts-$i.txt" ]]; then
            details="$(cat "$scratch/conflicts-$i.txt")"
            report_event conflict "${row_path[i]}" "${row_repo_full[i]}" "$details"
        fi
    done
    report_event summary "$repositories_checked" "$checked_worktrees" "${#to_remove[@]}" "$reclaim_kib" "$unknown_sizes" "$errors"
}

load_codex_sessions() {
    local directory="${CODEX_HOME:-$HOME/.codex}" database="" file version newest=-1
    codex_metadata="absent"
    for file in "$directory"/state_*.sqlite; do
        [[ -f "$file" ]] || continue
        version="${file##*/state_}" version="${version%.sqlite}"
        [[ "$version" =~ ^[0-9]{1,6}$ ]] || continue
        if (( 10#$version > newest )); then
            newest=$(( 10#$version ))
            database="$file"
        fi
    done
    [[ -n "$database" ]] || return 0
    codex_metadata="unavailable"
    command -v sqlite3 >/dev/null 2>&1 || return 0
    # Hex keeps tabs/newlines in titles from becoming record delimiters.
    # Modern Codex stores the sidebar title in name; older schemas use title.
    if ! sqlite3 -readonly -noheader -separator $'\t' "$database" \
        "SELECT hex(rtrim(cwd, '/')), hex(coalesce(nullif(trim(name), ''), title)),
                hex(id), updated_at, archived
         FROM threads WHERE source NOT LIKE '%subagent%'
         ORDER BY updated_at DESC, id ASC;" > "$scratch/codex-raw" 2>/dev/null; then
        if ! sqlite3 -readonly -noheader -separator $'\t' "$database" \
            "SELECT hex(rtrim(cwd, '/')), hex(title), hex(id), updated_at, archived
             FROM threads WHERE source NOT LIKE '%subagent%'
             ORDER BY updated_at DESC, id ASC;" > "$scratch/codex-raw" 2>/dev/null; then
            return 0
        fi
    fi
    codex_metadata="available"
}

load_session_titles() {
    local i=0 title
    [[ "$codex_metadata" == available && ${#row_path[@]} -gt 0 ]] || return 0
    "$WORKTREE_MANAGER_EXECUTABLE" internal-cleanup-sessions "$scratch" > "$scratch/titles"
    while IFS= read -r -d '' title; do
        row_codex[i]="$title"
        (( ${#title} <= codex_width )) || codex_width=${#title}
        i=$(( i + 1 ))
    done < "$scratch/titles"
}

conflict_stats() {
    local ref="$1" side="$2" record added deleted file i
    if ! git --literal-pathspecs -C "$REPOSITORY" diff --numstat -z --no-renames \
        --no-ext-diff --no-textconv "$conflict_ancestor" "$ref" -- "${conflict_paths[@]}" \
        > "$scratch/conflict-stats" 2>/dev/null; then
        return 1
    fi
    while IFS= read -r -d '' record; do
        added="${record%%$'\t'*}" record="${record#*$'\t'}"
        deleted="${record%%$'\t'*}" file="${record#*$'\t'}"
        [[ "$added" =~ ^[0-9]+$ && "$deleted" =~ ^[0-9]+$ ]] \
            || [[ "$added" == - && "$deleted" == - ]] || return 1
        for (( i=0; i<${#conflict_paths[@]}; i++ )); do
            [[ "${conflict_paths[i]}" == "$file" ]] || continue
            if [[ "$side" == head ]]; then
                conflict_head_added[i]="$added" conflict_head_deleted[i]="$deleted"
            else
                conflict_base_added[i]="$added" conflict_base_deleted[i]="$deleted"
            fi
            break
        done
    done < "$scratch/conflict-stats"
}

print_conflict_count() {
    local value="$1" color="$2" reset="$RESET"
    case "$value" in
        -) value="binary"; color="$CYAN" ;;
        '?') value="n/a"; color="$YELLOW" ;;
        0) color="" reset="" ;;
    esac
    printf '%s%8s%s' "$color" "$value" "$reset"
}

collect_conflicts() {
    local path="$1" index="${#row_status[@]}" tree file i value score shown=0 display
    local conflict_paths=() conflict_head_added=() conflict_head_deleted=()
    local conflict_base_added=() conflict_base_deleted=() conflict_ancestor="" note=""
    # --name-only --no-messages -z emits a tree OID followed by unique paths.
    # Keep NUL delimiters through parsing; filenames may contain tabs/newlines.
    exec 3< "$scratch/merge-tree"
    if ! IFS= read -r -d '' tree <&3 || [[ ! "$tree" =~ ^[0-9a-f]{40,64}$ ]]; then
        exec 3<&-
        printf '\nMerge conflicts: %s\n  File details unavailable.\n' "$path" > "$scratch/conflicts-$index.txt"
        return 0
    fi
    while IFS= read -r -d '' file <&3; do
        [[ -n "$file" ]] || continue
        conflict_paths+=("$file")
        conflict_head_added+=(0) conflict_head_deleted+=(0)
        conflict_base_added+=(0) conflict_base_deleted+=(0)
    done
    exec 3<&-
    if (( ${#conflict_paths[@]} == 0 )); then
        note="Git reported merge conflicts without a file list."
    elif ! conflict_ancestor="$(git -C "$REPOSITORY" merge-base --all "$CHECK_CONFLICT_BASE" "$CHECK_CONFLICT_HEAD" 2>/dev/null)" \
        || [[ ! "$conflict_ancestor" =~ ^[0-9a-f]{40,64}$ ]]; then
        note="Line stats unavailable: no single common ancestor."
        conflict_ancestor=""
    elif ! conflict_stats "$CHECK_CONFLICT_HEAD" head \
        || ! conflict_stats "$CHECK_CONFLICT_BASE" base; then
        note="Line stats unavailable: git diff failed."
    fi
    : > "$scratch/conflict-order"
    for (( i=0; i<${#conflict_paths[@]}; i++ )); do
        if [[ -n "$note" ]]; then
            conflict_head_added[i]="?" conflict_head_deleted[i]="?"
            conflict_base_added[i]="?" conflict_base_deleted[i]="?"
        fi
        score=0
        for value in "${conflict_head_added[i]}" "${conflict_head_deleted[i]}" \
            "${conflict_base_added[i]}" "${conflict_base_deleted[i]}"; do
            [[ ! "$value" =~ ^[0-9]+$ ]] || score=$(( score + value ))
        done
        # Merge-tree may invent a path when resolving a directory/file clash.
        # Its absence in every input is not evidence of zero changed lines.
        if [[ -z "$note" && "$score" -eq 0 && "${conflict_head_added[i]}" == 0 \
            && "${conflict_base_added[i]}" == 0 ]] \
            && ! git -C "$REPOSITORY" cat-file -e "$CHECK_CONFLICT_HEAD:${conflict_paths[i]}" 2>/dev/null \
            && ! git -C "$REPOSITORY" cat-file -e "$CHECK_CONFLICT_BASE:${conflict_paths[i]}" 2>/dev/null \
            && ! git -C "$REPOSITORY" cat-file -e "$conflict_ancestor:${conflict_paths[i]}" 2>/dev/null; then
            conflict_head_added[i]="?" conflict_head_deleted[i]="?"
            conflict_base_added[i]="?" conflict_base_deleted[i]="?"
        fi
        printf '%s\t%s\n' "$score" "$i" >> "$scratch/conflict-order"
    done
    LC_ALL=C sort -t $'\t' -k1,1nr -k2,2n "$scratch/conflict-order" > "$scratch/conflict-sorted"
    printf '%s\0' "${#conflict_paths[@]}" "$CHECK_CONFLICT_HEAD" "$CHECK_CONFLICT_BASE" \
        "$conflict_ancestor" "$note" > "$scratch/conflicts-$index.data"
    {
        printf '\n%sMerge conflicts:%s %s\n' "$RED" "$RESET" "$path"
        printf '  HEAD vs %s; +/- lines since the common ancestor.\n' "$BASE_BRANCH"
        [[ -z "$note" ]] || printf '  %s\n' "$note"
        printf '  %s%8s  %8s  %8s  %8s  %s%s\n' "$CYAN" "HEAD +" "HEAD -" "BASE +" "BASE -" FILE "$RESET"
        while IFS=$'\t' read -r score i; do
            (( shown < CONFLICT_FILES )) || break
            display="${conflict_paths[i]}"
            [[ ! "$display" =~ [[:cntrl:]] ]] || printf -v display '%q' "$display"
            printf '  '
            print_conflict_count "${conflict_head_added[i]}" "$GREEN"
            printf '  '
            print_conflict_count "${conflict_head_deleted[i]}" "$RED"
            printf '  '
            print_conflict_count "${conflict_base_added[i]}" "$GREEN"
            printf '  '
            print_conflict_count "${conflict_base_deleted[i]}" "$RED"
            printf '  %s\n' "$display"
            printf '%s\0' "${conflict_paths[i]}" "${conflict_head_added[i]}" \
                "${conflict_head_deleted[i]}" "${conflict_base_added[i]}" \
                "${conflict_base_deleted[i]}" >> "$scratch/conflicts-$index.data"
            shown=$(( shown + 1 ))
        done < "$scratch/conflict-sorted"
        printf '  Showing %s of %s conflicting files' "$shown" "${#conflict_paths[@]}"
        (( shown == ${#conflict_paths[@]} )) \
            || printf '; %s more omitted (use --conflict-files N)' "$(( ${#conflict_paths[@]} - shown ))"
        printf '.\n'
    } > "$scratch/conflicts-$index.txt"
}

print_rows() {
    printf '%s%-*s  %-*s  %-*s  %-*s  %-*s  %*s  %-*s  ' "$CYAN" "$repo_width" REPOSITORY "$base_width" BASE "$status_width" STATUS "$reason_width" REASON "$age_width" "HEAD AGE" "$size_width" "DISK USAGE" "$size_age_width" "SIZE AGE"
    [[ "$WIP_PUSH" -eq 0 ]] || printf '%-*s  ' "$push_width" "PUSH TO"
    printf '%-*s  ' "$codex_width" "CODEX SESSION"
    printf '%s%s\n' PATH "$RESET"
    local i color status_color unknown _unknown _kib protected=0 display_reason
    # Sort numeric KiB rather than rounded display strings, preserving discovery
    # order for ties. Only reporting order changes; removal plans stay intact.
    for (( i=0; i<${#row_status[@]}; i++ )); do
        unknown=0
        [[ -n "${row_kib[i]}" ]] || unknown=1
        printf '%s\t%s\t%s\n' "$unknown" "${row_kib[i]:-0}" "$i"
    done > "$scratch/row-order"
    LC_ALL=C sort -t $'\t' -k1,1n -k2,2n -k3,3n "$scratch/row-order" > "$scratch/sorted-rows"
    while IFS=$'\t' read -r _unknown _kib i; do
        case "${row_reason[i]}" in
            "active task") color="$GRAY"; protected=1 ;;
            merged,*) color="$GREEN" ;;
            dirty) color="$YELLOW" ;;
            "not merged") color="$MAGENTA" ;;
            locked) color="$BLUE" ;;
            "too new") color="$CYAN" ;;
            *failed|*unavailable|"unresolved conflicts"|"merge conflicts") color="$RED" ;;
            *) color="$GRAY" ;;
        esac
        status_color="$YELLOW"
        case "${row_action[i]}" in remove|force-remove|wip-push|remove-registration) status_color="$GREEN" ;; esac
        [[ -z "${row_accepted_conditions[i]}" ]] || status_color="$YELLOW"
        [[ "${row_action[i]}" != error ]] || status_color="$RED"
        display_reason="${row_task_protection[i]:-${row_reason[i]}}"
        printf '%-*s  %-*s  %s%-*s%s  %s%-*s%s  %-*s  %*s  %-*s  ' "$repo_width" "${row_repo[i]}" "$base_width" "${row_base[i]}" "$status_color" "$status_width" "${row_status[i]}" "$RESET" "$color" "$reason_width" "$display_reason" "$RESET" "$age_width" "${row_age[i]}" "$size_width" "${row_size[i]}" "$size_age_width" "${row_size_age[i]}"
        [[ "$WIP_PUSH" -eq 0 ]] || printf '%-*s  ' "$push_width" "${row_push[i]}"
        printf '%-*s  ' "$codex_width" "${row_codex[i]}"
        printf '%s\n' "${row_path[i]}"
    done < "$scratch/sorted-rows"
    if (( protected )) && [[ "$codex_metadata" != absent ]]; then
        printf '\nCheck task owners with stagehand status. Codex session titles match paths only.\n'
        if [[ -n ${WORKTREE_MANAGER_ARCHIVE_DISABLED:-} ]]; then
            printf 'Codex archive cleanup is off. Run stagehand config --archive-cleanup on to enable it.\n'
        else
            printf 'Run stagehand config to check archive cleanup and its grace period.\n'
        fi
    fi
    while IFS=$'\t' read -r _unknown _kib i; do
        [[ ! -f "$scratch/conflicts-$i.txt" ]] || cat "$scratch/conflicts-$i.txt"
    done < "$scratch/sorted-rows"
}

print_json() {
    local i
    : > "$scratch/json-rows"
    for (( i=0; i<${#row_status[@]}; i++ )); do
        printf '%s\0' "${row_action[i]}" "${row_reason[i]}" "${row_path[i]}" \
            "${row_repo[i]}" "${row_base[i]}" "${row_kib[i]}" "${row_size_age[i]}" \
            "${row_age_seconds[i]}" \
            "$codex_metadata" \
            "${row_status[i]}" "${row_accepted_conditions[i]}" "${row_registration_head[i]}" "${row_task_protection[i]}" \
            >> "$scratch/json-rows"
    done
    : > "$scratch/json-repositories"
    for repo in ${repositories[@]+"${repositories[@]}"}; do
        printf '%s\0' "$repo" >> "$scratch/json-repositories"
    done
    "$WORKTREE_MANAGER_EXECUTABLE" internal-cleanup-json "$scratch" "$ROOT" "$AGE_HOURS" "$errors" \
        "$ACCEPT_DIRTY" "$ACCEPT_IGNORED" "$ACCEPT_UNMERGED" "$ACCEPT_RECENT" "$MIN_SIZE_KIB"

}

load_activity() {
    activity_ok=0
    if command -v lsof >/dev/null 2>&1 && lsof -nP -u "$(id -u)" -Ffn > "$activity_file" 2>/dev/null; then
        activity_ok=1
    else
        clear_progress
        echo "error: lsof activity check unavailable; eligible worktrees will be retained" >&2
        errors=$(( errors + 1 ))
    fi
}

inspect_activity() {
    local path="$1" open_path activity_pid="" activity_fd=""
    [[ "$activity_ok" -eq 1 ]] || { CHECK_REASON="activity unavailable"; return 1; }
    while IFS= read -r open_path; do
        case "$open_path" in
            p*) activity_pid="${open_path#p}"; activity_fd=""; continue ;;
            f*) activity_fd="${open_path#f}"; continue ;;
        esac
        # Only the invoking parent's cwd may follow finish into the checkout.
        if [[ -n ${WORKTREE_MANAGER_FINISH_PARENT:-} && "$activity_pid" == "$WORKTREE_MANAGER_FINISH_PARENT" && "$activity_fd" == cwd ]]; then
            continue
        fi
        [[ "$open_path" == n/* ]] || continue
        open_path="${open_path#n}"
        case "$open_path" in
            "$path"|"$path"/*) CHECK_REASON="active process"; return 1 ;;
        esac
    done < "$activity_file"
}

resolve_wip_remote() {
    local path="$1" remotes remote url normalized fetch_url known entry prefix rewrite_status=0 redirected rejected_rewrite=0
    CHECK_PUSH_URL="" CHECK_PUSH_REMOTE=""
    if ! remotes="$(git -C "$path" remote 2>/dev/null)"; then
        CHECK_REASON="remote check failed"; return 1
    fi
    git -C "$path" config --null --get-regexp '^url[.].*[.]pushinsteadof$' \
        > "$scratch/push-rewrites" 2>/dev/null || rewrite_status=$?
    [[ "$rewrite_status" -le 1 ]] || { CHECK_REASON="push URL check failed"; return 1; }
    # Prefer origin, then any other approved remote. Query effective push URLs,
    # including pushurl/insteadOf rules; a fetch URL alone is not authorization.
    while IFS= read -r remote; do
        [[ -n "$remote" ]] || continue
        if ! url="$(git -C "$path" remote get-url --push --all -- "$remote" 2>/dev/null)"; then
            continue
        fi
        normalized="$(printf '%s' "$url" | tr '[:upper:]' '[:lower:]')"
        # Multiple push URLs, extra path segments, and lookalike hosts fail this
        # anchored match. The literal approved URL is pinned for the actual push.
        if "$WORKTREE_MANAGER_EXECUTABLE" internal-url-allowed "$normalized"; then
            redirected=0
            # A URL may itself name a configured remote with a different pushurl.
            while IFS= read -r known; do
                [[ "$known" != "$url" ]] || redirected=1
            done <<< "$remotes"
            # Reject applicable pushInsteadOf rules rather than reinterpret their
            # precedence: literal pushes must not undergo a second URL rewrite.
            while IFS= read -r -d '' entry; do
                prefix="${entry#*$'\n'}"
                [[ "$url" != "$prefix"* ]] || redirected=1
            done < "$scratch/push-rewrites"
            # Git expands URL rewrite rules again when given a literal URL.
            # Require both publication and verification to keep this destination.
            if ! fetch_url="$(git -C "$path" ls-remote --get-url -- "$url" 2>/dev/null)"; then
                CHECK_REASON="push URL check failed"; return 1
            fi
            if [[ "$fetch_url" != "$url" || "$redirected" -eq 1 ]]; then
                rejected_rewrite=1
                continue
            fi
            CHECK_PUSH_URL="$url" CHECK_PUSH_REMOTE="$remote"
            return 0
        fi
    done <<< "origin
$remotes"
    CHECK_REASON="no approved push remote"
    [[ "$rejected_rewrite" -eq 0 ]] || CHECK_REASON="push URL rewrites elsewhere"
    return 1
}

inspect_lock() {
    local path="$1" marker_path managed_task="${WORKTREE_MANAGER_FORCE_TASK:-${CHECK_ARCHIVE_TASK:-}}"
    CHECK_MANAGED_LOCK=0
    if ! marker_path="$(git -C "$path" rev-parse --path-format=absolute --git-path locked 2>/dev/null)"; then
        CHECK_REASON="lock check failed"; return 1
    fi
    if [[ -e "$marker_path" || -L "$marker_path" ]]; then
        if [[ -z "$managed_task" || -L "$marker_path" || ! -f "$marker_path" \
            || "$(cat -- "$marker_path")" != "worktree-manager:$managed_task" ]]; then
            CHECK_REASON="locked"; return 1
        fi
        CHECK_MANAGED_LOCK=1
    fi
}

inspect_git_state() {
    local path="$1" marker marker_path status paths
    local markers=(MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_START rebase-merge rebase-apply sequencer index.lock)
    local args=() resolved=()
    inspect_lock "$path" || return 1
    if ! CHECK_HEAD="$(git -C "$path" rev-parse --verify HEAD 2>/dev/null)" \
        || ! status="$(git -C "$path" ls-files --unmerged 2>/dev/null)"; then
        CHECK_REASON="index check failed"; return 1
    fi
    [[ -z "$status" ]] || { CHECK_REASON="unresolved conflicts"; return 1; }
    for marker in "${markers[@]}"; do
        args+=(--git-path "$marker")
    done
    if ! paths="$(git -C "$path" rev-parse --path-format=absolute "${args[@]}" 2>/dev/null)"; then
        CHECK_REASON="operation check failed"; return 1
    fi
    while IFS= read -r marker_path; do
        resolved+=("$marker_path")
    done <<< "$paths"
    # Git separates paths with newlines. Resolve individually if the Git
    # directory itself contains one, and never trust an incomplete list.
    if (( ${#resolved[@]} > ${#markers[@]} )); then
        resolved=()
        for marker in "${markers[@]}"; do
            if ! marker_path="$(git -C "$path" rev-parse --path-format=absolute --git-path "$marker" 2>/dev/null)"; then
                CHECK_REASON="operation check failed"; return 1
            fi
            resolved+=("$marker_path")
        done
    fi
    if (( ${#resolved[@]} != ${#markers[@]} )); then
        CHECK_REASON="operation check failed"; return 1
    fi
    for marker_path in "${resolved[@]}"; do
        [[ "$marker_path" == /* ]] || { CHECK_REASON="operation check failed"; return 1; }
        [[ ! -e "$marker_path" && ! -L "$marker_path" ]] || { CHECK_REASON="Git operation in progress"; return 1; }
    done
}

inspect_ignored_files() {
    local path="$1" ignored
    if ! git -C "$path" ls-files --others --ignored --exclude-standard --directory -z \
        > "$scratch/ignored" 2>/dev/null; then
        CHECK_REASON="ignored-file check failed"; return 1
    fi
    while IFS= read -r -d '' ignored; do
        case "$ignored" in
            node_modules/*|*/node_modules/*|.venv/*|*/.venv/*|target/*|*/target/*|\
            .next/*|*/.next/*|__pycache__/*|*/__pycache__/*|.pytest_cache/*|*/.pytest_cache/*|\
            .mypy_cache/*|*/.mypy_cache/*|.ruff_cache/*|*/.ruff_cache/*) ;;
            *) [[ "$ACCEPT_IGNORED" -eq 1 ]] || { CHECK_REASON="ignored files"; return 1; }
               CHECK_ACCEPTED_IGNORED=1 ;;
        esac
    done < "$scratch/ignored"
}

inspect_index_flags() {
    local path="$1" entry
    # WARN: Status can hide tracked edits under these flags; --accept-dirty permits discarding them.
    if ! git -C "$path" ls-files -v -z > "$scratch/index-flags" 2>/dev/null; then
        CHECK_REASON="index flag check failed"; return 1
    fi
    while IFS= read -r -d '' entry; do
        if [[ "$entry" == [abcdefghijklmnopqrstuvwxyzS]\ * ]]; then
            [[ "$ACCEPT_DIRTY" -eq 1 ]] || { CHECK_REASON="hidden index flags"; return 1; }
            CHECK_ACCEPTED_DIRTY=1
        fi
    done < "$scratch/index-flags"
}

inspect_minimum_size() {
    local path="$1"
    [[ -n "$MIN_SIZE_KIB" ]] || return 0
    # WHY: Size is an eligibility condition here, so the display cache cannot qualify a checkout.
    measure_size "$path" 1
    CHECK_SIZE_MEASURED=1 CHECK_SIZE_KIB="$MEASURED_KIB" CHECK_SIZE_AGE="$MEASURED_AGE"
    [[ -n "$CHECK_SIZE_KIB" ]] || { CHECK_REASON="size unavailable"; return 1; }
    if (( CHECK_SIZE_KIB < MIN_SIZE_KIB )); then
        CHECK_REASON="below min size ($(human_size "$MIN_SIZE_KIB"))"; return 1
    fi
    return 0
}

find_archive_candidate() {
    local path="$1" candidate task archived_at
    CHECK_ARCHIVE_TASK="" CHECK_ARCHIVED_AT=""
    [[ -n ${WORKTREE_MANAGER_PRUNE_ARCHIVED:-} ]] || return 0
    while IFS= read -r -d '' candidate && IFS= read -r -d '' task && IFS= read -r -d '' archived_at; do
        if [[ "$candidate" == "$path" ]]; then
            CHECK_ARCHIVE_TASK="$task" CHECK_ARCHIVED_AT="$archived_at"
            return 0
        fi
    done < "$WORKTREE_MANAGER_PRUNE_ARCHIVED"
}

check_task_protection() {
    WORKTREE_MANAGER_PRUNE_ARCHIVE_TASK="${CHECK_ARCHIVE_TASK:-}" \
        "$WORKTREE_MANAGER_EXECUTABLE" internal-task-check "$1"
}

restore_task_lock() {
    local path="$1" task="$2"
    # Verify the registration independently of archival before restoring its lock.
    if WORKTREE_MANAGER_PRUNE_ARCHIVE_TASK="" WORKTREE_MANAGER_FORCE_TASK="$task" \
        "$WORKTREE_MANAGER_EXECUTABLE" internal-task-check "$path" \
        && inspect_lock "$path"; then
        [[ "$CHECK_MANAGED_LOCK" -eq 1 ]] || git -C "$REPOSITORY" worktree lock --reason "worktree-manager:$task" "$path"
    else
        return 1
    fi
}

inspect_worktree() {
    local path="$1" locked="$2" saved_head="${3:-}" head top status commit_ts merge_status=0 branch_status=0 key slug head_tree base_tree branch branch_head conflict_base
    CHECK_REASON=""
    CHECK_DIRTY=0 CHECK_PUSH_URL="" CHECK_PUSH_REMOTE="" CHECK_WIP_BRANCH=""
    CHECK_MERGE="merged"
    CHECK_SIZE_MEASURED=0 CHECK_SIZE_KIB="" CHECK_SIZE_AGE="-"
    CHECK_ACCEPTED_DIRTY=0 CHECK_ACCEPTED_IGNORED=0 CHECK_ACCEPTED_UNMERGED=0 CHECK_ACCEPTED_RECENT=0
    CHECK_ACCEPTED_TASK=0
    CHECK_TASK_PROTECTION=""
    local task_status=0
    find_archive_candidate "$path"
    if [[ "$APPLY" == 0 && -n "${scan_task:-}" && -z "$CHECK_ARCHIVE_TASK" && -z ${WORKTREE_MANAGER_FORCE_TASK:-} ]]; then
        if [[ "$scan_task" != clear ]]; then
            task_status=1
            CHECK_TASK_PROTECTION="$scan_task"
        fi
    else
        check_task_protection "$path" || task_status=$?
    fi
    case "$task_status" in
        0) [[ -z ${WORKTREE_MANAGER_FORCE_TASK:-} ]] || CHECK_ACCEPTED_TASK=1 ;;
        1) CHECK_REASON="active task"; CHECK_TASK_PROTECTION="${CHECK_TASK_PROTECTION:-managed task protected}"; return 1 ;;
        *) CHECK_REASON="task protection check failed"; return 1 ;;
    esac
    [[ "$path" == "$PRIMARY_WORKTREE" ]] && { CHECK_REASON="primary"; return 1; }
    # The configured Treehouse pool keeps these slots warm between tasks.
    # Its own return/prune commands own their lifecycle, including idle slots.
    if [[ "$path" == "$PRIMARY_WORKTREE"/.worktrees/.treehouse/* ]]; then
        CHECK_REASON="reserved Treehouse pool"; return 1
    fi
    [[ "$locked" -eq 0 || -n ${WORKTREE_MANAGER_FORCE_TASK:-${CHECK_ARCHIVE_TASK:-}} ]] || { CHECK_REASON="locked"; return 1; }
    if [[ "$path" == *\\* || "$path" =~ [[:cntrl:]] ]]; then
        CHECK_REASON="unsupported activity path"; return 1
    fi
    [[ -d "$path" ]] || { CHECK_REASON="missing directory"; return 1; }
    if [[ "${scan_verified:-0}" == 1 && "$APPLY" == 0 ]]; then
        head="$scan_head"
    else
        if ! top="$(git -C "$path" rev-parse --show-toplevel 2>/dev/null)" || [[ "$top" != "$path" ]]; then
            CHECK_REASON="checkout check failed"; return 1
        fi
        inspect_git_state "$path" || return 1
        head="$CHECK_HEAD"
        inspect_index_flags "$path" || return 1
    fi
    if [[ -n "$saved_head" && "$head" != "$saved_head" ]]; then
        CHECK_REASON="HEAD changed after snapshot"; return 1
    fi
    if [[ "$WIP_PUSH" -eq 1 ]]; then
        resolve_wip_remote "$path" || return 1
        if ! key="$(printf '%s' "$path" | git hash-object --stdin 2>/dev/null)" \
            || [[ ! "$key" =~ ^[0-9a-f]{40,64}$ ]]; then
            CHECK_REASON="recovery branch check failed"; return 1
        fi
        slug="$(printf '%s' "${path##*/}" | LC_ALL=C tr -cs '[:alnum:]_-' '-')"
        CHECK_WIP_BRANCH="wip/cleanup/${slug:0:24}-${cleanup_run_id}-${key:0:8}"
    else

        if [[ "$APPLY" == 1 || "$head" != "${scan_base_id:-}" ]]; then
            git -C "$REPOSITORY" merge-base --is-ancestor "$head" "$BASE_BRANCH" 2>/dev/null || merge_status=$?
        fi
        if [[ "$merge_status" -ne 0 ]]; then
            [[ "$merge_status" -eq 1 ]] || { CHECK_REASON="merge check failed"; return 1; }
            if [[ "$ACCEPT_UNMERGED" -eq 1 ]]; then
                branch="$(git -C "$path" symbolic-ref --quiet HEAD 2>/dev/null)" || branch_status=$?
                if [[ "$branch_status" -eq 0 ]]; then
                    if [[ "$branch" != refs/heads/* ]] \
                        || ! branch_head="$(git -C "$path" rev-parse --verify "$branch^{commit}" 2>/dev/null)" \
                        || [[ "$branch_head" != "$head" ]]; then
                        CHECK_REASON="branch retention check failed"; return 1
                    fi
                    CHECK_MERGE="HEAD retained on branch"
                    CHECK_ACCEPTED_UNMERGED=1
                elif [[ "$branch_status" -ne 1 ]]; then
                    CHECK_REASON="branch check failed"; return 1
                fi
            fi
            # Tree equality cannot be influenced by a custom merge driver.
            # A named branch retains non-ancestor history after squash/rebase.
            if [[ "$CHECK_MERGE" == "HEAD retained on branch" ]]; then
                :
            elif [[ "$INTEGRATED" -eq 1 ]] \
                && head_tree="$(git -C "$REPOSITORY" rev-parse "$head^{tree}")" \
                && base_tree="$(git -C "$REPOSITORY" rev-parse "$BASE_BRANCH^{tree}")" \
                && [[ "$head_tree" == "$base_tree" ]] \
                && branch="$(git -C "$path" symbolic-ref --quiet HEAD)" \
                && [[ "$branch" == refs/heads/* ]] \
                && branch_head="$(git -C "$path" rev-parse --verify "$branch^{commit}")" \
                && [[ "$branch_head" == "$head" ]]; then
                CHECK_MERGE="changes integrated"
            else
                merge_status=0
                if ! conflict_base="$(git -C "$REPOSITORY" rev-parse --verify "$BASE_BRANCH^{commit}" 2>/dev/null)"; then
                    CHECK_REASON="merge check failed"; return 1
                fi
                git -C "$REPOSITORY" merge-tree --write-tree --name-only --no-messages -z \
                    "$conflict_base" "$head" > "$scratch/merge-tree" 2>/dev/null || merge_status=$?
                case "$merge_status" in
                    0) CHECK_REASON="not merged" ;;
                    1) CHECK_REASON="merge conflicts"
                       CHECK_CONFLICT_HEAD="$head" CHECK_CONFLICT_BASE="$conflict_base" ;;
                    *) CHECK_REASON="merge check failed" ;;
                esac
                return 1
            fi
        fi
    fi

    if [[ "$APPLY" == 0 && "$head" == "${scan_head:-}" && -n "${scan_commit_time:-}" ]]; then
        commit_ts="$scan_commit_time"
    elif ! commit_ts="$(git -C "$REPOSITORY" log -1 --format=%ct "$head" 2>/dev/null)" \
        || [[ ! "$commit_ts" =~ ^[0-9]+$ ]]; then
        CHECK_REASON="history check failed"; return 1
    fi
    CHECK_AGE=$(( NOW - commit_ts ))
    if [[ -z "$saved_head" ]] && (( CHECK_AGE < AGE_SECONDS )); then
        [[ "$ACCEPT_RECENT" -eq 1 ]] || { CHECK_REASON="too new"; return 1; }
        CHECK_ACCEPTED_RECENT=1
    fi

    if ! status="$(git -C "$path" status --porcelain --untracked-files=all 2>/dev/null)"; then
        CHECK_REASON="status check failed"; return 1
    fi
    if [[ -n "$status" ]]; then
        CHECK_DIRTY=1
        if [[ "$ACCEPT_DIRTY" -eq 0 && ( "$WIP_PUSH" -eq 0 || -n "$saved_head" ) ]]; then
            CHECK_REASON="dirty"; return 1
        fi
        [[ "$ACCEPT_DIRTY" -eq 0 ]] || CHECK_ACCEPTED_DIRTY=1
    fi
    inspect_ignored_files "$path" || return 1
    inspect_minimum_size "$path" || return 1
    # A later candidate may become busy while earlier worktrees are removed.
    [[ "$RECHECK" -eq 0 ]] || load_activity
    inspect_activity "$path" || return 1
    if [[ "$RECHECK" -eq 1 ]]; then
        # WARN: Ordinary removal can discard ignored files and hidden edits created during the activity check.
        if [[ "$ACCEPT_DIRTY" -eq 0 ]]; then
            inspect_index_flags "$path" || return 1
        fi
        if [[ "$ACCEPT_IGNORED" -eq 0 ]]; then
            inspect_ignored_files "$path" || return 1
        fi
        # WHY: Native --force bypasses Git's dirty-index refusal; refresh Git state after the slower checks.
        inspect_git_state "$path" || return 1
        [[ "$CHECK_HEAD" == "$head" ]] || { CHECK_REASON="HEAD changed during inspection"; return 1; }
        if [[ "$CHECK_MERGE" == "HEAD retained on branch" || "$CHECK_MERGE" == "changes integrated" ]]; then
            if ! branch="$(git -C "$path" symbolic-ref --quiet HEAD 2>/dev/null)" \
                || [[ "$branch" != refs/heads/* ]] \
                || ! branch_head="$(git -C "$path" rev-parse --verify "$branch^{commit}" 2>/dev/null)" \
                || [[ "$branch_head" != "$head" ]]; then
                CHECK_REASON="branch retention check failed"; return 1
            fi
        fi
    fi
    return 0
}

save_wip_worktree() {
    local path="$1" url="$2" branch="$3" ref="refs/heads/$3" dirty="$CHECK_DIRTY" saved_head remote_ref
    [[ "$CHECK_PUSH_URL" == "$url" ]] || { CHECK_REASON="push destination changed"; return 1; }
    echo "Preserving $path on $CHECK_PUSH_REMOTE/$branch"
    # A new branch preserves the original branch and detached HEAD. Never reuse
    # or overwrite a local/remote recovery ref from an earlier cleanup attempt.
    if ! git -C "$path" switch -c "$branch"; then
        CHECK_REASON="recovery branch creation failed"; return 1
    fi
    if [[ "$dirty" -eq 1 ]]; then
        if ! git -C "$path" add -A -- . \
            || ! git -C "$path" commit -m 'chore(wip): preserve work before worktree cleanup'; then
            CHECK_REASON="WIP commit failed"; return 1
        fi
    fi
    if ! saved_head="$(git -C "$path" rev-parse --verify HEAD 2>/dev/null)"; then
        CHECK_REASON="snapshot check failed"; return 1
    fi
    # Hooks can change working files. Recheck cleanliness, locks, operations,
    # ignored artifacts, and processes both before and after publication.
    if ! inspect_worktree "$path" 0 "$saved_head"; then
        return 1
    fi
    [[ "$CHECK_PUSH_URL" == "$url" ]] || { CHECK_REASON="push destination changed"; return 1; }
    # Publish exactly the snapshot, with an empty lease requiring a new ref.
    # Explicit URL/refspec and flags avoid configured mirror, tag, or submodule
    # pushes. Git hooks and authentication run normally.
    if ! git -C "$path" push --no-mirror --no-follow-tags --recurse-submodules=no \
        --force-with-lease="$ref:" -- "$url" "$saved_head:$ref"; then
        CHECK_REASON="WIP push failed"; return 1
    fi
    if ! remote_ref="$(git -C "$path" ls-remote --exit-code --refs -- "$url" "$ref")" \
        || [[ "$remote_ref" != "$saved_head"$'\t'"$ref" ]]; then
        CHECK_REASON="remote snapshot verification failed"; return 1
    fi
    if ! inspect_worktree "$path" 0 "$saved_head"; then
        return 1
    fi
    [[ "$CHECK_PUSH_URL" == "$url" ]] || { CHECK_REASON="push destination changed"; return 1; }
    return 0
}

describe_accepted_conditions() {
    CHECK_ACCEPTED_CONDITIONS=""
    [[ "$CHECK_ACCEPTED_DIRTY" -eq 0 ]] || CHECK_ACCEPTED_CONDITIONS+="dirty,"
    [[ "$CHECK_ACCEPTED_IGNORED" -eq 0 ]] || CHECK_ACCEPTED_CONDITIONS+="ignored,"
    [[ "$CHECK_ACCEPTED_UNMERGED" -eq 0 ]] || CHECK_ACCEPTED_CONDITIONS+="unmerged,"
    [[ "$CHECK_ACCEPTED_RECENT" -eq 0 ]] || CHECK_ACCEPTED_CONDITIONS+="recent,"
    if [[ "$CHECK_ACCEPTED_TASK" -eq 1 ]]; then
        CHECK_ACCEPTED_CONDITIONS+="managed-task,"
    fi
    CHECK_ACCEPTED_CONDITIONS="${CHECK_ACCEPTED_CONDITIONS%,}"
}

force_in_preview() {
    local path="$1" head="$2" expected_path expected_head
    [[ -n ${WORKTREE_MANAGER_STALE_CANDIDATES:-} ]] || return 0
    while IFS= read -r -d '' expected_path && IFS= read -r -d '' expected_head; do
        if [[ "$expected_path" == "$path" && "$expected_head" == "$head" ]]; then
            return 0
        fi
    done < "$WORKTREE_MANAGER_STALE_CANDIDATES"
    CHECK_REASON="registration not in preview or HEAD changed"
    return 1
}

inspect_force_age() {
    local head="$1" commit_ts=""
    CHECK_AGE=""
    # Preview may use the verified scan snapshot. Every locked apply inspection
    # reads Git again (including replacement objects and missing checkouts).
    if [[ "$APPLY" -eq 0 && "$head" == "${scan_head:-}" && -n "${scan_commit_time:-}" ]]; then
        commit_ts="$scan_commit_time"
    elif [[ -n "$head" ]]; then
        commit_ts="$(git -C "$REPOSITORY" log -1 --format=%ct "$head" 2>/dev/null)" || commit_ts=""
    fi
    if [[ "$commit_ts" =~ ^(0|[1-9][0-9]{0,17})$ ]]; then
        CHECK_AGE=$(( NOW - commit_ts ))
    fi
    # Zero is the explicit age bypass, even if HEAD history is unavailable.
    (( AGE_SECONDS != 0 )) || return 0
    [[ -n "$CHECK_AGE" ]] || { CHECK_REASON="HEAD age unavailable"; return 1; }
    (( CHECK_AGE >= AGE_SECONDS )) || { CHECK_REASON="too new"; return 1; }
}

inspect_force() {
    local path="$1" head="$2"
    CHECK_REASON="" CHECK_SIZE_MEASURED=0 CHECK_SIZE_KIB="" CHECK_SIZE_AGE="-"
    CHECK_AGE="" CHECK_MERGE="forced" CHECK_PUSH_URL="" CHECK_WIP_BRANCH=""
    CHECK_ACCEPTED_DIRTY=0 CHECK_ACCEPTED_IGNORED=0 CHECK_ACCEPTED_UNMERGED=0 CHECK_ACCEPTED_RECENT=0
    CHECK_ACCEPTED_TASK=0 CHECK_TASK_PROTECTION=""
    CHECK_ARCHIVE_TASK="" CHECK_ARCHIVED_AT=""
    force_in_preview "$path" "$head" || return 1
    if [[ "$APPLY" -eq 1 || "${scan_verified:-0}" != 1 ]]; then
        if ! CHECK_REASON="$("$WORKTREE_MANAGER_EXECUTABLE" internal-force-check "$REPOSITORY" "$path" "$head" 2>&1)"; then
            CHECK_REASON="registration check failed: $CHECK_REASON"
            return 1
        fi
    fi
    inspect_force_age "$head" || return 1
    inspect_minimum_size "$path"
}

evaluate() {
    local path="$1" locked="$2" head="${3:-}" commit_ts age_seconds="" size
    if [[ "$FORCE" -eq 0 && -n "${scan_commit_time:-}" ]]; then
        age_seconds=$(( NOW - scan_commit_time ))
    elif [[ "$FORCE" -eq 0 && -n "$head" ]] \
        && commit_ts="$(git -C "$REPOSITORY" log -1 --format=%ct "$head" 2>/dev/null)" \
        && [[ "$commit_ts" =~ ^[0-9]+$ ]]; then
        age_seconds=$(( NOW - commit_ts ))
    fi
    local inspection=inspect_worktree
    local inspection_args=("$path" "$locked")
    if [[ "$FORCE" -eq 1 ]]; then
        inspection=inspect_force
        inspection_args=("$path" "$head")
    fi
    if ! "$inspection" "${inspection_args[@]}"; then
        [[ "$FORCE" -eq 0 ]] || age_seconds="$CHECK_AGE"
        describe_accepted_conditions
        [[ "$CHECK_REASON" != "merge conflicts" ]] || collect_conflicts "$path"
        size="-"
        if [[ "$CHECK_SIZE_MEASURED" -eq 1 ]]; then
            size="unknown"
            [[ -z "$CHECK_SIZE_KIB" ]] || size="$(human_size "$CHECK_SIZE_KIB")"
        fi
        add_row skip "$CHECK_REASON" "$size" "$path" "$REPOSITORY" "${BASE_BRANCH:--}" "$CHECK_SIZE_AGE" - "$CHECK_SIZE_KIB" "$age_seconds" "$CHECK_ACCEPTED_CONDITIONS"
        case "$CHECK_REASON" in *failed|*unavailable) errors=$(( errors + 1 )) ;; esac
        return 0
    fi
    if [[ -n ${WORKTREE_MANAGER_CANDIDATES:-} ]]; then
        local planned_path planned=0
        while IFS= read -r -d '' planned_path; do
            [[ "$planned_path" != "$path" ]] || planned=1
        done < "$WORKTREE_MANAGER_CANDIDATES"
        if [[ "$planned" -eq 0 ]]; then
            add_row skip "not in preview" n/a "$path" "$REPOSITORY" "${BASE_BRANCH:--}"
            return 0
        fi
    fi
    [[ "$FORCE" -eq 0 ]] || age_seconds="$CHECK_AGE"
    describe_accepted_conditions
    if [[ "$CHECK_SIZE_MEASURED" -eq 1 ]]; then
        MEASURED_KIB="$CHECK_SIZE_KIB" MEASURED_AGE="$CHECK_SIZE_AGE"
    else
        measure_size "$path"
    fi
    if [[ -n "$MEASURED_KIB" ]]; then
        size="$(human_size "$MEASURED_KIB")"
        reclaim_kib=$(( reclaim_kib + MEASURED_KIB ))
    else
        size="unknown"
        unknown_sizes=$(( unknown_sizes + 1 ))
    fi
    if [[ "$WIP_PUSH" -eq 1 ]]; then
        local state="push HEAD"
        [[ "$CHECK_DIRTY" -eq 0 ]] || state="commit WIP"
        add_row wip-push "$state, $(( CHECK_AGE / 3600 ))h old" "$size" "$path" "$REPOSITORY" "${BASE_BRANCH:--}" "$MEASURED_AGE" "$CHECK_PUSH_REMOTE/$CHECK_WIP_BRANCH" "$MEASURED_KIB" "$CHECK_AGE" "$CHECK_ACCEPTED_CONDITIONS"
    elif [[ "$FORCE" -eq 1 ]]; then
        add_row force-remove "retention checks overridden; discard local files" "$size" "$path" "$REPOSITORY" "${BASE_BRANCH:--}" "$MEASURED_AGE" - "$MEASURED_KIB" "$age_seconds" "" "$head"
    elif [[ "$ACCEPT_DIRTY" -eq 1 ]]; then
        add_row force-remove "$CHECK_MERGE; discard local files" "$size" "$path" "$REPOSITORY" "$BASE_BRANCH" "$MEASURED_AGE" "-" "$MEASURED_KIB" "$CHECK_AGE" "$CHECK_ACCEPTED_CONDITIONS"
    elif [[ "$ACCEPT_IGNORED" -eq 1 ]]; then
        add_row remove "$CHECK_MERGE; discard ignored artifacts" "$size" "$path" "$REPOSITORY" "$BASE_BRANCH" "$MEASURED_AGE" "-" "$MEASURED_KIB" "$CHECK_AGE" "$CHECK_ACCEPTED_CONDITIONS"
    else
        local archive_reason=""
        [[ -z "$CHECK_ARCHIVED_AT" ]] || archive_reason="; Codex owner archived at $CHECK_ARCHIVED_AT"
        add_row remove "$CHECK_MERGE, $(( CHECK_AGE / 3600 ))h old$archive_reason" "$size" "$path" "$REPOSITORY" "$BASE_BRANCH" "$MEASURED_AGE" "-" "$MEASURED_KIB" "$CHECK_AGE" "$CHECK_ACCEPTED_CONDITIONS"
    fi
    to_remove+=("$path")
    removal_repos+=("$REPOSITORY")
    removal_bases+=("$BASE_BRANCH")
    removal_primaries+=("$PRIMARY_WORKTREE")
    removal_urls+=("$CHECK_PUSH_URL") removal_branches+=("$CHECK_WIP_BRANCH") removal_stale_heads+=("") removal_force_heads+=("$head")
}

inspect_stale() {
    local path="$1" head="$2" open_path result=0
    CHECK_REASON="" CHECK_AGE=""
    if [[ "$FORCE" -eq 1 ]]; then
        force_in_preview "$path" "$head" || return 1
        CHECK_REASON="$("$WORKTREE_MANAGER_EXECUTABLE" internal-stale-registration check "$REPOSITORY" "$path" "$head")" || result=$?
        [[ "$result" -le 1 ]] || CHECK_REASON="registration check failed"
        [[ "$result" -eq 0 ]] || return "$result"
        inspect_force_age "$head"
        return $?
    fi
    [[ "$path" != *\\* && ! "$path" =~ [[:cntrl:]] ]] || { CHECK_REASON="unsupported activity path"; return 1; }
    [[ "$RECHECK" -eq 0 ]] || load_activity
    [[ "$activity_ok" -eq 1 ]] || { CHECK_REASON="activity unavailable"; return 1; }
    while IFS= read -r open_path; do
        case "$open_path" in
            p*) activity_pid="${open_path#p}"; activity_fd=""; continue ;;
            f*) activity_fd="${open_path#f}"; continue ;;
        esac
        # Only the invoking parent's cwd may follow finish into the checkout.
        if [[ -n ${WORKTREE_MANAGER_FINISH_PARENT:-} && "$activity_pid" == "$WORKTREE_MANAGER_FINISH_PARENT" && "$activity_fd" == cwd ]]; then
            continue
        fi
        case "${open_path#n}" in
            "$path"|"$path (deleted)"|"$path"/*) CHECK_REASON="active process"; return 1 ;;
        esac
    done < "$activity_file"
    CHECK_REASON="$("$WORKTREE_MANAGER_EXECUTABLE" internal-stale-registration check "$REPOSITORY" "$path" "$head")" || result=$?
    if [[ "$result" -gt 1 ]]; then
        CHECK_REASON="registration check failed"
    fi
    return "$result"
}

evaluate_stale() {
    local path="$1" locked="$2" head="$3" prunable="$4" expected_path expected_head matched=0
    CHECK_REASON="" CHECK_AGE=""
    if [[ "$FORCE" -eq 0 && "$locked" -eq 1 ]]; then
        CHECK_REASON="locked"
    elif [[ "$FORCE" -eq 0 && "$prunable" -eq 0 ]]; then
        CHECK_REASON="Git does not mark the registration prunable"
    elif [[ "$WIP_PUSH" -eq 1 || "$MIN_SIZE_KIB" -gt 0 ]]; then
        CHECK_REASON="no checkout files to match this filter"
    elif [[ -n ${WORKTREE_MANAGER_STALE_CANDIDATES:-} ]]; then
        while IFS= read -r -d '' expected_path && IFS= read -r -d '' expected_head; do
            if [[ "$expected_path" == "$path" && "$expected_head" == "$head" ]]; then
                matched=1
                break
            fi
        done < "$WORKTREE_MANAGER_STALE_CANDIDATES"
        [[ "$matched" -eq 1 ]] || CHECK_REASON="registration not in preview"
    fi
    if [[ -z "$CHECK_REASON" ]]; then
        inspect_stale "$path" "$head" || true
    fi
    if [[ -n "$CHECK_REASON" ]]; then
        add_row skip "$CHECK_REASON" n/a "$path" "$REPOSITORY" "${BASE_BRANCH:--}" - - "" "$CHECK_AGE"
        case "$CHECK_REASON" in *failed|*unavailable) errors=$(( errors + 1 )) ;; esac
        return 0
    fi

    add_row remove-registration "missing checkout; remove Git registration" "0 B" "$path" "$REPOSITORY" "${BASE_BRANCH:--}" - - 0 "$CHECK_AGE" "" "$head"
    to_remove+=("$path") removal_repos+=("$REPOSITORY") removal_bases+=("$BASE_BRANCH")
    removal_primaries+=("$PRIMARY_WORKTREE") removal_urls+=("") removal_branches+=("") removal_stale_heads+=("$head") removal_force_heads+=("")
}

# Keep workers independent even when Git emits conflicts or an ignored-file
# listing. The parent alone owns final row order, counters and terminal output.
preview_worker() {
    local scratch="$1" preview_worker_running=1
    shift
    local errors=0 reclaim_kib=0 unknown_sizes=0
    local row_status=() row_action=() row_reason=() row_size=() row_path=()
    local row_accepted_conditions=() row_task_protection=() row_repo=() row_repo_full=() row_base=()
    local row_age=() row_age_seconds=() row_codex=() row_size_age=() row_push=()
    local row_kib=() row_registration_head=()
    local to_remove=() removal_repos=() removal_bases=() removal_primaries=()
    local removal_urls=() removal_branches=() removal_stale_heads=() removal_force_heads=()
    local detail=retained
    if [[ ! -e "$1" && ! -L "$1" ]]; then
        evaluate_stale "$@"
    elif [[ -n "$BASE_BRANCH" || "$WIP_PUSH" -eq 1 || "$FORCE" -eq 1 ]]; then
        evaluate "$@"
    fi
    if (( ${#row_status[@]} )); then
        detail="${row_task_protection[0]:-${row_reason[0]}} / ${row_age[0]} / ${row_size[0]}"
    fi
    {
        printf '%s\0' "$detail" "$errors" "$reclaim_kib" "$unknown_sizes" "${#to_remove[@]}" "${#row_status[@]}"
        if (( ${#row_status[@]} )); then
            printf '%s\0' "${row_action[0]}" "${row_reason[0]}" "${row_size[0]}" "${row_path[0]}" \
                "${row_repo[0]}" "${row_base[0]}" "${row_size_age[0]}" "${row_push[0]}" "${row_kib[0]}" \
                "${row_age_seconds[0]}" "${row_accepted_conditions[0]}" "${row_registration_head[0]}" "${row_task_protection[0]}"
        fi
    } > "$scratch/result"
}

preview_import() {
    local id="$1" directory="$scratch/preview-$1" field index="${#row_status[@]}"
    local fields=() preview_importing=1 CHECK_TASK_PROTECTION=""
    if [[ -s "$directory/stderr" ]]; then
        clear_progress
        cat "$directory/stderr" >&2
    fi
    if [[ -f "$directory/result" ]]; then
        while IFS= read -r -d '' field; do
            fields+=("$field")
        done < "$directory/result"
    fi
    # A worker that exits unexpectedly must never create a removal candidate.
    if [[ "${#fields[@]}" -lt 6 ]] || ! {
        [[ "${fields[5]}" == 0 && "${#fields[@]}" == 6 ]] ||
        [[ "${fields[5]}" == 1 && "${#fields[@]}" == 19 ]];
    }; then
        add_row error "eligibility worker failed" n/a "${preview_paths[id]}" "${preview_repos[id]}" "${preview_bases[id]}"
        errors=$(( errors + 1 ))
        return 0
    fi
    errors=$(( errors + fields[1] ))
    reclaim_kib=$(( reclaim_kib + fields[2] ))
    unknown_sizes=$(( unknown_sizes + fields[3] ))
    if [[ "${fields[5]}" == 1 ]]; then
        CHECK_TASK_PROTECTION="${fields[18]}"
        add_row "${fields[@]:6:4}" "${preview_repos[id]}" "${fields[@]:11:7}"
        if [[ "${fields[4]}" == 1 ]]; then
            to_remove+=("${preview_paths[id]}")
        fi
        if [[ -f "$directory/conflicts-0.data" ]]; then
            mv "$directory/conflicts-0.data" "$scratch/conflicts-$index.data"
        fi
        if [[ -f "$directory/conflicts-0.txt" ]]; then
            mv "$directory/conflicts-0.txt" "$scratch/conflicts-$index.txt"
        fi
    fi
}

# Reap whichever workers finish first and stream their status immediately.
# Import their results only in discovery order (including equal-size ties).
preview_reap() {
    local slot pid id directory detail
    for (( slot=0; slot<preview_limit; slot++ )); do
        pid="${preview_pids[slot]:-}"
        [[ -n "$pid" ]] || continue
        if kill -0 "$pid" 2>/dev/null; then
            continue
        fi
        id="${preview_ids[slot]}"
        directory="$scratch/preview-$id"
        if ! wait "$pid"; then
            rm -f "$directory/result"
        fi
        preview_pids[slot]=""
        preview_active=$(( preview_active - 1 ))
        detail="eligibility worker failed"
        if [[ -f "$directory/result" ]]; then
            IFS= read -r -d '' detail < "$directory/result" || detail="eligibility worker failed"
        fi
        : > "$directory/done"
        live_worktree "${preview_paths[id]}" "$detail"
        if [[ "$presentation" == 1 ]]; then
            report_worker "$id" "$directory"
        fi
    done
    while (( preview_next < preview_count )) && [[ -f "$scratch/preview-$preview_next/done" ]]; do
        preview_import "$preview_next"
        preview_next=$(( preview_next + 1 ))
    done
}

report_worker() {
    local id="$1" directory="$2" field age=- status
    local fields=()
    if [[ -f "$directory/result" ]]; then
        while IFS= read -r -d '' field; do
            fields+=("$field")
        done < "$directory/result"
    fi
    if [[ "${#fields[@]}" == 19 && "${fields[5]}" == 1 ]]; then
        [[ -z "${fields[15]}" ]] || age="$(human_age "${fields[15]}")"
        status="${fields[6]}"
        [[ -z "${fields[16]}" ]] || status+=" (${fields[16]})"
        report_event row "${fields[9]}" "${preview_repos[id]}" "${fields[11]}" "$status" \
            "${fields[18]:-${fields[7]}}" "$age" "${fields[8]}" "${fields[12]}" - "${fields[13]}" "${fields[6]}" "${fields[14]}"
    else
        report_event row "${preview_paths[id]}" "${preview_repos[id]}" "${preview_bases[id]}" retained \
            "no completed eligibility result" - - - - - skip ""
    fi
}

preview_enqueue() {
    local slot id="$preview_count" directory="$scratch/preview-$preview_count"
    while (( preview_active >= preview_limit )); do
        preview_reap
        if (( preview_active >= preview_limit )); then
            sleep 0.02
        fi
    done
    preview_reap
    mkdir "$directory"
    preview_paths[id]="$1"
    preview_repos[id]="$REPOSITORY"
    preview_bases[id]="$BASE_BRANCH"
    live_worktree "$1" "checking"
    for (( slot=0; slot<preview_limit; slot++ )); do
        [[ -z "${preview_pids[slot]:-}" ]] || continue
        break
    done
    (
        trap - EXIT INT TERM
        preview_worker "$directory" "$@"
    ) > "$directory/stdout" 2> "$directory/stderr" &
    preview_pids[slot]=$!
    preview_ids[slot]="$id"
    preview_count=$(( preview_count + 1 ))
    preview_active=$(( preview_active + 1 ))
}

preview_drain() {
    while (( preview_active )); do
        preview_reap
        if (( preview_active )); then
            sleep 0.02
        fi
    done
}

read_inventory() {
    local status=0
    "$WORKTREE_MANAGER_EXECUTABLE" internal-cleanup-inventory "$@" 2>"$scratch/inventory-error" || status=$?
    if [[ -s "$scratch/inventory-error" ]]; then
        clear_progress
        cat "$scratch/inventory-error" >&2
    fi
    return "$status"
}

record_repository() {
    local known
    for known in ${repository_ids[@]+"${repository_ids[@]}"}; do
        [[ "$known" != "$1" ]] || return 0
    done
    repository_ids+=("$1")
    repositories+=("$2")
    scan_bases+=("${3:-}")
    scan_ids+=("${4:-}")
    scan_listings+=("${5:-}")
}

# A new registration or changed layout needs a fresh inventory.
still_primary_only() {
    [[ -d "$1" && ! -L "$1" && -f "$1/HEAD" && -d "$1/objects" && -d "$1/refs" &&
        ! -e "$1/commondir" && ! -L "$1/commondir" && ! -e "$1/worktrees" && ! -L "$1/worktrees" ]]
}

add_repository() {
    local repo="$1" common first operation=identity
    if [[ -n "$2" && -d "$repo" && ! -L "$repo" ]] && { [[ -n "$5" ]] || still_primary_only "$repo"; }; then
        record_repository "$@"
        return 0
    fi
    [[ -z ${WORKTREE_MANAGER_MISSING:-} ]] || operation=registered
    read_inventory "$operation" "$repo" > "$scratch/discovered-worktrees" || {
        if [[ $? -eq 3 && "$operation" == registered ]]; then
            printf '%s\0' "$repo" >> "$WORKTREE_MANAGER_MISSING"
            missing_repositories=$(( missing_repositories + 1 ))
            return 0
        fi
        add_row error "invalid repository" n/a "$repo" "$repo" "-"
        errors=$(( errors + 1 ))
        return 0
    }
    if ! { IFS= read -r -d '' common && IFS= read -r -d '' first; } < "$scratch/discovered-worktrees" \
        || [[ ! -d "$first" ]]; then
        add_row error "primary checkout unavailable" n/a "$repo" "$repo" "-"
        errors=$(( errors + 1 ))
        return 0
    fi
    record_repository "$common" "$first"
}

scan_repository() {
    local REPOSITORY="$1" BASE_BRANCH="$REQUESTED_BASE" PRIMARY_WORKTREE="" candidate path="" head="" locked=0 prunable=0 line
    local common="${repository_ids[repositories_checked]}"
    local listing="${scan_listings[repositories_checked]}" scan_base_id="${scan_ids[repositories_checked]}"
    local scan_head="" scan_commit_time="" scan_verified=0 scan_size_key="" scan_task=""
    if [[ -n "$scan_base_id" ]]; then
        [[ -z "${scan_bases[repositories_checked]}" ]] || BASE_BRANCH="${scan_bases[repositories_checked]}"
    fi
    if [[ -z "$BASE_BRANCH" ]]; then
        BASE_BRANCH="$(git -C "$REPOSITORY" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || true)"
        if [[ -z "$BASE_BRANCH" ]]; then
            for candidate in main master; do
                if git -C "$REPOSITORY" show-ref --verify --quiet "refs/heads/$candidate"; then
                    BASE_BRANCH="$candidate"
                    break
                fi
            done
        fi
    fi
    if [[ -z "$scan_base_id" ]] && { [[ -z "$BASE_BRANCH" ]] || ! git -C "$REPOSITORY" rev-parse --verify "$BASE_BRANCH^{commit}" >/dev/null 2>&1; }; then
        if [[ "$FORCE" -eq 0 && "$WIP_PUSH" -eq 0 && ( -z "$TARGET_WORKTREE" || -e "$TARGET_WORKTREE" ) ]]; then
            preview_drain
            add_row error "no base ref; use -b" n/a "$REPOSITORY"
            errors=$(( errors + 1 ))
        fi
        BASE_BRANCH=""
    fi
    if [[ -z "$listing" ]]; then
        if [[ -n "$scan_base_id" && "$common" == "$REPOSITORY/.git" ]] && still_primary_only "$common"; then
            return 0
        fi
        listing="$scratch/worktrees"
        if ! read_inventory list "$REPOSITORY" > "$listing"; then
            preview_drain
            add_row error "worktree listing failed" n/a "$REPOSITORY"
            errors=$(( errors + 1 ))
            return 0
        fi
    fi
    live_header="Worktrees — status / HEAD age / disk usage"
    live_begin "$listing"
    while IFS= read -r -d '' line; do
        if [[ -z "$line" ]]; then
            [[ -z "$path" ]] || check_worktree "$path" "$locked" "$head" "$prunable"
            path="" head="" locked=0 prunable=0
            scan_head="" scan_commit_time="" scan_verified=0 scan_size_key="" scan_task=""
            continue
        fi
        case "$line" in
            worktree\ *)
                path="${line#worktree }"
                [[ -n "$PRIMARY_WORKTREE" ]] || PRIMARY_WORKTREE="$path"
                ;;
            locked*) locked=1 ;;
            prunable*) prunable=1 ;;
            HEAD\ *) head="${line#HEAD }"; scan_head="$head" ;;
            commitTime\ *)
                scan_commit_time="${line#commitTime }"
                [[ "$scan_commit_time" =~ ^(0|[1-9][0-9]*)$ ]] || scan_commit_time=""
                ;;
            sizeKey\ *) scan_size_key="${line#sizeKey }" ;;
            verified) scan_verified=1 ;;
            task\ *) scan_task="${line#task }" ;;
        esac
    done < "$listing"
    [[ -z "$path" ]] || check_worktree "$path" "$locked" "$head" "$prunable"
    if [[ "$registered_live" -eq 0 && "$APPLY" -eq 1 ]]; then
        clear_progress
        live_paths=() live_results=()
    fi
}

# Progress frames are display-only. The original repository result frames
# remain in discovery order and supply the eligibility pass.
read_registered_scan() {
    local age
    while IFS= read -r -d '' primary && IFS= read -r -d '' base &&
        IFS= read -r -d '' base_id && IFS= read -r -d '' inventory_file; do
        case "$primary" in
            pending)
                live_add "$base" "$inventory_file"
                ;;
            preflight)
                live_header="Worktrees — preparing metadata"
                report_event phase "Preparing metadata"
                live_render 0
                ;;
            metadata)
                age="-"
                if [[ "$base_id" =~ ^(0|[1-9][0-9]*)$ ]]; then
                    age="$(human_age "$(( NOW - base_id ))")"
                fi
                report_event metadata "$base" "$inventory_file" "$age"
                live_worktree "$base" "metadata ready / $age"
                ;;
            *)
                return 0
                ;;
        esac
    done <&4
    return 1
}

load_codex_sessions
if [[ "$FORCE" -eq 0 ]]; then
    show_progress "Checking activity..."
    load_activity
fi
discovery_file=""
discovery_paths=()
if [[ -n ${WORKTREE_MANAGER_REGISTERED:-} ]]; then
    discovery_file="$WORKTREE_MANAGER_REGISTERED"
elif [[ -n ${WORKTREE_MANAGER_REPOSITORIES:-} ]]; then
    discovery_file="$WORKTREE_MANAGER_REPOSITORIES"
elif [[ "$SCAN_TREE" -eq 0 ]]; then
    discovery_paths+=("$ROOT")
else
    show_progress "Discovering repositories..."
    discovery_file="$scratch/repositories"
    if ! find "$ROOT" \
        -type d \( -name node_modules -o -name .venv -o -name venv \
        -o -name target -o -name dist -o -name build -o -name .next \
        -o -name .worktrees -o -name .claude -o -name .codex \
        -o -name .cache -o -name __pycache__ \) -prune \
        -o -type d -exec test -e '{}/.git' \; -print0 -prune \
        > "$discovery_file"; then
        clear_progress
        echo "error: some directories could not be scanned under $ROOT" >&2
        errors=$(( errors + 1 ))
    fi
fi
if [[ -n ${discovery_file:-} ]]; then
    while IFS= read -r -d '' repo; do
        discovery_paths+=("$repo")
    done < "$discovery_file"
fi
discovered=0
repository_progress Discovering 0 "${#discovery_paths[@]}"
if [[ -n ${WORKTREE_MANAGER_REGISTERED:-} ]]; then
    scan_operation=scan
    if [[ "$presentation" == 1 ]] || (( progress_columns >= 48 && progress_rows > 3 )); then
        scan_operation=scan-live
        registered_live=1
    fi
    exec 4< <("$WORKTREE_MANAGER_EXECUTABLE" internal-cleanup-inventory "$scan_operation" "$REQUESTED_BASE")
fi
for repo in ${discovery_paths[@]+"${discovery_paths[@]}"}; do
    primary="" base="" base_id="" inventory_file=""
    if [[ -n ${WORKTREE_MANAGER_REGISTERED:-} ]]; then
        if ! read_registered_scan; then
            clear_progress
            echo "error: incomplete repository scan" >&2
            exit 1
        fi
    fi
    add_repository "$repo" "$primary" "$base" "$base_id" "$inventory_file"
    discovered=$(( discovered + 1 ))
    repository_progress Discovering "$discovered" "${#discovery_paths[@]}"
done
[[ -z ${WORKTREE_MANAGER_REGISTERED:-} ]] || exec 4<&-
repository_progress Scanning 0 "${#repositories[@]}"
# Batch ordinary discovery in the same process, without updating the registry.
# Show pending rows before the metadata preflight starts. The initial listing
# is for presentation only; the preview or normal fallback supplies decisions.
preview_batch=0
if [[ "$APPLY" == 0 && -z ${WORKTREE_MANAGER_REGISTERED:-} && ${#repositories[@]} -gt 0 ]]; then
    preview_operation=preview
    if [[ "$presentation" == 1 ]] || (( progress_columns >= 48 && progress_rows > 3 )); then
        preview_operation=preview-live
        registered_live=1
    fi
    printf '%s\0' "${repository_ids[@]}" > "$scratch/preview-repositories"
    exec 4< <("$WORKTREE_MANAGER_EXECUTABLE" internal-cleanup-inventory "$preview_operation" "$REQUESTED_BASE" "$TARGET_WORKTREE" "$scratch/preview-repositories")
    preview_batch=1
fi
for repo in ${repositories[@]+"${repositories[@]}"}; do
    if [[ "$preview_batch" -eq 1 ]]; then
        if read_registered_scan; then
            if [[ "$primary" == "$repo" ]]; then
                scan_bases[repositories_checked]="$base"
                scan_ids[repositories_checked]="$base_id"
                scan_listings[repositories_checked]="$inventory_file"
            fi
        else
            # Fall back to the ordinary per-checkout safety checks.
            preview_batch=0
            exec 4<&-
        fi
    fi
    scan_repository "$repo"
    repositories_checked=$(( repositories_checked + 1 ))
    # Preserve the completed repository counter at each boundary, even when
    # live worktree rows remain in memory for the next repository.
    clear_progress
    repository_progress Scanning "$repositories_checked" "${#repositories[@]}"
done
[[ "$preview_batch" -eq 0 ]] || exec 4<&-
preview_drain
if [[ -n "$TARGET_WORKTREE" && "$target_seen" -eq 0 ]]; then
    add_row error "not a registered worktree" n/a "$TARGET_WORKTREE"
    errors=$(( errors + 1 ))
fi
clear_progress
if [[ "$presentation" == 1 ]]; then
    load_session_titles
    report_summary
fi
if [[ "$JSON" -eq 1 ]]; then
    print_json
    exit $(( errors > 0 ))
fi
if [[ "$presentation" == 0 ]]; then
    load_session_titles
    print_rows
    echo
    echo "Repositories checked: $repositories_checked"
    echo "Worktrees checked: $checked_worktrees"
fi

if [[ ${#to_remove[@]} -eq 0 ]]; then
    [[ "$presentation" == 1 ]] || echo "Nothing to remove."
    exit $(( errors > 0 ))
fi

if [[ "$presentation" == 0 ]]; then
printf 'Estimated reclaimable space (eligible worktrees): %s%s%s' "$GREEN" "$(human_size "$reclaim_kib")" "$RESET"
if (( unknown_sizes > 0 )); then
    printf ' (plus %s worktree(s) with unknown size)' "$unknown_sizes"
fi
printf '\n'
fi

if [[ $APPLY -eq 0 ]]; then
    [[ "$presentation" == 1 ]] || echo "${#to_remove[@]} worktree(s) would be removed. Re-run with -y to remove."
    exit $(( errors > 0 ))
fi

removed=0
RECHECK=1
for (( i=0; i<${#to_remove[@]}; i++ )); do
    path="${to_remove[i]}"
    REPOSITORY="${removal_repos[i]}"
    BASE_BRANCH="${removal_bases[i]}"
    PRIMARY_WORKTREE="${removal_primaries[i]}"
    NOW=$(date +%s)
    report_event rechecking "$path" "$REPOSITORY"
    show_progress "Rechecking removal $(( i + 1 ))/${#to_remove[@]}..."
    if [[ -n "${removal_stale_heads[i]}" ]]; then
        if inspect_stale "$path" "${removal_stale_heads[i]}" \
            && "$WORKTREE_MANAGER_EXECUTABLE" internal-stale-registration remove "$REPOSITORY" "$path" "${removal_stale_heads[i]}"; then
            clear_progress
            echo "Removed stale Git registration for $path"
            removed=$(( removed + 1 ))
            if [[ -n ${WORKTREE_MANAGER_RECEIPTS:-} ]]; then
                printf '%s\0' "$path" >> "$WORKTREE_MANAGER_RECEIPTS"
            fi
            report_event removed "$path" "$REPOSITORY"
        else
            clear_progress
            report_event retained "$path" "$REPOSITORY" "${CHECK_REASON:-registration removal refused}"
            echo "Retaining $path: ${CHECK_REASON:-registration removal refused}" >&2
            errors=$(( errors + 1 ))
        fi
        continue
    fi
    if [[ "$FORCE" -eq 1 ]]; then
        if ! inspect_force "$path" "${removal_force_heads[i]}"; then
            clear_progress
            report_event retained "$path" "$REPOSITORY" "$CHECK_REASON"
            echo "Retaining $path: $CHECK_REASON" >&2
            errors=$(( errors + 1 ))
            continue
        fi
        clear_progress
        echo "Force-removing $path; local files will be discarded"
        if git -C "$REPOSITORY" worktree remove --force --force "$path"; then
            removed=$(( removed + 1 ))
            if [[ -n ${WORKTREE_MANAGER_RECEIPTS:-} ]]; then
                printf '%s\0' "$path" >> "$WORKTREE_MANAGER_RECEIPTS"
            fi
            report_event removed "$path" "$REPOSITORY"
        else
            report_event retained "$path" "$REPOSITORY" "Git removal failed"
            echo "error: removal failed for $path; continuing" >&2
            errors=$(( errors + 1 ))
        fi
        continue
    fi
    if ! inspect_worktree "$path" 0; then
        clear_progress
        report_event retained "$path" "$REPOSITORY" "$CHECK_REASON"
        echo "Retaining $path: $CHECK_REASON"
        case "$CHECK_REASON" in *failed|*unavailable) errors=$(( errors + 1 )) ;; esac
        continue
    fi
    clear_progress
    if [[ "$WIP_PUSH" -eq 1 ]] \
        && ! save_wip_worktree "$path" "${removal_urls[i]}" "${removal_branches[i]}"; then
        report_event retained "$path" "$REPOSITORY" "$CHECK_REASON"
        echo "Retaining $path: $CHECK_REASON" >&2
        errors=$(( errors + 1 ))
        continue
    fi
    remove_options=()
    if [[ "$ACCEPT_DIRTY" -eq 1 ]]; then
        remove_options+=(--force)
        echo "Force-removing $path; local files will be discarded"
    elif [[ "$ACCEPT_IGNORED" -eq 1 ]]; then
        echo "Removing $path; ignored artifacts will be discarded"
    else
        echo "Removing $path"
    fi
    released_task_lock=0
    managed_task="${WORKTREE_MANAGER_FORCE_TASK:-${CHECK_ARCHIVE_TASK:-}}"
    if [[ -n "$managed_task" ]]; then
        if ! check_task_protection "$path" || ! inspect_lock "$path"; then
            report_event retained "$path" "$REPOSITORY" "task identity, protection, or lock changed"
            echo "Retaining $path: task identity, protection, or lock changed" >&2
            errors=$(( errors + 1 ))
            continue
        fi
    fi
    if [[ -n "$CHECK_ARCHIVE_TASK" ]]; then
        # Keep Git's task lock through the last owner lookup and file checks.
        load_activity
        inspected_head="$CHECK_HEAD"
        if ! inspect_activity "$path" || ! inspect_index_flags "$path" || ! inspect_ignored_files "$path" \
            || ! inspect_git_state "$path" || [[ "$CHECK_HEAD" != "$inspected_head" ]]; then
            report_event retained "$path" "$REPOSITORY" "activity, files, or Git state changed during archive verification"
            echo "Retaining $path: activity, files, or Git state changed during archive verification" >&2
            errors=$(( errors + 1 ))
            continue
        fi
        # A thread can reopen while activity and files are being inspected.
        if ! check_task_protection "$path"; then
            report_event retained "$path" "$REPOSITORY" "archive protection changed before unlock"
            echo "Retaining $path: archive protection changed before unlock" >&2
            errors=$(( errors + 1 ))
            continue
        fi
    fi
    if [[ -n "$managed_task" && "$CHECK_MANAGED_LOCK" -eq 1 ]]; then
        # Release the task lock only for the native removal command. One
        # --force still respects a lock acquired before removal.
        if ! git -C "$REPOSITORY" worktree unlock "$path"; then
            report_event retained "$path" "$REPOSITORY" "could not release its task lock"
            echo "Retaining $path: could not release its task lock" >&2
            errors=$(( errors + 1 ))
            continue
        fi
        released_task_lock=1
        if [[ -z "$CHECK_ARCHIVE_TASK" ]] && ! check_task_protection "$path"; then
            if ! restore_task_lock "$path" "$managed_task"; then
                echo "error: could not restore the task lock for $path" >&2
            fi
            report_event retained "$path" "$REPOSITORY" "task identity or protection changed after its manager lock was released"
            echo "Retaining $path: task identity or protection changed after its manager lock was released" >&2
            errors=$(( errors + 1 ))
            continue
        fi
    fi
    if git -C "$REPOSITORY" worktree remove ${remove_options[@]+"${remove_options[@]}"} "$path"; then
        removed=$(( removed + 1 ))
        if [[ -n ${WORKTREE_MANAGER_RECEIPTS:-} ]]; then
            printf '%s\0' "$path" >> "$WORKTREE_MANAGER_RECEIPTS"
        fi
        report_event removed "$path" "$REPOSITORY"
    else
        if [[ "$released_task_lock" -eq 1 ]] \
            && ! restore_task_lock "$path" "$managed_task"; then
            echo "error: could not restore the task lock for $path" >&2
        fi
        report_event retained "$path" "$REPOSITORY" "Git removal failed"
        echo "error: removal failed for $path; continuing" >&2
        errors=$(( errors + 1 ))
    fi
done
[[ "$presentation" == 1 ]] || printf 'Removed %s worktree(s).\n' "$removed"
exit $(( errors > 0 ))

