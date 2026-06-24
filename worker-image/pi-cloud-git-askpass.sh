#!/usr/bin/env bash
set -euo pipefail

prompt="${1:-}"
case "$prompt" in
  *Username*|*username*)
    printf '%s\n' "${GITHUB_ACTOR:-x-access-token}"
    ;;
  *Password*|*password*)
    printf '%s\n' "${PI_CLOUD_GITHUB_TOKEN:-${GITHUB_TOKEN:-}}"
    ;;
  *)
    printf '\n'
    ;;
esac
