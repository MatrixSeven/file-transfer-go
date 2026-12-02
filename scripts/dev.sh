#!/usr/bin/env bash

set -Eeuo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
frontend_dir="$project_dir/chuan-next"
backend_port="${PORT:-8080}"
frontend_port="${FRONTEND_PORT:-3000}"
child_pids=()

require_command() {
  if command -v "$1" >/dev/null 2>&1; then
    return
  fi
  echo "缺少开发依赖: $1" >&2
  echo "$2" >&2
  exit 1
}

ensure_port_available() {
  local label="$1"
  local port="$2"
  if node -e '
    const net = require("node:net");
    const server = net.createServer();
    server.once("error", () => process.exit(1));
    server.listen({ host: "0.0.0.0", port: Number(process.argv[1]), exclusive: true }, () => {
      server.close(() => process.exit(0));
    });
  ' "$port"; then
    return
  fi
  echo "${label}端口 $port 已被占用" >&2
  echo "请先关闭旧服务，或运行: PORT=18080 FRONTEND_PORT=13000 make dev" >&2
  exit 1
}

cleanup() {
  trap - EXIT INT TERM HUP
  for pid in "${child_pids[@]}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  for pid in "${child_pids[@]}"; do
    wait "$pid" 2>/dev/null || true
  done
}

wait_for_child_exit() {
  while true; do
    for pid in "${child_pids[@]}"; do
      if ! kill -0 "$pid" 2>/dev/null; then
        wait "$pid"
        return $?
      fi
    done
    sleep 0.25
  done
}

require_command air "请先运行: make install-dev-tools"
require_command go "请先安装 Go"
require_command node "请先安装 Node.js"
require_command yarn "请先安装 Yarn 1.x"

ensure_port_available "后端" "$backend_port"
ensure_port_available "前端" "$frontend_port"

if [ ! -d "$frontend_dir/node_modules" ]; then
  echo "前端依赖尚未安装，请先运行: make install-deps" >&2
  exit 1
fi

trap cleanup EXIT
trap 'exit 0' INT
trap 'exit 143' TERM HUP

echo "启动完整开发环境"
echo "  Frontend: http://localhost:$frontend_port"
echo "  Backend:  http://localhost:$backend_port"
echo "  Go reload: Air"
echo

(
  cd "$project_dir"
  CHUAN_OPEN_BROWSER=false PORT="$backend_port" exec air -c .air.toml
) &
child_pids+=("$!")

(
  cd "$frontend_dir"
  GO_BACKEND_URL="http://127.0.0.1:$backend_port" \
  NEXT_PUBLIC_BACKEND_PORT="$backend_port" \
  exec yarn dev --port "$frontend_port"
) &
child_pids+=("$!")

set +e
wait_for_child_exit
exit_status=$?
set -e

if [ "$exit_status" -ne 0 ]; then
  echo "开发服务异常退出，状态码: $exit_status" >&2
fi
exit "$exit_status"
