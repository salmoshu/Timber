#!/usr/bin/env bash
# Keep the failing command's exit status and show the useful tail on its check.
set -euo pipefail
log="$(mktemp)"
trap 'rm -f -- "$log"' EXIT
if "$@" 2>&1 | tee "$log"; then
  exit 0
else
  status=$?
fi
details="$(tail -n 40 "$log" | tr -d '\r' | tail -c 6000)"
details="${details//%/%25}"
details="${details//$'\n'/%0A}"
printf '::error title=%s %s failed::%s\n' "$1" "${2:-}" "${details:-Exit code $status}"
exit "$status"
