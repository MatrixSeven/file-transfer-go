#!/usr/bin/env bash

set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
api_dir="$project_dir/src/app/api"
backup_dir="$(mktemp -d "${TMPDIR:-/tmp}/chuan-next-api.XXXXXX")"

restore_api_routes() {
  if [ -d "$backup_dir/api" ] && [ ! -e "$api_dir" ]; then
    mv "$backup_dir/api" "$api_dir"
  fi
  rmdir "$backup_dir" 2>/dev/null || true
}

trap restore_api_routes EXIT INT TERM

# Next.js cannot include runtime API routes in an `output: export` build. The
# deployed Go server owns these endpoints, so hide only this directory while
# producing the static bundle and always restore it through the exit trap.
if [ -d "$api_dir" ]; then
  mv "$api_dir" "$backup_dir/api"
fi

cd "$project_dir"
NEXT_EXPORT=true next build
