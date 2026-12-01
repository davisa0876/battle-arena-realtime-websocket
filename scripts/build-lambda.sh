#!/usr/bin/env bash
# Builds a production Node.js Lambda package under .aws-build/realtime.
# Staging uses production dependencies only (npm ci --omit=dev) and compiled dist/.
#
# Usage: bash scripts/build-lambda.sh
# Env:   LAMBDA_UNZIPPED_MAX_MB (default: 80)
#        LAMBDA_ZIP_MAX_MB (default: 40)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/.aws-build/realtime"
ZIP="$ROOT/.aws-build/realtime-lambda.zip"
UNZIPPED_MAX_MB="${LAMBDA_UNZIPPED_MAX_MB:-80}"
ZIP_MAX_MB="${LAMBDA_ZIP_MAX_MB:-40}"

cd "$ROOT"
npm ci
npm run build

if [ ! -f dist/lambda/handler.js ]; then
  echo "dist/lambda/handler.js missing after build" >&2
  exit 1
fi

rm -rf "$ROOT/.aws-build"
mkdir -p "$OUT"

cp package.json package-lock.json "$OUT/"
cp -r dist "$OUT/dist"

cd "$OUT"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Refuse secrets / dev trees.
for forbidden in .env .env.local tests src .git .github .cursor coverage \
  eslint.config.js eslint.config.mjs vitest.config.ts vitest.config.js \
  tsconfig.json tsconfig.build.json Dockerfile scripts; do
  if [ -e "$forbidden" ]; then
    echo "Refusing to package forbidden path: $forbidden" >&2
    exit 1
  fi
done

if [ ! -d node_modules ]; then
  echo "Production node_modules missing" >&2
  exit 1
fi

# Handler entry must exist (full import is validated in unit tests / CI Node job).
if [ ! -f dist/lambda/handler.js ]; then
  echo "handler missing in package" >&2
  exit 1
fi

UNZIPPED_MB="$(du -sm . | cut -f1)"
echo "Package ready (unzipped): $OUT (${UNZIPPED_MB} MB)"

if [ "$UNZIPPED_MB" -gt "$UNZIPPED_MAX_MB" ]; then
  echo "Unzipped package ${UNZIPPED_MB} MB exceeds budget ${UNZIPPED_MAX_MB} MB." >&2
  exit 1
fi

rm -f "$ZIP"
if command -v zip >/dev/null 2>&1; then
  zip -qr "$ZIP" .
elif command -v python3 >/dev/null 2>&1 || command -v python >/dev/null 2>&1; then
  PYBIN="$(command -v python3 || command -v python)"
  ZIP_OUT="$ZIP" "$PYBIN" - <<'PY'
import os, zipfile
root = os.getcwd()
out = os.environ["ZIP_OUT"]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
    for dirpath, _, filenames in os.walk(root):
        for name in filenames:
            path = os.path.join(dirpath, name)
            zf.write(path, os.path.relpath(path, root))
print(out)
PY
else
  echo "zip or python required to measure packaged size" >&2
  exit 1
fi

ZIP_MB="$(du -sm "$ZIP" | cut -f1)"
echo "Package zip: $ZIP (${ZIP_MB} MB)"

if [ "$ZIP_MB" -gt "$ZIP_MAX_MB" ]; then
  echo "Zipped package ${ZIP_MB} MB exceeds budget ${ZIP_MAX_MB} MB." >&2
  exit 1
fi

echo "CP-06 realtime artifact OK (unzipped=${UNZIPPED_MB}MB zip=${ZIP_MB}MB)"
