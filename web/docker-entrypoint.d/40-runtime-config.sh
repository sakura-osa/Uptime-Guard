#!/bin/sh
# Prepares the web UI's /config.json (and the page body class) from the container environment when
# the container starts, so one pre-built image works for every deployment.
#
#   - config.json is created from config.json.template when the image does not contain one
#     (images built by scripts/release-images.sh); an existing one keeps the values it was built with
#   - values from the environment are then applied (an unset or empty variable changes nothing):
#       version           APP_VERSION (legacy fallback: version)
#       build_time        BUILD_TIME  (legacy fallback: build_time)
#       production_mode   PRODUCTION_MODE (legacy fallback: production_mode)
#       api_base_url      API_BASE_URL (legacy fallback: api_base_url)
#                         (URL under which the BROWSER reaches the backend API)
#       db_mode           DB_MODE        (shown in the UI footer)
#   - {{bg_color}} in the html pages is replaced by $bg_color (empty by default)
set -eu

ROOT="${WEB_ROOT:-/usr/share/nginx/html}"
CONF="${WEB_CONFIG_JSON:-$ROOT/config.json}"
TEMPLATE="${WEB_CONFIG_TEMPLATE:-$ROOT/config.json.template}"

# json_escape VALUE: escape for use inside a JSON string, then for a sed replacement
sed_json_value() {
    printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | sed -e 's/[\\&|]/\\&/g'
}

# set_str KEY VALUE: replace the string value of "KEY" in the JSON file; empty VALUE = keep.
set_str() {
    key="$1"
    val="$2"
    [ -n "$val" ] || return 0
    esc="$(sed_json_value "$val")"
    sed -i "s|\"$key\": *\"[^\"]*\"|\"$key\": \"$esc\"|" "$CONF"
    echo "runtime-config: $key applied"
}

if [ ! -f "$CONF" ]; then
    if [ -f "$TEMPLATE" ]; then
        # empty values; the real ones are applied below
        sed -e 's|{{version}}||' -e 's|{{build_time}}||' -e 's|{{production_mode}}||' \
            -e 's|{{api_base_url}}||' -e 's|{{db_mode}}||' "$TEMPLATE" >"$CONF"
        echo "runtime-config: created $CONF from the template"
    else
        echo "runtime-config: neither $CONF nor $TEMPLATE found, skipping"
        exit 0
    fi
fi

# Prefer uppercase env keys; keep lowercase as temporary legacy fallback.
set_str version "${APP_VERSION:-${version:-}}"
set_str build_time "${BUILD_TIME:-${build_time:-}}"
set_str production_mode "${PRODUCTION_MODE:-${production_mode:-}}"
set_str api_base_url "${API_BASE_URL:-${api_base_url:-}}"
set_str db_mode "${DB_MODE:-}"

if [ -z "${API_BASE_URL:-${api_base_url:-}}" ] && grep -q '"api_base_url": *""' "$CONF"; then
    echo "runtime-config: WARNING API_BASE_URL is not set; the UI will call the API on its own origin" >&2
fi

for page in "$ROOT"/*.html; do
    [ -f "$page" ] || continue
    if grep -q '{{bg_color}}' "$page"; then
        sed -i "s|{{bg_color}}|$(printf '%s' "${bg_color:-}" | sed -e 's/[\\&|]/\\&/g')|g" "$page"
    fi
done
