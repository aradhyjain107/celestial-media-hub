#!/bin/sh
set -e

# Prefer SSD-backed /app/.celestial-tmp over RAM-backed tmpfs /tmp on constrained containers
if [ -z "${TEMP_DIR}" ] || [ "${TEMP_DIR#/tmp}" != "${TEMP_DIR}" ]; then
  if [ -w /app ] && [ -f /proc/mounts ] && grep -qE '^[^ ]+ /tmp tmpfs ' /proc/mounts; then
    export TEMP_DIR="/app/.celestial-tmp"
    export XDG_CACHE_HOME="/app/.celestial-tmp/.cache"
    export DENO_DIR="/app/.celestial-tmp/.deno"
    echo "[celestial-entrypoint] Detected tmpfs /tmp; switched scratch storage to SSD-backed ${TEMP_DIR}"
  fi
fi

# Ensure temp and cache directories exist and are writable by the container user
mkdir -p "${TEMP_DIR:-/app/.celestial-tmp}" "${XDG_CACHE_HOME:-/app/.celestial-tmp/.cache}" "${DENO_DIR:-/app/.celestial-tmp/.deno}"

# Ensure a strong HS256 JWT_SECRET (>= 32 chars) even if Space Secrets weren't set yet
if [ -z "${JWT_SECRET}" ] || [ "${#JWT_SECRET}" -lt 32 ]; then
  export JWT_SECRET
  JWT_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
  echo "[celestial-entrypoint] Generated ephemeral runtime JWT_SECRET (set JWT_SECRET in Space Secrets for persistent tokens across restarts)."
fi

# Detect container memory limit across cgroup v2 and cgroup v1
CGROUP_MEM=""
if [ -f /sys/fs/cgroup/memory.max ]; then
  RAW_MEM=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo "")
  if [ "${RAW_MEM}" != "max" ] && [ -n "${RAW_MEM}" ]; then
    CGROUP_MEM="${RAW_MEM}"
  fi
elif [ -f /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
  RAW_MEM=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || echo "")
  if [ -n "${RAW_MEM}" ]; then
    CGROUP_MEM="${RAW_MEM}"
  fi
fi

# Tightly cap V8 heap inside constrained cloud containers so ffmpeg/yt-dlp have maximum RAM headroom
if [ -z "${NODE_OPTIONS}" ]; then
  if [ "${RENDER}" = "true" ] || { [ -n "${CGROUP_MEM}" ] && [ "${CGROUP_MEM}" -le 629145600 ] 2>/dev/null; }; then
    export NODE_OPTIONS="--max-old-space-size=160 --max-semi-space-size=4 --expose-gc"
    echo "[celestial-entrypoint] Detected constrained container (${CGROUP_MEM:-RENDER} bytes); set NODE_OPTIONS=${NODE_OPTIONS}"
  elif [ -n "${CGROUP_MEM}" ] && [ "${CGROUP_MEM}" -le 859832320 ] 2>/dev/null; then
    export NODE_OPTIONS="--max-old-space-size=256 --expose-gc"
    echo "[celestial-entrypoint] Detected compact container (${CGROUP_MEM} bytes); set NODE_OPTIONS=${NODE_OPTIONS}"
  fi
fi

PORT="${PORT:-7860}"
echo "[celestial-entrypoint] Starting Celestial Media Hub on 0.0.0.0:${PORT}..."
exec ./node_modules/.bin/next start -p "${PORT}" -H 0.0.0.0
