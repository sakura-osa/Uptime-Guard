#!/bin/sh
# Optionally allow explicitly trusted origins to frame the web UI.
set -eu

ancestors="${FRAME_ANCESTORS:-}"
[ -n "$ancestors" ] || exit 0

headers_file="${1:-/etc/nginx/snippets/security-headers.conf}"
if [ ! -f "$headers_file" ]; then
    echo "frame-ancestors: security headers file not found: $headers_file" >&2
    exit 1
fi

remaining="$ancestors"
sources=""
while :; do
    case "$remaining" in
        *,*)
            origin="${remaining%%,*}"
            remaining="${remaining#*,}"
            has_more=true
            ;;
        *)
            origin="$remaining"
            has_more=false
            ;;
    esac

    case "$origin" in
        *[!A-Za-z0-9:./-]*)
            echo "frame-ancestors: invalid origin '$origin'; use exact http(s) origins without spaces or paths" >&2
            exit 1
            ;;
    esac
    if ! printf '%s\n' "$origin" | grep -Eq '^https?://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$'; then
        echo "frame-ancestors: invalid origin '$origin'; use exact http(s) origins without spaces or paths" >&2
        exit 1
    fi

    sources="$sources $origin"
    [ "$has_more" = true ] || break
done

if ! grep -Fq "frame-ancestors 'self';" "$headers_file" ||
   ! grep -Fq 'add_header X-Frame-Options "SAMEORIGIN" always;' "$headers_file"; then
    echo "frame-ancestors: expected default framing directives were not found in $headers_file" >&2
    exit 1
fi

temp_file="$(mktemp "${headers_file}.XXXXXX")"
trap 'rm -f "$temp_file"' 0 HUP INT TERM
sed \
    -e "s|frame-ancestors 'self';|frame-ancestors 'self'$sources;|" \
    -e '/add_header X-Frame-Options "SAMEORIGIN" always;/d' \
    "$headers_file" >"$temp_file"
mv "$temp_file" "$headers_file"
trap - 0 HUP INT TERM
echo "frame-ancestors: configured explicit trusted origins"
