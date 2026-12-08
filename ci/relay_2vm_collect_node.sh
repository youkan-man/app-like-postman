#!/usr/bin/env bash
set -euo pipefail

node_status_file=.local_relay/output/node-regression.exit-code

if [[ $# == 1 && $1 == --check ]]; then
  if [[ ! -f "$node_status_file" ]]; then
    echo 'Node/vendor verification did not record an exit code.' >&2
    exit 2
  fi
  node_exit_code=$(cat "$node_status_file")
  if [[ ! "$node_exit_code" =~ ^(0|[1-9][0-9]{0,2})$ ]] || ((node_exit_code > 255)); then
    echo 'Node/vendor verification exit code is incomplete or invalid.' >&2
    exit 2
  fi
  if ((node_exit_code != 0)); then
    echo "Node/vendor verification failed (exit $node_exit_code); preceding step retained its artifacts." >&2
  else
    echo 'Node/vendor verification passed (exit 0).'
  fi
  exit "$node_exit_code"
fi

if (($# != 0)); then
  echo 'Usage: relay_2vm_collect_node.sh [--check]' >&2
  exit 2
fi

mkdir -p .local_relay/output
# Invalidate any prior success and Node output before starting on a reused VM.
printf 'running\n' >"$node_status_file"
printf 'Skipped: vendor verification has not passed.\n' >.local_relay/output/node-regression.log
if { python3 ci/vendor_typescript.py --check && python3 ci/vendor_pyodide.py --check; } >.local_relay/output/vendor-verification.log 2>&1; then
  if node --test tests/*.test.mjs >.local_relay/output/node-regression.log 2>&1; then
    node_exit_code=0
  else
    node_exit_code=$?
  fi
else
  node_exit_code=$?
fi
printf '%s\n' "$node_exit_code" >"$node_status_file"

# Relay collects artifacts after successful Sandbox steps. Preserve the command
# result here; the required dependent --check step returns its original status.
echo "Node/vendor verification finished (exit $node_exit_code); artifacts are ready for collection."
