#!/usr/bin/env bash
# Pushes this run's backup copy to branch backup-$PART (one commit, history dropped so the repo stays small).
# Keeps the last 90 minutes of frames, writes lists/backup-$PART.json (frames whose pictures are all here).
set -u
[ -d backup-out ] || { echo "backup: nothing this run"; exit 0; }
B="backup-$PART"; W=$(mktemp -d)
git fetch -q --depth 1 origin "$B" 2>/dev/null && git --work-tree="$W" checkout -q "origin/$B" -- . 2>/dev/null
cp -R backup-out/. "$W"/
python3 - "$W" "$PART" <<'PY'
import os, sys, json, time, shutil, re
root, part = sys.argv[1], sys.argv[2]
now = time.time(); frames = []
try: gaps = json.load(open(f'{root}/uk-gaps.json')) if part == 'radar' else []     # scans without the UK radars (predraw.ts)
except Exception: gaps = []
for t in gaps:
    for d in ('tile', 'rowsbak/tile'): shutil.rmtree(f'{root}/{d}/{int(t)}', ignore_errors=True)
for dp, dn, fn in os.walk(root):
    rel = os.path.relpath(dp, root)
    m = re.search(r'(?:^|/)(\d{9,13})$', rel)
    if not m or not any(f.startswith('sheet') for f in fn): continue
    t = int(m.group(1)); t = t / 1000 if t > 1e12 else t
    if now - t > 5400 and t < now: shutil.rmtree(dp); continue   # older than 90 min (forecast frames kept)
    frames.append(rel)
rb = os.path.join(root, 'rowsbak', 'tile')
if os.path.isdir(rb):
    for d in os.listdir(rb):
        if d.isdigit() and now - int(d) / 1000 > 5400: shutil.rmtree(os.path.join(rb, d))   # 90 min, like the frames
os.makedirs(f'{root}/lists', exist_ok=True)
json.dump(sorted(frames), open(f'{root}/lists/backup-{part}.json', 'w'))
json.dump({"part": part, "at": int(now), "source": "backup"}, open(f'{root}/state-{part}.json', 'w'))
print("backup frames", len(frames))
PY
cd "$W" && git init -q && git checkout -q -b "$B" && git add -A && \
  git -c user.name=ro-weather-bot -c user.email=bot@ro-weather.app commit -qm "backup $(date -u +%FT%TZ)" && \
  git push -qf "https://x-access-token:${GH_TOKEN}@github.com/${GITHUB_REPOSITORY}.git" "$B" && echo "backup pushed to $B"
