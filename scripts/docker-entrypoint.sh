#!/bin/sh
set -e

# Ensure temp directory exists and is writable by the container user
mkdir -p "${TEMP_DIR:-/tmp/celestial}"

# Ensure a strong HS256 JWT_SECRET (>= 32 chars) even if Space Secrets weren't set yet
if [ -z "${JWT_SECRET}" ] || [ "${#JWT_SECRET}" -lt 32 ]; then
  export JWT_SECRET
  JWT_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
  echo "[celestial-entrypoint] Generated ephemeral runtime JWT_SECRET (set JWT_SECRET in Space Secrets for persistent tokens across restarts)."
fi

# Cap V8 old-space heap inside <= 768 MB cloud containers so ffmpeg/yt-dlp have RAM headroom
if [ -z "${NODE_OPTIONS}" ] && [ -f /sys/fs/cgroup/memory.max ]; then
  CGROUP_MEM=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo "max")
  if [ "${CGROUP_MEM}" != "max" ] && [ "${CGROUP_MEM}" -le 805306368 ] 2>/dev/null; then
    export NODE_OPTIONS="--max-old-space-size=256"
    echo "[celestial-entrypoint] Detected constrained container (${CGROUP_MEM} bytes); set NODE_OPTIONS=${NODE_OPTIONS}"
  fi
fi

PORT="${PORT:-7860}"
echo "[celestial-entrypoint] Starting Celestial Media Hub on 0.0.0.0:${PORT}..."
exec ./node_modules/.bin/next start -p "${PORT}" -H 0.0.0.0
