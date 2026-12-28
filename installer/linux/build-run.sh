#!/usr/bin/env bash
# Builds one file that installs NAVFLIX on another Linux machine, Node included.
#
#   bash installer/linux/build-run.sh
#
# The result is installer/dist/NAVFLIX-<version>-linux-x64.run. Node comes from
# runtime/node-linux/ if it is there, and otherwise from the npm registry.
# Nothing from data/ goes in: the file list below is all that does.

set -eu

NODE_VERSION="${NODE_VERSION:-22.24.0}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIST="$ROOT/installer/dist"
VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$ROOT/package.json" | head -1)"
OUT="$DIST/NAVFLIX-$VERSION-linux-x64.run"

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK:?}"' EXIT
STAGE="$WORK/navflix"
mkdir -p "$STAGE/installer/launcher" "$STAGE/installer/linux" "$STAGE/runtime/node-linux/bin" "$DIST"

cd "$ROOT"
cp server.js probe.js qr.js package.json LICENSE README.md start.sh "$STAGE/"
cp -r public "$STAGE/public"
cp installer/launcher/navflix-launch.js "$STAGE/installer/launcher/"
cp installer/linux/install.sh installer/linux/uninstall.sh "$STAGE/installer/linux/"

if [ -f runtime/node-linux/bin/node ]; then
  cp runtime/node-linux/bin/node "$STAGE/runtime/node-linux/bin/node"
  [ -f runtime/node-linux/LICENSE ] && cp runtime/node-linux/LICENSE "$STAGE/runtime/node-linux/LICENSE"
else
  echo "Fetching Node.js $NODE_VERSION"
  (cd "$WORK" && npm pack --silent "node-linux-x64@$NODE_VERSION" >/dev/null && tar xzf node-linux-x64-*.tgz)
  cp "$WORK/package/bin/node" "$STAGE/runtime/node-linux/bin/node"
  [ -f "$WORK/package/LICENSE" ] && cp "$WORK/package/LICENSE" "$STAGE/runtime/node-linux/LICENSE"
fi
chmod +x "$STAGE/runtime/node-linux/bin/node" "$STAGE/start.sh"

echo "Packing"
tar -C "$STAGE" --owner=0 --group=0 -cf - . | xz -9e -T0 > "$WORK/payload.tar.xz"
SUM="$(sha256sum "$WORK/payload.tar.xz" | cut -d' ' -f1)"

cat > "$WORK/head" <<'HEAD'
#!/usr/bin/env bash
# NAVFLIX @VERSION@ for Linux (64-bit Intel/AMD), Node.js included.
#
#   bash @NAME@                      install, with a menu entry
#   bash @NAME@ --portable [folder]  unpack a folder to run from
set -eu
SUM="@SUM@"
usage() {
  echo "NAVFLIX @VERSION@"
  echo "  bash $(basename "$0")                      install it, with a menu entry"
  echo "  bash $(basename "$0") --portable [folder]  unpack a folder to run from (default: ./NAVFLIX)"
}
payload() { tail -n +"$(($(grep -an '^__PAYLOAD__$' "$0" | head -1 | cut -d: -f1) + 1))" "$0"; }

MODE=install
DEST=""
case "${1:-}" in
  "") ;;
  --portable) MODE=portable; DEST="${2:-./NAVFLIX}" ;;
  -h|--help) usage; exit 0 ;;
  *) usage; exit 2 ;;
esac

if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != x86_64 ]; then
  echo "This file is for 64-bit Intel or AMD Linux; this machine is $(uname -s) $(uname -m)."
  exit 1
fi
if [ "$(id -u)" = 0 ] && [ -n "${SUDO_USER:-}" ]; then
  echo "Run this without sudo: NAVFLIX installs for your own user, not for root."
  exit 1
fi
command -v xz >/dev/null 2>&1 || { echo "xz is needed to unpack this: sudo apt install xz-utils"; exit 1; }

echo "Checking the file..."
if [ "$(payload | sha256sum | cut -d' ' -f1)" != "$SUM" ]; then
  echo "This file is damaged or incomplete. Copy it across again."
  exit 1
fi

if [ "$MODE" = portable ]; then
  mkdir -p "$DEST"
  payload | tar -xJf - --no-same-owner -C "$DEST"
  mkdir -p "$DEST/data"
  DEST="$(cd "$DEST" && pwd)"
  echo
  echo "NAVFLIX @VERSION@ is ready in $DEST"
  echo "  Start it     : bash \"$DEST/start.sh\"   (keep that window open while you watch)"
  echo "  Your library : $DEST/data"
  command -v vlc >/dev/null 2>&1 || [ -x /snap/bin/vlc ] || [ -x /var/lib/flatpak/exports/bin/org.videolan.VLC ] \
    || echo "  VLC was not found, and playback needs it: sudo apt install vlc"
  exit 0
fi

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK:?}"' EXIT
payload | tar -xJf - --no-same-owner -C "$WORK"
bash "$WORK/installer/linux/install.sh"
exit 0
__PAYLOAD__
HEAD
sed -i -e "s/@VERSION@/$VERSION/g" -e "s/@SUM@/$SUM/g" -e "s/@NAME@/$(basename "$OUT")/g" "$WORK/head"
cat "$WORK/head" "$WORK/payload.tar.xz" > "$OUT"
chmod +x "$OUT"
echo "Built $OUT ($(du -h "$OUT" | cut -f1))"
