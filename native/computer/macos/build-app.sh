#!/usr/bin/env bash
# Build and bundle `Local Operator Computer.app` (com.local-operator.computer)
# along with its bundled `LocalOperatorHotkeyHelper.app` LaunchAgent helper.
#
# Usage:
#   ./build-app.sh [--arch arm64|x64|host] [--out /path/to/Local Operator Computer.app]
#                  [--version 0.1.0] [--no-sign]
#                  [--prebuilt-bin-dir /path/to/cached-bins]
#                  [--emit-bin-dir /path/to/export-bins]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"

ARCH="host"
OUT_APP=""
APP_VERSION="0.1.0"
APP_BUILD="1"
DO_SIGN=1
PREBUILT_BIN_DIR=""
EMIT_BIN_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch)
      ARCH="$2"
      shift 2
      ;;
    --out)
      OUT_APP="$2"
      shift 2
      ;;
    --version)
      APP_VERSION="$2"
      shift 2
      ;;
    --build)
      APP_BUILD="$2"
      shift 2
      ;;
    --no-sign)
      DO_SIGN=0
      shift
      ;;
    --prebuilt-bin-dir)
      PREBUILT_BIN_DIR="$2"
      shift 2
      ;;
    --emit-bin-dir)
      EMIT_BIN_DIR="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--arch arm64|x64|host] [--out <path/to/Local Operator Computer.app>] [--version <ver>] [--no-sign] [--prebuilt-bin-dir <dir>] [--emit-bin-dir <dir>]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

HOST_ARCH="$(uname -m)"
if [[ "${ARCH}" == "host" ]]; then
  if [[ "${HOST_ARCH}" == "arm64" ]]; then
    SWIFT_ARCH="arm64"
  else
    SWIFT_ARCH="x86_64"
  fi
elif [[ "${ARCH}" == "arm64" ]]; then
  SWIFT_ARCH="arm64"
elif [[ "${ARCH}" == "x64" || "${ARCH}" == "x86_64" ]]; then
  SWIFT_ARCH="x86_64"
else
  echo "Unsupported --arch '${ARCH}' (expected arm64, x64, or host)" >&2
  exit 2
fi

if [[ -z "${OUT_APP}" ]]; then
  OUT_APP="${SCRIPT_DIR}/.build/bundle/Local Operator Computer.app"
fi

# The permission tile, drag preview and consent sheet all identify the helper
# with this icon. Refuse an unbranded bundle before touching the output path.
ICON_ICNS_SRC="${REPO_ROOT}/build/icon.icns"
if [[ ! -s "${ICON_ICNS_SRC}" ]]; then
  echo "Error: missing Local Operator icon at ${ICON_ICNS_SRC}" >&2
  exit 1
fi

if [[ -n "${PREBUILT_BIN_DIR}" ]] \
  && [[ -x "${PREBUILT_BIN_DIR}/LocalOperatorComputer" ]] \
  && [[ -x "${PREBUILT_BIN_DIR}/LocalOperatorHotkeyHelper" ]]; then
  echo "==> Reusing prebuilt LocalOperatorComputer & LocalOperatorHotkeyHelper binaries (${SWIFT_ARCH}) from ${PREBUILT_BIN_DIR}..."
  BIN_DIR="${PREBUILT_BIN_DIR}"
  for _prebuilt_bin in "${BIN_DIR}/LocalOperatorComputer" "${BIN_DIR}/LocalOperatorHotkeyHelper"; do
    _actual_arch="$(lipo -archs "${_prebuilt_bin}" 2>/dev/null || true)"
    if [[ "${_actual_arch}" != "${SWIFT_ARCH}" ]]; then
      echo "Error: prebuilt binary arch mismatch at ${_prebuilt_bin} (expected ${SWIFT_ARCH}, got '${_actual_arch}')" >&2
      exit 1
    fi
  done
else
  # Compile both executable products in a single SwiftPM invocation for the
  # requested architecture so SwiftPM parses the manifest and resolves the graph
  # once instead of twice per architecture.
  echo "==> Building LocalOperatorComputer & LocalOperatorHotkeyHelper (release -Osize, ${SWIFT_ARCH})..."
  RELEASE_SCRATCH="${SCRIPT_DIR}/.build/release-scratch"
  SWIFT_SIZE_FLAGS=(-Xswiftc -Osize -Xlinker -dead_strip)
  pushd "${SCRIPT_DIR}" >/dev/null
  swift build -c release --arch "${SWIFT_ARCH}" --scratch-path "${RELEASE_SCRATCH}" "${SWIFT_SIZE_FLAGS[@]}"
  BIN_DIR="$(swift build -c release --arch "${SWIFT_ARCH}" --scratch-path "${RELEASE_SCRATCH}" "${SWIFT_SIZE_FLAGS[@]}" --show-bin-path)"
  popd >/dev/null
fi

MAIN_BIN="${BIN_DIR}/LocalOperatorComputer"
HELPER_BIN="${BIN_DIR}/LocalOperatorHotkeyHelper"
if [[ ! -x "${MAIN_BIN}" ]]; then
  echo "Error: compiled binary not found at ${MAIN_BIN}" >&2
  exit 1
fi
if [[ ! -x "${HELPER_BIN}" ]]; then
  echo "Error: compiled hotkey helper binary not found at ${HELPER_BIN}" >&2
  exit 1
fi

if [[ -n "${EMIT_BIN_DIR}" ]]; then
  mkdir -p "${EMIT_BIN_DIR}"
  cp "${MAIN_BIN}" "${EMIT_BIN_DIR}/LocalOperatorComputer"
  chmod 0755 "${EMIT_BIN_DIR}/LocalOperatorComputer"
  strip -x "${EMIT_BIN_DIR}/LocalOperatorComputer"
  cp "${HELPER_BIN}" "${EMIT_BIN_DIR}/LocalOperatorHotkeyHelper"
  chmod 0755 "${EMIT_BIN_DIR}/LocalOperatorHotkeyHelper"
  strip -x "${EMIT_BIN_DIR}/LocalOperatorHotkeyHelper"
fi

echo "==> Assembling app bundle at: ${OUT_APP}"
rm -rf "${OUT_APP}"
mkdir -p "${OUT_APP}/Contents/MacOS"
mkdir -p "${OUT_APP}/Contents/Resources"
mkdir -p "${OUT_APP}/Contents/Library/LaunchAgents"
mkdir -p "${OUT_APP}/Contents/SharedSupport/LocalOperatorHotkeyHelper.app/Contents/MacOS"

cp "${MAIN_BIN}" "${OUT_APP}/Contents/MacOS/LocalOperatorComputer"
chmod 0755 "${OUT_APP}/Contents/MacOS/LocalOperatorComputer"
strip -x "${OUT_APP}/Contents/MacOS/LocalOperatorComputer"

# Copy localized string bundles (*.lproj) into Contents/Resources/
for lproj in "${SCRIPT_DIR}"/Resources/*.lproj; do
  if [[ -d "${lproj}" ]]; then
    cp -R "${lproj}" "${OUT_APP}/Contents/Resources/"
  fi
done

# Info.plist from template
sed \
  -e "s/__APP_VERSION__/${APP_VERSION}/g" \
  -e "s/__APP_BUILD__/${APP_BUILD}/g" \
  "${SCRIPT_DIR}/Resources/Info.plist.template" > "${OUT_APP}/Contents/Info.plist"

# Brand mark (96x96 standalone waving person template mask) & app icon
BRAND_MARK_SRC="${REPO_ROOT}/src/renderer/src/assets/brand-mark.png"

if [[ -f "${BRAND_MARK_SRC}" ]]; then
  cp "${BRAND_MARK_SRC}" "${OUT_APP}/Contents/Resources/brand-mark.png"
else
  echo "Warning: brand-mark.png not found at ${BRAND_MARK_SRC}" >&2
fi

cp "${ICON_ICNS_SRC}" "${OUT_APP}/Contents/Resources/icon.icns"

# Bundle the SMAppService Hotkey Helper (non-sandboxed, ad-hoc signed)
if [[ -x "${HELPER_BIN}" ]]; then
  cp "${HELPER_BIN}" "${OUT_APP}/Contents/SharedSupport/LocalOperatorHotkeyHelper.app/Contents/MacOS/LocalOperatorHotkeyHelper"
  chmod 0755 "${OUT_APP}/Contents/SharedSupport/LocalOperatorHotkeyHelper.app/Contents/MacOS/LocalOperatorHotkeyHelper"
  strip -x "${OUT_APP}/Contents/SharedSupport/LocalOperatorHotkeyHelper.app/Contents/MacOS/LocalOperatorHotkeyHelper"
  cat > "${OUT_APP}/Contents/SharedSupport/LocalOperatorHotkeyHelper.app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>LocalOperatorHotkeyHelper</string>
    <key>CFBundleIdentifier</key>
    <string>com.local-operator.computer.hotkey-helper</string>
    <key>CFBundleName</key>
    <string>Local Operator Hotkey Helper</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${APP_VERSION}</string>
    <key>CFBundleVersion</key>
    <string>${APP_BUILD}</string>
    <key>LSMinimumSystemVersion</key>
    <string>14.0</string>
    <key>LSUIElement</key>
    <true/>
</dict>
</plist>
EOF
  cp "${SCRIPT_DIR}/Resources/LocalOperatorHotkeyHelper.plist" \
     "${OUT_APP}/Contents/Library/LaunchAgents/LocalOperatorHotkeyHelper.plist"
fi

if [[ "${DO_SIGN}" -eq 1 ]]; then
  echo "==> Ad-hoc signing ${OUT_APP}..."
  codesign --force --deep --sign - "${OUT_APP}"
fi

# Verify `--lo-computer-probe` when target arch matches host architecture,
# or when cross-building x86_64 on arm64 WITH Rosetta 2 actually installed (B6).
CAN_RUN_PROBE=0
if [[ "${SWIFT_ARCH}" == "${HOST_ARCH}" ]]; then
  CAN_RUN_PROBE=1
elif [[ "${SWIFT_ARCH}" == "x86_64" && "${HOST_ARCH}" == "arm64" ]]; then
  if /usr/bin/arch -x86_64 /usr/bin/true 2>/dev/null; then
    CAN_RUN_PROBE=1
  else
    echo "==> Skipping --lo-computer-probe for x86_64 on arm64 host (Rosetta 2 unavailable)."
  fi
fi

if [[ "${CAN_RUN_PROBE}" -eq 1 ]]; then
  echo "==> Verifying --lo-computer-probe..."
  PROBE_OUT="$("${OUT_APP}/Contents/MacOS/LocalOperatorComputer" --lo-computer-probe)"
  echo "    ${PROBE_OUT}"
  if [[ "${PROBE_OUT}" != LOCAL_OPERATOR_COMPUTER_PROBE\ *\"ok\":true* ]]; then
    echo "Error: probe output did not match expected marker!" >&2
    exit 1
  fi
fi

echo "==> Successfully built: ${OUT_APP}"
