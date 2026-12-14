#!/bin/bash

render_config() {

    local -a config_files=()
    local template_file=""
    local output_file=""
    local verbose=0

    #
    # Parse args
    #
    while [[ $# -gt 0 ]]; do
        case "$1" in
            -c|--config)
                if [[ -z "$2" ]]; then
                    echo "❌ missing config file after $1"
                    return 1
                fi

                config_files+=("$2")
                shift 2
                ;;

            -t|--template)
                if [[ -z "$2" ]]; then
                    echo "❌ missing template file after $1"
                    return 1
                fi

                template_file="$2"
                shift 2
                ;;

            -o|--output)
                if [[ -z "$2" ]]; then
                    echo "❌ missing output file after $1"
                    return 1
                fi

                output_file="$2"
                shift 2
                ;;

            -v|--verbose)
                verbose=1
                shift
                ;;

            -h|--help)
                cat <<EOF

Usage:

  Batch mode:
    render_config -c <config_file> [-c <config_file> ...] [-v]

  Template mode:
    render_config \\
      -c <base_config> \\
      -c <override_config> \\
      -t <template_file> \\
      -o <output_file> [-v]

Options:
  -c, --config       Config JSON file.
                     Can be specified multiple times.
                     Later files override earlier files.

  -t, --template     Template file to render.

  -o, --output       Output file.

  -v, --verbose      Show detailed replacement information.

  -h, --help         Show this help.

Examples:

  # Single config
  render_config -c ./build-vars.json

  # Multiple configs
  render_config \\
    -c ./build-vars_base.json \\
    -c ./build-vars.json

  # Template mode with multiple configs
  render_config \\
    -c ./build-vars_base.json \\
    -c ./build-vars.json \\
    -t ./.env.template \\
    -o ../.env.dev

Merge order:

  -c build-vars_base.json
  -c build-vars.json

The result is equivalent to:

  base config + override config

If the same key exists in multiple files,
the value from the later file wins.

For example:

  build-vars_base.json:
    {
      "API_HOST": "http://localhost",
      "DEBUG": "false"
    }

  build-vars.json:
    {
      "API_HOST": "http://localhost",
      "DEBUG": "true"
    }

Result:

    API_HOST=http://localhost
    DEBUG=true

Template format:

  API_HOST={{API_HOST}}
  API_PORT={{API_PORT}}
  BUILD_TIME={{build_time}}

EOF
                return 0
                ;;

            *)
                echo "❌ unknown option: $1"
                echo "Use -h for help"
                return 1
                ;;
        esac
    done

    #
    # Validate config files
    #
    if [[ ${#config_files[@]} -eq 0 ]]; then
        echo "❌ config file is required"
        echo
        echo "Usage:"
        echo "  render_config -c <config_file> [-c <config_file> ...]"
        echo "  render_config -c <config> [-c <config>] -t <template> -o <output>"
        return 1
    fi

    #
    # Template mode:
    # -t and -o must be specified together
    #
    if [[ -n "$template_file" && -z "$output_file" ]]; then
        echo "❌ output file is required when using template mode"
        return 1
    fi

    if [[ -z "$template_file" && -n "$output_file" ]]; then
        echo "❌ template file is required when using output mode"
        return 1
    fi

    #
    # Common validation
    #
    echo ">>> ✳️ Rendering config"

    local i
    for i in "${!config_files[@]}"; do
        echo "=> Config[$((i + 1))]: ${config_files[$i]}"
    done

    if [[ ${#config_files[@]} -gt 1 ]]; then
        echo "=> Merge: later config overrides earlier config"
    fi

    if [[ -n "$template_file" ]]; then
        echo "=> Template: $template_file"
        echo "=> Output: $output_file"
    fi

    if [[ $verbose -eq 1 ]]; then
        echo "=> Verbose: enabled"
    fi

    #
    # Check jq
    #
    command -v jq >/dev/null || {
        echo "❌ jq required"
        return 1
    }

    #
    # Check config files
    #
    for config_file in "${config_files[@]}"; do

        if [[ ! -f "$config_file" ]]; then
            echo "❌ config not found: $config_file"
            return 1
        fi

        if ! jq empty "$config_file" >/dev/null 2>&1; then
            echo "❌ invalid config JSON: $config_file"
            return 1
        fi

        #
        # Ensure every config is an object.
        #
        if [[ "$(jq -r 'type' "$config_file")" != "object" ]]; then
            echo "❌ config must contain a JSON object: $config_file"
            return 1
        fi
    done

    #
    # Merge all config files.
    #
    # jq:
    #
    #   . + $file
    #
    # means keys in $file override keys in the current object.
    #
    # Example:
    #
    #   base:
    #     { "A": 1, "B": 2 }
    #
    #   override:
    #     { "B": 3, "C": 4 }
    #
    # Result:
    #     { "A": 1, "B": 3, "C": 4 }
    #
    local merged_config
    merged_config=$(jq -s '
        reduce .[] as $item ({}; . + $item)
    ' "${config_files[@]}") || {
        echo "❌ failed to merge config files"
        return 1
    }

    #
    # Build time is generated once for the entire render operation.
    #
    local build_time
    build_time=$(date -u +"%Y-%m-%dT%H:%M:%SZ")  # UTC: the trailing Z means UTC

    #
    # ============================================================
    # Template mode
    # ============================================================
    #
    if [[ -n "$template_file" ]]; then

        echo
        echo ">>> Rendering template"
        echo "=> Source : $template_file"
        echo "=> Output : $output_file"

        #
        # Make output/template path relative to ROOT_DIR
        # when ROOT_DIR is defined.
        #
        local template_path="$template_file"
        local output_path="$output_file"

        if [[ -n "${ROOT_DIR:-}" ]]; then

            case "$template_path" in
                /*) ;;
                *) template_path="${ROOT_DIR}/${template_path}" ;;
            esac

            case "$output_path" in
                /*) ;;
                *) output_path="${ROOT_DIR}/${output_path}" ;;
            esac

        fi

        #
        # Validate template
        #
        if [[ ! -f "$template_path" ]]; then
            echo "❌ template not found: $template_path"
            return 1
        fi

        #
        # Create output directory if necessary.
        #
        local output_dir
        output_dir="$(dirname "$output_path")"

        if [[ "$output_dir" != "." && ! -d "$output_dir" ]]; then

            mkdir -p "$output_dir" || {
                echo "❌ failed to create output directory: $output_dir"
                return 1
            }

        fi

        #
        # Create temporary file.
        #
        local tmp
        tmp=$(mktemp) || {
            echo "❌ failed to create temporary file"
            return 1
        }

        cp "$template_path" "$tmp" || {
            echo "❌ failed to copy template"
            rm -f "$tmp"
            return 1
        }

        #
        # Get all keys from merged config.
        #
        local keys
        keys=$(jq -r 'keys[]' <<< "$merged_config")

        local replace_count=0
        local missing_count=0

        #
        # Render config variables.
        #
        while IFS= read -r key; do

            [[ -z "$key" ]] && continue

            local value

            value=$(jq -r --arg k "$key" \
                'if (.[$k] == null) then "" else (.[$k] | tostring) end' \
                <<< "$merged_config")

            #
            # Empty values are skipped.
            # This preserves {{KEY}} in the template.
            #
            if [[ -z "$value" || "$value" == "null" ]]; then
                continue
            fi

            if grep -qF "{{${key}}}" "$tmp"; then

                if [[ $verbose -eq 1 ]]; then
                    echo "    replace: {{${key}}} => ${value}"
                fi

                local escaped

                escaped=$(printf '%s' "$value" \
                    | sed \
                        -e 's/[&|\\]/\\&/g' \
                        -e ':a;N;$!ba;s/\n/\\n/g'
                )

                sed -i.bak \
                    "s|{{${key}}}|${escaped}|g" \
                    "$tmp"

                rm -f "${tmp}.bak"

                replace_count=$((replace_count + 1))
            fi

        done <<< "$keys"

        #
        # Special variable: build_time
        #
        if grep -qF "{{build_time}}" "$tmp"; then

            if [[ $verbose -eq 1 ]]; then
                echo "    replace: {{build_time}} => ${build_time}"
            fi

            local escaped_build_time

            escaped_build_time=$(printf '%s' "$build_time" \
                | sed \
                    -e 's/[&|\\]/\\&/g' \
                    -e ':a;N;$!ba;s/\n/\\n/g'
            )

            sed -i.bak \
                "s|{{build_time}}|${escaped_build_time}|g" \
                "$tmp"

            rm -f "${tmp}.bak"

            replace_count=$((replace_count + 1))
        fi

        #
        # Detect unresolved placeholders.
        #
        local unresolved
        unresolved=$(grep -oE '\{\{[^}]+\}\}' "$tmp" | sort -u || true)

        if [[ -n "$unresolved" ]]; then

            echo
            echo "WARN: unresolved template variables:"

            while IFS= read -r placeholder; do

                [[ -z "$placeholder" ]] && continue

                echo "  $placeholder"
                missing_count=$((missing_count + 1))

            done <<< "$unresolved"

        fi

        #
        # Validate generated file.
        #
        if ! validate_config "$tmp" "$output_path"; then

            echo "❌ generated file validation failed"

            rm -f "$tmp" "${tmp}.bak"

            return 1
        fi

        #
        # Don't rewrite unchanged output.
        #
        if [[ -f "$output_path" ]] && cmp -s "$output_path" "$tmp"; then

            rm -f "$tmp" "${tmp}.bak"

            echo
            echo "=============================="
            echo "✅ Rendering completed"
            echo "Status  : UNCHANGED"
            echo "Output  : $output_file"
            echo "Replaced: $replace_count"

            if [[ $missing_count -gt 0 ]]; then
                echo "Warning : $missing_count unresolved placeholder(s)"
            fi

            echo "=============================="

            return 0
        fi

        #
        # Replace output.
        #
        mv "$tmp" "$output_path" || {

            echo "❌ failed to write output: $output_path"

            rm -f "$tmp" "${tmp}.bak"

            return 1
        }

        rm -f "${output_path}.bak"

        chmod 644 "$output_path"

        echo
        echo "=============================="
        echo "✅ Rendering completed"
        echo "Status  : UPDATED"
        echo "Output  : $output_file"
        echo "Replaced: $replace_count"

        if [[ $missing_count -gt 0 ]]; then
            echo "Warning : $missing_count unresolved placeholder(s)"
        fi

        echo "=============================="

        return 0
    fi

    #
    # ============================================================
    # Original batch mode
    # ============================================================
    #

    # Load file patterns from merged config.
    #
    # `files` is optional.
    #
    # If at least one config defines `files`, the merged config
    # can be used for batch rendering.
    #
    # Only fail when ALL config files have no `files` definition.
    #
    local has_files=0

    for config_file in "${config_files[@]}"; do
        if jq -e 'has("files") and (.files | type == "array")' \
            "$config_file" >/dev/null 2>&1; then

            has_files=1
            break
        fi
    done

    if [[ $has_files -eq 0 ]]; then

        echo "❌ no files defined in any config"

        echo "Use template mode if you want to render a specific template:"
        echo
        echo "  render_config \\"
        echo "    -c <config> \\"
        echo "    -t <template> \\"
        echo "    -o <output>"

        return 1
    fi

    local patterns
    patterns=$(jq -r '.files[]?' <<< "$merged_config")

    if [[ -z "$patterns" ]]; then
        echo "❌ files is defined but contains no file patterns"
        return 1
    fi

    #
    # Enable globstar
    #
    shopt -s globstar nullglob

    #
    # Expand files + deduplicate while preserving order.
    #
    local files=()
    local -A seen=()

    while IFS= read -r pattern; do

        local matches=( $pattern )

        if [[ ${#matches[@]} -eq 0 ]]; then
            echo "WARN: no match: $pattern"
            continue
        fi

        local new_count=0

        for m in "${matches[@]}"; do

            if [[ -z "${seen[$m]}" ]]; then

                seen[$m]=1
                files+=("$m")

                new_count=$((new_count + 1))
            fi

        done

        echo "=> Pattern $pattern : ${#matches[@]} files (${new_count} unique)"

    done <<< "$patterns"

    if [[ ${#files[@]} -eq 0 ]]; then
        echo "❌ no files to render"
        return 1
    fi

    #
    # Variables from merged config.
    #
    local keys
    keys=$(jq -r 'keys[]' <<< "$merged_config")

    local updated=0
    local failed=0
    local total=${#files[@]}
    local current=0

    local -a updated_list=()
    local -a failed_list=()

    #
    # Fixed height window.
    #
    local use_window=0
    [[ -t 1 && $verbose -eq 0 ]] && use_window=1

    local WINDOW_HEIGHT=10
    local -a recent_status=()

    #
    # Refresh fixed window.
    #
    refresh_window() {

        local header="$1"
        local current_msg="$2"

        printf "\033[%dA" "$WINDOW_HEIGHT"

        local i

        for ((i=0; i<WINDOW_HEIGHT; i++)); do
            printf "\033[2K\n"
        done

        printf "\033[%dA" "$WINDOW_HEIGHT"

        printf "┌─ %s ───────────────────────────────────────\n" "$header"
        printf "│\n"

        local max_show=$((WINDOW_HEIGHT - 4))
        local start=0

        if [[ ${#recent_status[@]} -gt $max_show ]]; then
            start=$(( ${#recent_status[@]} - max_show ))
        fi

        for ((i=start; i<${#recent_status[@]}; i++)); do
            printf "│  %s\n" "${recent_status[$i]}"
        done

        local printed=$(( ${#recent_status[@]} - start ))

        while [[ $printed -lt $max_show ]]; do

            printf "│\n"

            printed=$((printed + 1))

        done

        printf "│  → %s\n" "$current_msg"

        printf "└──────────────────────────────────────────────────────────────\n"
    }

    if [[ $use_window -eq 1 ]]; then

        echo

        local i

        for ((i=0; i<WINDOW_HEIGHT; i++)); do
            echo
        done

        refresh_window "Rendering [ 0/${total} ]" "starting..."

    fi

    #
    # Render files.
    #
    for file in "${files[@]}"; do

        current=$((current + 1))

        local rel_file="$file"

        file="${ROOT_DIR}/${file}"

        if [[ $use_window -eq 1 ]]; then

            refresh_window \
                "Rendering [ ${current}/${total} ]" \
                "processing: $rel_file"

        else

            echo ">>> Rendering: $rel_file"

        fi

        if [[ ! -f "$file" ]]; then

            local st="SKIP     $rel_file (not a file)"

            recent_status+=("$st")

            if [[ $use_window -eq 1 ]]; then

                refresh_window \
                    "Rendering [ ${current}/${total} ]" \
                    "$st"

            else

                echo "  $st"

            fi

            continue
        fi

        if [[ $verbose -eq 1 ]]; then
            echo "    full path: $file"
        fi

        local tmp

        tmp=$(mktemp)

        cp "$file" "$tmp"

        local replace_count=0

        while IFS= read -r key; do

            [[ -z "$key" ]] && continue

            local value

            case "$key" in

                build_time)
                    value="$build_time"
                    ;;

                files)
                    continue
                    ;;

                *)
                    value=$(jq -r --arg k "$key" \
                        'if (.[$k] == null) then "" else (.[$k] | tostring) end' \
                        <<< "$merged_config")
                    ;;

            esac

            [[ -z "$value" || "$value" == "null" ]] && continue

            if grep -qF "{{${key}}}" "$tmp"; then

                if [[ $verbose -eq 1 ]]; then
                    echo "    replace: {{${key}}} => ${value}"
                fi

                local escaped

                escaped=$(printf '%s' "$value" \
                    | sed \
                        -e 's/[&|\\]/\\&/g' \
                        -e ':a;N;$!ba;s/\n/\\n/g'
                )

                sed -i.bak \
                    "s|{{${key}}}|${escaped}|g" \
                    "$tmp"

                rm -f "${tmp}.bak"

                replace_count=$((replace_count + 1))
            fi

        done <<< "$keys"

        #
        # build_time
        #
        if grep -qF "{{build_time}}" "$tmp"; then

            if [[ $verbose -eq 1 ]]; then
                echo "    replace: {{build_time}} => ${build_time}"
            fi

            local escaped_build_time

            escaped_build_time=$(printf '%s' "$build_time" \
                | sed \
                    -e 's/[&|\\]/\\&/g' \
                    -e ':a;N;$!ba;s/\n/\\n/g'
            )

            sed -i.bak \
                "s|{{build_time}}|${escaped_build_time}|g" \
                "$tmp"

            rm -f "${tmp}.bak"

            replace_count=$((replace_count + 1))
        fi

        local final_status=""

        if cmp -s "$file" "$tmp"; then

            rm -f "$tmp" "${tmp}.bak"

            final_status="UNCHANGED $rel_file"

        else

            if ! validate_config "$tmp" "$file"; then

                rm -f "$tmp" "${tmp}.bak"

                failed=$((failed + 1))

                failed_list+=("$rel_file")

                final_status="FAILED   $rel_file"

            else

                mv "$tmp" "$file"

                rm -f "${file}.bak"

                chmod 644 "$file"

                updated=$((updated + 1))

                updated_list+=("$rel_file ($replace_count)")

                final_status="UPDATED  $rel_file ($replace_count)"

            fi
        fi

        recent_status+=("$final_status")

        if [[ $use_window -eq 1 ]]; then

            refresh_window \
                "Rendering [ ${current}/${total} ]" \
                "$final_status"

        else

            echo "  $final_status"

        fi

    done

    #
    # Window end.
    #
    if [[ $use_window -eq 1 ]]; then
        echo
    fi

    echo
    echo "=============================="
    echo "✅ Rendering completed"
    echo "Updated : $updated"
    echo "Failed  : $failed"
    echo "=============================="

    if [[ $updated -gt 0 ]]; then

        echo
        echo "Updated files:"

        for item in "${updated_list[@]}"; do
            echo "  ✓ $item"
        done

    fi

    if [[ $failed -gt 0 ]]; then

        echo
        echo "Failed files:"

        for item in "${failed_list[@]}"; do
            echo "  ✗ $item"
        done

    fi

    [[ $failed -eq 0 ]]
}


validate_config() {

    local file="$1"
    local target_file="${2:-$file}"

    #
    # Validate based on target/output extension rather than tmp extension.
    #
    case "$target_file" in

        *.json)
            jq empty "$file"
            ;;

        *.yaml|*.yml)

            if command -v yq >/dev/null; then

                yq eval '.' "$file" >/dev/null

            else

                echo "WARN: yq missing, skip yaml validation"

                return 0

            fi

            ;;

        *)
            #
            # .env, .conf, .properties, etc.
            # No syntax validation.
            #
            return 0
            ;;

    esac
}