#!/usr/bin/env bash
# Shared helper library for skogmail mise tasks. Sourced, not executed directly.

set -euo pipefail

SKOGMAIL_WORKER="${SKOGMAIL_WORKER:-skogmail}"
SKOGMAIL_D1_ID="${SKOGMAIL_D1_ID:-31aad04f-91ce-4a61-a80a-2227a7071d24}"
SKOGMAIL_DOMAIN="${SKOGMAIL_DOMAIN:-mail.skogai.se}"
SKOGMAIL_URL="${SKOGMAIL_URL:-https://mail.skogai.se}"

cf_json() {
  local err_file rc
  err_file=$(mktemp)
  if cf "$@" -q 2>"$err_file"; then
    rm -f "$err_file"
    return 0
  else
    rc=$?
    if [ -s "$err_file" ]; then
      cat "$err_file" >&2
    fi
    rm -f "$err_file"
    return "$rc"
  fi
}

cf_norm_array() {
  jq -cs 'if length == 0 then [] else .[0] | if type == "array" then . else (.result // .buckets // .items // .databases // []) end end'
}

cf_all() {
  local per_page="$1"
  shift
  (
    local page=1 items count pages_file
    pages_file=$(mktemp)
    trap 'rm -f "$pages_file"' EXIT
    while :; do
      items=$(cf_json "$@" --page "$page" --per-page "$per_page" | cf_norm_array)
      printf '%s\n' "$items" >>"$pages_file"
      count=$(printf '%s\n' "$items" | jq 'length')
      if [ "$count" -lt "$per_page" ]; then
        break
      fi
      page=$((page + 1))
    done
    jq -s 'add // []' "$pages_file"
  )
}

cf_write() {
  local apply="$1"
  shift
  if [ "$apply" = "true" ]; then
    cf_json "$@"
  else
    cf_json "$@" --dry-run
  fi
}

cf_delete() {
  local apply="$1"
  shift
  if [ "$apply" = "true" ]; then
    cf_json "$@" -f
  else
    cf_json "$@" --dry-run
  fi
}

resolve_access_app() {
  local query="$1" apps
  apps=$(cf_all 100 zero-trust access applications list)
  printf '%s\n' "$apps" | jq -c --arg q "$query" 'first(.[] | select(.domain == $q or .id == $q)) // null'
}

build_policies_json() {
  local policy_csv="${1:-}" emails_csv="${2:-}"
  local policies='[]' reusable=""
  if [ -n "$policy_csv" ]; then
    reusable=$(cf_all 100 zero-trust access policies list)
    local IFS=',' ref matched count
    for ref in $policy_csv; do
      ref=$(printf '%s' "$ref" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
      [ -z "$ref" ] && continue
      matched=$(printf '%s\n' "$reusable" | jq -c --arg r "$ref" '[.[] | select(.id == $r or .name == $r)]')
      count=$(printf '%s\n' "$matched" | jq 'length')
      if [ "$count" -ne 1 ]; then
        local known
        known=$(printf '%s\n' "$reusable" | jq -r '[.[].name] | join(", ")')
        printf 'Error: Reusable policy "%s" matched %s policies. Known: %s\n' "$ref" "$count" "$known" >&2
        return 1
      fi
      policies=$(printf '%s\n' "$policies" | jq -c --argjson p "$(printf '%s\n' "$matched" | jq -c '.[0]')" '. + [{id: $p.id, _label: ("reusable \"" + $p.name + "\"")}]')
    done
  fi
  if [ -n "$emails_csv" ]; then
    local include_json
    include_json=$(printf '%s' "$emails_csv" | jq -R 'split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0)) | map({email: {email: .}})')
    if [ "$(printf '%s\n' "$include_json" | jq 'length')" -gt 0 ]; then
      policies=$(printf '%s\n' "$policies" | jq -c --argjson inc "$include_json" --arg raw "$emails_csv" '. + [{name: "allow-list", decision: "allow", include: $inc, _label: ("allow-list " + $raw)}]')
    fi
  fi
  if [ "$(printf '%s\n' "$policies" | jq 'length')" -eq 0 ]; then
    printf 'Error: Provide --policy and/or --emails\n' >&2
    return 1
  fi
  printf '%s\n' "$policies" | jq -c 'to_entries | map(.value + {precedence: (.key + 1)})'
}

emit_json_or_table() {
  local is_json="$1" payload="$2" jq_filter="$3" header="$4"
  if [ "$is_json" = "true" ]; then
    printf '%s\n' "$payload" | jq .
    return 0
  fi
  local rows
  rows=$(printf '%s\n' "$payload" | jq -r "$jq_filter")
  if [ -z "$rows" ]; then
    printf '(none)\n'
    return 0
  fi
  {
    printf '%s\n' "$header"
    printf '%s\n' "$rows"
  } | column -t -s $'\t'
}

dry_run_note() {
  local apply="$1"
  if [ "$apply" != "true" ]; then
    printf '(dry run, validated by cf --dry-run; pass --apply to commit)\n'
  fi
}

api_call() {
  local method="$1" path="$2" body="${3:-}"
  local base="${SKOGMAIL_URL%/}"
  local url="${base}${path}"
  local -a curl_args=(-sS -X "$method" -H "Accept: application/json")

  if [ -n "${CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
    curl_args+=(-H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}" -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}")
  fi
  if [ -n "${CF_ACCESS_JWT:-}" ]; then
    curl_args+=(-H "Cf-Access-Jwt-Assertion: ${CF_ACCESS_JWT}")
  fi
  if [ -n "$body" ]; then
    curl_args+=(-H "Content-Type: application/json" --data "$body")
  fi

  local raw status resp_body err_msg
  raw=$(curl "${curl_args[@]}" -w $'\n%{http_code}' "$url")
  status="${raw##*$'\n'}"
  resp_body="${raw%$'\n'*}"

  if [ "$status" -ge 300 ] 2>/dev/null || [ "$status" -lt 200 ] 2>/dev/null; then
    err_msg=$(printf '%s' "$resp_body" | jq -r '.error // empty' 2>/dev/null || true)
    if [ -z "$err_msg" ]; then
      printf 'Error: HTTP %s from %s %s\n' "$status" "$method" "$url" >&2
      printf 'Hint: Set CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET, CF_ACCESS_JWT, or SKOGMAIL_URL=http://127.0.0.1:8787\n' >&2
    else
      printf 'Error: HTTP %s from %s %s: %s\n' "$status" "$method" "$url" "$err_msg" >&2
    fi
    return 1
  fi

  if ! printf '%s' "$resp_body" | jq -e . >/dev/null 2>&1; then
    printf 'Error: Non-JSON response from %s %s (Cloudflare Access login redirect?)\n' "$method" "$url" >&2
    printf 'Hint: Set CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET, CF_ACCESS_JWT, or SKOGMAIL_URL=http://127.0.0.1:8787\n' >&2
    return 1
  fi

  printf '%s\n' "$resp_body"
}

resolve_alias_id() {
  local ref="$1"
  if [[ "$ref" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$ref"
    return 0
  fi
  local encoded resp id
  encoded=$(jq -rn --arg q "$ref" '$q|@uri')
  resp=$(api_call GET "/api/aliases?q=${encoded}")
  id=$(printf '%s\n' "$resp" | jq -r --arg addr "$ref" 'first(.aliases[]? | select(.address == ($addr | ascii_downcase)) | .id) // empty')
  if [ -z "$id" ]; then
    printf 'Error: Alias not found: %s\n' "$ref" >&2
    return 1
  fi
  printf '%s\n' "$id"
}
