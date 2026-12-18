#!/usr/bin/env bash
# 一键从源码构建 Tele2Drive fnOS 安装包
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
SRC="$ROOT/source"
TOOLS="$ROOT/tools"
FNPACK_VERSION="1.3.4"
RCLONE_VERSION="1.76.1"

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Linux*)   OS_KEY=linux ;;
  Darwin*)  OS_KEY=darwin ;;
  MINGW*|MSYS*|CYGWIN*) OS_KEY=windows ;;
  *) echo "Unsupported OS: $OS" >&2; exit 1 ;;
esac

case "$ARCH" in
  x86_64|amd64) ARCH_KEY=amd64 ;;
  aarch64|arm64) ARCH_KEY=arm64 ;;
  *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

FNPACK="fnpack-${FNPACK_VERSION}-${OS_KEY}-${ARCH_KEY}"
if [ "$OS_KEY" = "windows" ]; then FNPACK="${FNPACK}.exe"; fi

echo "==> Downloading fnpack ($FNPACK)"
curl -fsSL "https://static2.fnnas.com/fnpack/${FNPACK}" -o "$TOOLS/fnpack"
chmod +x "$TOOLS/fnpack"

echo "==> Installing Node dependencies"
npm --prefix "$SRC/app/server" install --omit=optional --no-audit --no-fund

echo "==> Replacing native WebSocket helpers with pure JS shims"
for name in bufferutil utf-8-validate; do
  rm -rf "$SRC/app/server/node_modules/$name"
  cp -R "$TOOLS/js-shims/$name" "$SRC/app/server/node_modules/$name"
done

echo "==> Downloading rclone ($OS_KEY-$ARCH_KEY)"
RCLONE_ZIP="rclone-v${RCLONE_VERSION}-${OS_KEY}-${ARCH_KEY}.zip"
curl -fsSL "https://downloads.rclone.org/${RCLONE_ZIP}" -o "$TOOLS/$RCLONE_ZIP"
mkdir -p "$SRC/app/bin"
unzip -o -j "$TOOLS/$RCLONE_ZIP" "rclone-v${RCLONE_VERSION}-${OS_KEY}-${ARCH_KEY}/rclone" -d "$SRC/app/bin"
mv -f "$SRC/app/bin/rclone" "$SRC/app/bin/rclone-${ARCH_KEY}"
chmod +x "$SRC/app/bin/"rclone-*

echo "==> Building fpk"
"$TOOLS/fnpack" build --nosign --directory "$SRC"
python3 "$TOOLS/fix_fpk_modes.py" "$SRC/tele2drive.fpk"
cp -f "$SRC/tele2drive.fpk" "$ROOT/Tele2Drive.fpk"

echo "==> Done: $ROOT/Tele2Drive.fpk"
