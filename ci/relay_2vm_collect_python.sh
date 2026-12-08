#!/usr/bin/env bash
set -euo pipefail

python_status_file=.local_relay/output/python-regression.exit-code
python_log_file=.local_relay/output/python-regression.log

if [[ $# == 1 && $1 == --check ]]; then
  if [[ ! -f "$python_status_file" ]]; then
    echo 'Python verification did not record an exit code.' >&2
    exit 2
  fi
  python_exit_code=$(cat "$python_status_file")
  if [[ ! "$python_exit_code" =~ ^(0|[1-9][0-9]{0,2})$ ]] || ((python_exit_code > 255)); then
    echo 'Python verification exit code is incomplete or invalid.' >&2
    exit 2
  fi
  if ((python_exit_code != 0)); then
    echo "Python verification failed (exit $python_exit_code); preceding step retained its artifacts." >&2
  else
    echo 'Python verification passed (exit 0).'
  fi
  exit "$python_exit_code"
fi

if (($# != 0)); then
  echo 'Usage: relay_2vm_collect_python.sh [--check]' >&2
  exit 2
fi

mkdir -p .local_relay/output
# Invalidate a prior success before running on a reused VM. An interrupted
# command must never leave a successful status from an earlier source.
printf 'running\n' >"$python_status_file"
if python3 -m unittest discover -s tests -p 'test_*.py' -v >"$python_log_file" 2>&1; then
  python_exit_code=0
else
  python_exit_code=$?
fi
printf '%s\n' "$python_exit_code" >"$python_status_file"

# Relay collects artifacts only after a successful Sandbox step. Preserve the
# test result here; the required dependent --check step returns its exact status.
# Also leave the failure details in the step trace if artifact collection fails.
if ((python_exit_code != 0)); then
  tail -100 "$python_log_file" >&2
fi
echo "Python verification finished (exit $python_exit_code); artifacts are ready for collection."
