#!/usr/bin/env bash
# Builds tmux from pinned sources, linking libevent statically and using the
# system ncurses, so it needs only the Xcode command line tools.
set -euo pipefail

[[ $# == 1 && "$1" == /* ]] || { printf 'Usage: %s <absolute install prefix>\n' "$0" >&2; exit 1; }
PREFIX="$1"
LIBEVENT_VERSION="2.1.13-stable"
LIBEVENT_SHA256="f7e9383b8c0baa81b687e5b5eecc01beefaf1b19b64151d95ed61647fe7a315c"
TMUX_VERSION="3.8a"
TMUX_SHA256="fabf29af2d69e2760f3d07aed912f281907290a25ec4459e31e4b8cff154d0c9"

BUILD_ROOT="$(mktemp -d)"
trap 'rm -rf "$BUILD_ROOT"' EXIT
JOBS="$(sysctl -n hw.ncpu)"

fetch() {
  local url="$1" sha256="$2" archive
  archive="$BUILD_ROOT/$(basename "$url")"
  curl --fail --location --silent --show-error --retry 3 --max-time 120 --output "$archive" "$url"
  printf '%s  %s\n' "$sha256" "$archive" | shasum -a 256 --check
  tar -xzf "$archive" -C "$BUILD_ROOT"
}

fetch "https://github.com/libevent/libevent/releases/download/release-$LIBEVENT_VERSION/libevent-$LIBEVENT_VERSION.tar.gz" "$LIBEVENT_SHA256"
fetch "https://github.com/tmux/tmux/releases/download/$TMUX_VERSION/tmux-$TMUX_VERSION.tar.gz" "$TMUX_SHA256"

cd "$BUILD_ROOT/libevent-$LIBEVENT_VERSION"
./configure --prefix="$BUILD_ROOT/deps" --disable-shared --disable-openssl \
  --disable-samples --disable-libevent-regress
make -j "$JOBS" install

cd "$BUILD_ROOT/tmux-$TMUX_VERSION"
LIBEVENT_CORE_CFLAGS="-I$BUILD_ROOT/deps/include" \
LIBEVENT_CORE_LIBS="$BUILD_ROOT/deps/lib/libevent_core.a" \
  ./configure --prefix="$PREFIX" --disable-utf8proc --disable-jemalloc
make -j "$JOBS" install

"$PREFIX/bin/tmux" -V
