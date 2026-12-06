#!/usr/bin/env bash
# Cross-compiles the Pure Native FreeType Touchscreen UI (u60-screen-ui) inside Lima VM
set -euo pipefail

OPENWRT_DIR="${OPENWRT_DIR:-$HOME/openwrt-u60-src}"
TC_DIR=$(ls -d "$OPENWRT_DIR"/staging_dir/toolchain-aarch64_generic_gcc-*_musl | head -n 1)
TGT_DIR=$(ls -d "$OPENWRT_DIR"/staging_dir/target-aarch64_generic_musl* | head -n 1)
export STAGING_DIR="$OPENWRT_DIR/staging_dir"
CC="$TC_DIR/bin/aarch64-openwrt-linux-musl-gcc"
STRIP="$TC_DIR/bin/aarch64-openwrt-linux-musl-strip"
FT_DIR="${FT_DIR:-$HOME/freetype-musl}"
FT_INC="${FT_INC:-$FT_DIR/include}"
[ -d "$FT_INC/freetype2" ] && FT_INC="$FT_INC/freetype2"

SRC_DIR="$1"
OUT_BIN="$2"

CFLAGS=(
    -std=c11 -O2 -fno-pie -ffunction-sections -fdata-sections
    -Wall -Wextra -Wno-unused-parameter -D_GNU_SOURCE
    "-I$SRC_DIR/include"
    "-I$FT_DIR/include"
    "-I$FT_INC"
)

OBJ_DIR=$(mktemp -d /tmp/u60-native-objs.XXXXXX)
trap 'rm -rf "$OBJ_DIR"' EXIT

OBJS=()
for s in backlight drm_disp json key_input qrcodegen touch_input gfx state ui_main; do
    o="$OBJ_DIR/${s}.o"
    "$CC" "${CFLAGS[@]}" -c "$SRC_DIR/src/${s}.c" -o "$o"
    OBJS+=("$o")
done

"$CC" -O2 -no-pie "${OBJS[@]}" "$FT_DIR/lib/libfreetype.a" -Wl,--gc-sections -lm -lz \
    -L"$TGT_DIR/usr/lib" \
    -o "$OUT_BIN"
"$STRIP" "$OUT_BIN"
ls -lh "$OUT_BIN"

if [ -n "${3:-}" ]; then
    SPLASH_OUT="$3"
    "$CC" "${CFLAGS[@]}" -c "$SRC_DIR/src/bootsplash_main.c" -o "$OBJ_DIR/bootsplash_main.o"
    SPLASH_OBJS=(
        "$OBJ_DIR/backlight.o"
        "$OBJ_DIR/drm_disp.o"
        "$OBJ_DIR/qrcodegen.o"
        "$OBJ_DIR/gfx.o"
        "$OBJ_DIR/bootsplash_main.o"
    )
    "$CC" -O2 -static "${SPLASH_OBJS[@]}" "$FT_DIR/lib/libfreetype.a" -Wl,--gc-sections -lm -lz \
        -L"$TGT_DIR/usr/lib" \
        -o "$SPLASH_OUT" || \
    "$CC" -O2 "${SPLASH_OBJS[@]}" "$FT_DIR/lib/libfreetype.a" -Wl,--gc-sections -lm -lz \
        -L"$TGT_DIR/usr/lib" \
        -o "$SPLASH_OUT"
    "$STRIP" "$SPLASH_OUT"
    ls -lh "$SPLASH_OUT"
    file "$SPLASH_OUT" || true
fi

if [ -n "${4:-}" ]; then
    HOOK_OUT="$4"
    "$CC" -std=c11 -O2 -shared -fPIC -ffunction-sections -fdata-sections -Wall -Wextra \
        -D_GNU_SOURCE -I"$SRC_DIR/include" \
        "$SRC_DIR/src/stock_hook.c" \
        -Wl,--gc-sections -lm -lpthread -ldl \
        -o "$HOOK_OUT"
    "$STRIP" --strip-unneeded "$HOOK_OUT"
    ls -lh "$HOOK_OUT"
    file "$HOOK_OUT" || true
fi
