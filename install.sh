#!/usr/bin/env bash
# strava-mcp 安装向导（macOS / Linux）
# 用法：bash install.sh            安装
#       bash install.sh --reauth   重新授权
#       bash install.sh doctor     体检
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
cd "$DIR" || exit 1

info() { printf '%s\n' "$1"; }

# ---------- 找 node ----------
find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  local candidates=(
    /opt/homebrew/bin/node
    /usr/local/bin/node
    /usr/bin/node
    "$HOME/.volta/bin/node"
  )
  # nvm 安装的取最新一版
  if [ -d "$HOME/.nvm/versions/node" ]; then
    local latest
    latest="$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -1)"
    [ -n "$latest" ] && candidates+=("$HOME/.nvm/versions/node/$latest/bin/node")
  fi
  if [ -d "$HOME/.workbuddy/binaries/node/versions" ]; then
    local cur
    cur="$(cat "$HOME/.workbuddy/binaries/node/versions/current" 2>/dev/null)"
    [ -n "$cur" ] && candidates+=("$HOME/.workbuddy/binaries/node/versions/$cur/bin/node")
  fi
  local p
  for p in "${candidates[@]}"; do
    [ -x "$p" ] && { printf '%s' "$p"; return 0; }
  done
  return 1
}

NODE_BIN="$(find_node)"
if [ -z "${NODE_BIN:-}" ]; then
  cat <<'EOF'

  没有找到 Node.js。

  Strava 连接器需要 Node.js 18 或更高版本（免费）：
    1. 打开 https://nodejs.org/zh-cn
    2. 下载「LTS」版本，一路下一步安装
    3. 装完把终端关掉重开，再运行一次本安装

EOF
  exit 1
fi

NODE_VER="$("$NODE_BIN" -v 2>/dev/null | sed 's/^v//')"
NODE_MAJOR="$(printf '%s' "$NODE_VER" | cut -d. -f1)"

if [ -z "${NODE_MAJOR:-}" ] || [ "$NODE_MAJOR" -lt 18 ] 2>/dev/null; then
  cat <<EOF

  Node.js 版本太旧：当前 ${NODE_VER:-未知}，需要 18 以上。

  到 https://nodejs.org/zh-cn 装 LTS 版，装完重开终端再试。

EOF
  exit 1
fi

exec "$NODE_BIN" "$DIR/bin/strava-mcp.js" "$@"
