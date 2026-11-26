#!/usr/bin/env bash
# Runs in the web container after every `ddev start` (hooks in config.yaml, docs/deployment.md "DDEV"):
# installs what is missing or outdated – packages, models – and builds dist/ when needed.
# Never fails the start: problems are reported, the project still comes up.
set -u
cd /var/www/html || exit 0

say() { echo "upscalr setup: $*"; }
changed=0

# packages: npm writes node_modules/.package-lock.json on every install – missing or older than the lock file → install
if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
    say "installing packages (npm ci) …"
    if npm ci --no-audit --no-fund; then changed=1; else say "npm ci failed – run it by hand: ddev exec npm ci"; exit 0; fi
fi

# models: from this repository's own release; the tag of the last successful fetch is kept next to them
tag=$(node scripts/models-release.mjs key)
stamp=public/models/.release
if [ ! -f public/models/manifest.json ] || [ "$(cat "$stamp" 2>/dev/null)" != "$tag" ]; then
    say "fetching models ($tag) …"
    npm run --silent models:fetch
    case $? in
        0) echo "$tag" > "$stamp"; changed=1 ;;
        2) if [ -f public/models/manifest.json ]; then say "no release for this model state yet – keeping the local models"
           else say "no release for this model state yet – convert them once: ddev exec npm run models"; fi ;;
        *) say "fetching the models failed (offline?) – later: ddev exec npm run models:fetch" ;;
    esac
fi

# build: first start, or packages/models changed
if [ ! -f dist/index.html ] || [ "$changed" = 1 ]; then
    say "building dist/ …"
    npm run --silent build > /tmp/upscalr-build.log 2>&1 \
        && say "build done" \
        || { tail -n 20 /tmp/upscalr-build.log; say "build failed – ddev exec npm run build"; }
fi
exit 0
