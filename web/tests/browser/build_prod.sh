#!/bin/sh
# usage: build_prod.sh <web dir> <out dir> [api_base]
set -e
WEB=$1; OUT=$2; API=${3:-http://localhost:8101}
rm -rf "$OUT"; mkdir -p "$OUT"
cp -r "$WEB/src/." "$OUT/"; rm -f "$OUT/css/input.css"
cd "$WEB"
npx @tailwindcss/cli -i ./src/css/input.css -o "$OUT/css/style.css" --minify >/dev/null 2>&1
node scripts/bundle.mjs --src "$WEB/src" --dist "$OUT" | head -3
sed -e 's/{{[a-z_]*}}//g' -e "s#\"api_base_url\": \"\"#\"api_base_url\": \"$API\"#" "$WEB/src/config.json.template" > "$OUT/config.json"
sed -i 's/{{bg_color}}//' "$OUT"/*.html
