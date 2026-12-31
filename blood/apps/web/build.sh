#!/usr/bin/env bash
# Production build for Nightmail's pure-Blood web UI (Blood 0.0.28).
# Usage: blood/apps/web/build.sh [output-dir]
#   output-dir defaults to blood/apps/web/dist.
# Environment:
#   VITE_PUBLIC_URL      Canonical/OG/sitemap origin (default: https://nightmail.dev).
#   BLOOD_TOOLCHAIN_DIR  Where to cache the downloaded Blood 0.0.28 tarball
#                        (default: $HOME/.cache/nightmail-blood/0.0.28).
#   BLOOD_LINT=1         Also run `blood lint` and fail on any warning or error.
#   CLEAN_TARGET=1       Remove blood/apps/web/target/ after writing output-dir.
set -euo pipefail

BLOOD_VERSION="0.0.28"
SHA256_LINUX_X86_64="6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b"
SHA256_LINUX_ARM64="657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce"
SHA256_MACOS_ARM64="67037f4b13d6e8eacfd9f320dac2a02f9f6fe393263bed06d02ba281db2d9ee1"

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../../.." && pwd)"

raw_out="${1:-$script_dir/dist}"
if [[ "$raw_out" == /* ]]; then
  out_dir="${raw_out%/}"
else
  out_dir="$(pwd)/${raw_out%/}"
fi
out_parent="$(dirname "$out_dir")"
mkdir -p "$out_parent"
out_parent="$(cd "$out_parent" && pwd)"
out_dir="$out_parent/$(basename "$out_dir")"

is_expected_blood() {
  local bin="$1" ver=""
  [[ -x "$bin" ]] || return 1
  ver="$("$bin" --version 2>/dev/null || true)"
  [[ "$ver" == "blood $BLOOD_VERSION" || "$ver" == "blood $BLOOD_VERSION "* ]]
}

sha256_of() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    echo "build.sh: neither sha256sum nor shasum found" >&2
    exit 1
  fi
}

ensure_blood() {
  local existing=""
  if existing="$(command -v blood 2>/dev/null || true)" && is_expected_blood "$existing"; then
    BLOOD_BIN="$existing"
    return 0
  fi

  local tc_dir="${BLOOD_TOOLCHAIN_DIR:-$HOME/.cache/nightmail-blood/$BLOOD_VERSION}"
  if is_expected_blood "$tc_dir/blood"; then
    BLOOD_BIN="$tc_dir/blood"
    return 0
  fi

  local os arch target expected
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os:$arch" in
    Linux:x86_64)            target="linux-x86_64"; expected="$SHA256_LINUX_X86_64" ;;
    Linux:aarch64|Linux:arm64) target="linux-arm64"; expected="$SHA256_LINUX_ARM64" ;;
    Darwin:arm64)            target="macos-arm64";  expected="$SHA256_MACOS_ARM64" ;;
    *)
      echo "build.sh: unsupported platform $os/$arch (need Linux x86_64/arm64 or macOS arm64)" >&2
      exit 1
      ;;
  esac

  local archive="blood-${BLOOD_VERSION}-${target}.tar.gz"
  local url="https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}/${archive}"
  local tc_parent
  tc_parent="$(dirname "$tc_dir")"
  mkdir -p "$tc_parent"
  local dl_tmp
  dl_tmp="$(mktemp -d "$tc_parent/.blood-dl.XXXXXX")"
  trap 'rm -rf -- "$dl_tmp"' RETURN

  echo "build.sh: downloading $url"
  curl -fsSL --retry 3 --retry-delay 2 -o "$dl_tmp/$archive" "$url"

  local actual
  actual="$(sha256_of "$dl_tmp/$archive")"
  if [[ "$actual" != "$expected" ]]; then
    echo "build.sh: SHA-256 mismatch for $archive (expected $expected, got $actual)" >&2
    exit 1
  fi

  mkdir -p "$dl_tmp/unpack"
  tar -xzf "$dl_tmp/$archive" -C "$dl_tmp/unpack"

  # Support either a flat archive (blood + std-store/ at root) or a single top-level directory.
  local src_dir="$dl_tmp/unpack"
  if [[ ! -x "$src_dir/blood" ]]; then
    local found=""
    for candidate in "$dl_tmp/unpack"/*; do
      if [[ -d "$candidate" && -x "$candidate/blood" ]]; then
        found="$candidate"
        break
      fi
    done
    if [[ -z "$found" ]]; then
      echo "build.sh: could not locate blood binary in $archive" >&2
      exit 1
    fi
    src_dir="$found"
  fi

  if ! is_expected_blood "$src_dir/blood"; then
    echo "build.sh: extracted binary is not blood $BLOOD_VERSION" >&2
    exit 1
  fi

  rm -rf -- "$tc_dir"
  mv "$src_dir" "$tc_dir"
  BLOOD_BIN="$tc_dir/blood"
}

BLOOD_BIN=""
ensure_blood
echo "build.sh: using $("$BLOOD_BIN" --version) ($BLOOD_BIN)"

cd "$script_dir"
mkdir -p target

"$BLOOD_BIN" check --all-errors
if [[ "${BLOOD_LINT:-0}" == "1" ]]; then
  lint_out="$("$BLOOD_BIN" lint 2>&1)" || { printf '%s\n' "$lint_out" >&2; exit 1; }
  if printf '%s\n' "$lint_out" | grep -qE '^(warning|error)'; then
    printf '%s\n' "$lint_out" >&2
    exit 1
  fi
  echo "build.sh: blood lint clean (0 warnings)"
fi

"$BLOOD_BIN" build nm.wasm.bw_call \
  -o target/nightmail.raw.wasm \
  --emit cdylib \
  --target wasm32-unknown-unknown \
  --opt z \
  --lto full

if command -v wasm-opt >/dev/null 2>&1; then
  wasm-opt -Oz --all-features --strip-debug --strip-producers \
    target/nightmail.raw.wasm -o target/nightmail.wasm
else
  echo "build.sh: wasm-opt not found; using --opt z --lto full output directly"
  cp target/nightmail.raw.wasm target/nightmail.wasm
fi

"$BLOOD_BIN" build nm.site.main -o target/nm-site

stage_dir="$(mktemp -d "$out_parent/.nm-dist-stage.XXXXXX")"
old_dir=""
cleanup_stage() {
  [[ -n "$stage_dir" && -e "$stage_dir" ]] && rm -rf -- "$stage_dir"
  [[ -n "$old_dir" && -e "$old_dir" ]] && rm -rf -- "$old_dir"
  return 0
}
trap cleanup_stage EXIT

export VITE_PUBLIC_URL="${VITE_PUBLIC_URL:-https://nightmail.dev}"
./target/nm-site "$stage_dir" target/nightmail.wasm "$repo_root" > target/site-report.txt
tail -n 2 target/site-report.txt

if [[ -e "$out_dir" || -L "$out_dir" ]]; then
  old_dir="$(mktemp -u "$out_parent/.nm-dist-old.XXXXXX")"
  mv "$out_dir" "$old_dir"
fi
mv "$stage_dir" "$out_dir"
stage_dir=""
if [[ -n "$old_dir" ]]; then
  rm -rf -- "$old_dir"
  old_dir=""
fi

if [[ "${CLEAN_TARGET:-0}" == "1" ]]; then
  rm -rf -- "$script_dir/target"
fi

echo "build.sh: wrote $out_dir (VITE_PUBLIC_URL=$VITE_PUBLIC_URL)"