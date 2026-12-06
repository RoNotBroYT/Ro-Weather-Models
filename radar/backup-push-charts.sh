#!/usr/bin/env bash
# Chart backup (1 Dec): this run's new chart files go on top of branch backup-charts-<model> (only new files are
# sent). When a new model run goes on show, the branch starts afresh with only that run (old runs dropped).
set -u
[ -d backup-out ] || { echo "chart backup: nothing this run"; exit 0; }
case "$PART" in charts) M=gfs;; ecmwf) M=ecmwf;; aifs) M=aifs;; icon) M=icon;; gfsx) M=gfsx;; *) exit 0;; esac
B="backup-charts-$M"; W=$(mktemp -d); URL="https://x-access-token:${GH_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
RUN=$(python3 -c "import json;print(json.load(open('backup-out/$M/meta.json'))['run'])" 2>/dev/null || echo "")
if git clone -q --depth 1 --single-branch -b "$B" "$URL" "$W" 2>/dev/null; then
  OLD=$(python3 -c "import json;print(json.load(open('$W/$M/meta.json'))['run'])" 2>/dev/null || echo "")
  if [ -n "$RUN" ] && [ "$RUN" != "$OLD" ]; then
    # New run on show: keep only files of this run (plus lists), on a fresh branch. ECMWF keeps the run before too (run switch).
    cp -R backup-out/. "$W"/
    ( cd "$W" && find . -path ./.git -prune -o -type f -print | grep -E '/1[0-9]{12}(/|\.|-)' | grep -v "$RUN" | { if [ "$M" = ecmwf ] && [ -n "$OLD" ]; then grep -v "$OLD"; else cat; fi; } | xargs rm -f && rm -rf .git && git init -q && git checkout -q -b "$B" )
  else cp -R backup-out/. "$W"/
  fi
else
  ( cd "$W" && git init -q && git checkout -q -b "$B" ); cp -R backup-out/. "$W"/
fi
cd "$W" && git add -A && { git diff --cached --quiet && { echo "chart backup: no change"; exit 0; }; } ; \
  git -c user.name=ro-weather-bot -c user.email=bot@ro-weather.app commit -qm "charts $M $(date -u +%FT%TZ)" && \
  git push -qf "$URL" "$B" && echo "chart backup pushed to $B ($(git ls-files | wc -l) files)"
