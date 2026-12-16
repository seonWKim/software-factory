#!/bin/sh
# Git merge driver `regen-api` (design 05-dependencies): clears a conflict on a generated file whose sources merge
# cleanly. `npm run setup` writes `merge.regen-api.driver = sh scripts/regen-generated.sh %O %A %B %P`; .gitattributes
# sets `merge=regen-api` on docs/api/openapi.json and web/src/api/generated.ts.
#
# Git runs the driver before it updates the work tree, so the merged sources are not on disk yet. The driver finds the
# commit being merged (MERGE_HEAD, else the argument of `git merge`/`git pull` in GIT_REFLOG_ACTION, else FETCH_HEAD),
# merges it with HEAD in memory (`git merge-tree`), and exits 1 unless every conflict in that merge is a file with this
# driver. Otherwise it unpacks the merged tree in a temp directory, runs `npm run gen:api` there and copies the file
# for %P over %A. Exit 1 leaves the conflict as it was, for the resolve run. Offline: it only reads the repository.
#
# Usage: regen-generated.sh <ancestor %O> <ours %A> <theirs %B> <path %P>
set -u
[ "$#" -ge 4 ] || exit 1
ours=$2
path=$4

# merge-tree runs this driver again for the same files: that inner run reports the conflict and stops.
[ -z "${REGEN_GENERATED_ACTIVE:-}" ] || exit 1

top=$(git rev-parse --show-toplevel) || exit 1

other=$(git rev-parse -q --verify MERGE_HEAD^{commit} 2>/dev/null) || other=""
if [ -z "$other" ]; then
  for word in ${GIT_REFLOG_ACTION:-}; do
    case "$word" in -*|merge|pull) continue ;; esac
    other=$(git rev-parse -q --verify "$word^{commit}" 2>/dev/null) && break
    other=""
  done
fi
if [ -z "$other" ] && [ -f "$(git rev-parse --git-dir)/FETCH_HEAD" ]; then
  other=$(sed -n '/not-for-merge/!{s/[[:space:]].*//;p;q;}' "$(git rev-parse --git-dir)/FETCH_HEAD")
  other=$(git rev-parse -q --verify "$other^{commit}" 2>/dev/null) || other=""
fi
[ -n "$other" ] || exit 1

work=$(mktemp -d "${TMPDIR:-/tmp}/regen-generated.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT

merged=$(REGEN_GENERATED_ACTIVE=1 git merge-tree --write-tree --name-only HEAD "$other" 2>/dev/null)
status=$?
[ "$status" -le 1 ] || exit 1
tree=$(printf '%s\n' "$merged" | sed -n 1p)
if [ "$status" -eq 1 ]; then
  # Lines 2.. up to the first blank line are the conflicted paths: each must carry this driver.
  printf '%s\n' "$merged" | sed -n '2,/^$/{/^$/!p;}' > "$work/conflicts"
  while IFS= read -r p; do
    git check-attr merge -- "$p" | grep -q ': regen-api$' || exit 1
  done < "$work/conflicts"
fi

mkdir "$work/tree" || exit 1
git archive "$tree" | tar -x -C "$work/tree" || exit 1
[ ! -d "$top/node_modules" ] || ln -s "$top/node_modules" "$work/tree/node_modules"
(cd "$work/tree" && npm run -s gen:api >/dev/null 2>&1) || exit 1
[ -s "$work/tree/$path" ] || exit 1
cat "$work/tree/$path" > "$ours"
