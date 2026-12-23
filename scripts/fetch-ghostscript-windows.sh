#!/usr/bin/env bash
# Windows sidecar for PDF/A export and compression: Artifex's official 64-bit build, unpacked from its installer (building
# Ghostscript with MSVC in CI is far more fragile). Produces src-tauri/binaries/gs-x86_64-pc-windows-msvc.exe and
# gsdll64.dll, plus the three Visual C++ runtime DLLs they import, which tauri.windows.conf.json installs next to it.
# The runtime comes from Visual Studio's redistributable folder, whose files Microsoft allows to ship with a program:
# https://learn.microsoft.com/en-us/visualstudio/releases/2026/redistribution#visual-c-runtime-files
# Runs in Git Bash on the Windows runner, or on macOS for a local cross-build (brew install sevenzip) with
# VC_REDIST_DIR pointing to a copy of Microsoft.VC*.CRT.
set -euo pipefail

TAG=gs10080
SHA256=52a91b8bf09298788d7a57b9206127026c23eacd75405f0a131e26dc381dce50
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT="$ROOT/src-tauri/binaries"
RUNTIME=(msvcp140.dll vcruntime140.dll vcruntime140_1.dll)

if [[ -f "$OUT/gs-x86_64-pc-windows-msvc.exe" && -f "$OUT/gsdll64.dll" && -f "$OUT/vcruntime140_1.dll" ]]; then echo "already present"; exit 0; fi

WORK=${RUNNER_TEMP:-/tmp}/ghostscript-win
mkdir -p "$WORK" "$OUT"
cd "$WORK"
[[ -f installer.exe ]] || curl -fsSL -o installer.exe "https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/download/$TAG/${TAG}w64.exe"
echo "$SHA256  installer.exe" | { command -v sha256sum >/dev/null && sha256sum -c - || shasum -a 256 -c -; }
$(command -v 7z || command -v 7zz) x -y -ounpacked installer.exe >/dev/null
cp unpacked/bin/gswin64c.exe "$OUT/gs-x86_64-pc-windows-msvc.exe"
cp unpacked/bin/gsdll64.dll "$OUT/gsdll64.dll"

if [[ -z ${VC_REDIST_DIR:-} ]]; then
  vswhere="/c/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe"
  dll=$("$vswhere" -latest -products '*' -find 'VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT\vcruntime140_1.dll' | tr -d '\r' | sort -V | tail -1)
  [[ -n $dll ]] || { echo "Visual C++ redistributable files not found" >&2; exit 1; }
  VC_REDIST_DIR=$(dirname "$(cygpath -u "$dll")")
fi
for dll in "${RUNTIME[@]}"; do cp "$VC_REDIST_DIR/$dll" "$OUT/$dll"; done
echo "Visual C++ runtime from $VC_REDIST_DIR"
echo "ghostscript ready in $OUT"
