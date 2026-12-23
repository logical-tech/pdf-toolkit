#!/usr/bin/env bash
# Opens the final packages in a folder and fails if one of them lacks a license file or, on Windows, a DLL Ghostscript
# needs. Every format built on this system must be there.
# Usage: scripts/check-bundle-licenses.sh <bundle-dir>
set -euo pipefail

BUNDLES=$(cd "${1:?folder with the packages}" && pwd)
ROOT=$(cd "$(dirname "$0")/.." && pwd)
# "<file under licenses/ in the package>=<file in this repository>"
REQUIRED=(
  LICENSE.txt=LICENSE
  THIRD_PARTY_NOTICES.md=THIRD_PARTY_NOTICES.md
  AGPL-3.0.txt=licenses/AGPL-3.0.txt
  ghostscript-components.txt=licenses/ghostscript-components.txt
  npm.txt=licenses/npm.txt
  rust.txt=licenses/rust.txt
  OFL-1.1-Roboto.txt=licenses/OFL-1.1-Roboto.txt
  WebView2-loader.txt=licenses/WebView2-loader.txt
  build-ghostscript.sh=scripts/build-ghostscript.sh
  fetch-ghostscript-windows.sh=scripts/fetch-ghostscript-windows.sh
)

case "$(uname -s)" in
  Darwin) FORMATS=(dmg app.tar.gz) ;;
  Linux) FORMATS=(AppImage deb rpm) ;;
  *) FORMATS=(exe msi) ;;
esac

WORK=$(mktemp -d)
MOUNT=
cleanup() {
  [[ -z $MOUNT ]] || hdiutil detach -quiet "$MOUNT" || true
  rm -rf "$WORK"
}
trap cleanup EXIT

errors=0
fail() { echo "::error::$1"; errors=$((errors + 1)); }

unpack() { # <package> <empty folder>
  case "$1" in
    *.dmg) hdiutil attach -quiet -readonly -nobrowse -mountpoint "$2" "$1" && MOUNT=$2 ;;
    *.app.tar.gz) tar xzf "$1" -C "$2" ;;
    *.AppImage) chmod +x "$1" && (cd "$2" && "$1" --appimage-extract >/dev/null) ;;
    *.deb) dpkg-deb -x "$1" "$2" ;;
    # Ubuntu 22.04's rpm2cpio exits with 1 even after a complete extraction; cpio still fails on a truncated archive.
    *.rpm) { rpm2cpio "$1" || true; } >"$2.cpio" && (cd "$2" && cpio -idm --quiet <"$2.cpio") ;;
    *.exe) 7z x -y "-o$2" "$1" >/dev/null ;;
    # An administrative install only unpacks the files.
    *.msi) MSYS_NO_PATHCONV=1 timeout 180 msiexec /a "$(cygpath -w "$1")" /qn "TARGETDIR=$(cygpath -w "$2")" ;;
  esac
}

check() { # <package name> <unpacked folder>
  local dir gs entry file dll lib package link
  dir=$(find "$2" -type d -name licenses | head -1)
  for entry in "${REQUIRED[@]}"; do
    file="${dir:-$2/licenses}/${entry%%=*}"
    if [[ ! -s $file ]]; then fail "$1: licenses/${entry%%=*} is missing"
    elif ! cmp -s "$file" "$ROOT/${entry#*=}"; then fail "$1: licenses/${entry%%=*} differs from ${entry#*=}"
    else echo "  ok ${file#"$2"/}"
    fi
  done

  gs=$(find "$2" -type f \( -name gs -o -name gs.exe \) | head -1)
  [[ -n $gs ]] || { fail "$1: Ghostscript is missing"; return; }
  echo "  ok ${gs#"$2"/}"

  if [[ $1 == *.exe || $1 == *.msi ]]; then
    for dll in gsdll64.dll msvcp140.dll vcruntime140.dll vcruntime140_1.dll; do
      if [[ -s $(dirname "$gs")/$dll ]]; then echo "  ok $dll next to gs.exe"; else fail "$1: $dll is missing next to gs.exe"; fi
    done
  fi

  # The AppImage also carries Ubuntu libraries: each needs its package's copyright file and the licenses that file cites.
  if [[ $1 == *.AppImage ]]; then
    while IFS= read -r lib; do
      for package in $(dpkg -S "*/$(basename "$lib")*" 2>/dev/null | cut -d: -f1 | tr -d , | sort -u) none; do
        [[ ! -s $2/squashfs-root/usr/share/doc/$package/copyright ]] || break
      done
      [[ $package != none ]] || fail "$1: no copyright file for ${lib##*/}"
    done < <(find "$2/squashfs-root/usr/lib" -type f -name '*.so*')
    for link in Apache-2.0 GPL-2 GPL-3 LGPL-2 LGPL-2.1 LGPL-3 MPL-1.1 MPL-2.0; do
      [[ -s $2/squashfs-root/usr/share/common-licenses/$link ]] || fail "$1: common-licenses/$link is missing"
    done
    echo "  $(find "$2/squashfs-root/usr/share/doc" -name copyright | wc -l) copyright files of Ubuntu packages"
  fi
}

for format in "${FORMATS[@]}"; do
  found=0
  while IFS= read -r package; do
    found=$((found + 1))
    echo "${package##*/}"
    out=$WORK/$format-$found
    mkdir "$out"
    if unpack "$package" "$out"; then check "${package##*/}" "$out"; else fail "${package##*/}: cannot be opened"; fi
    [[ -z $MOUNT ]] || { hdiutil detach -quiet "$MOUNT"; MOUNT=; }
  done < <(find "$BUNDLES" -maxdepth 2 -type f -name "*.$format")
  ((found)) || fail "no .$format package in $BUNDLES"
done

((errors == 0)) || { echo "$errors problems found"; exit 1; }
echo "All packages carry their license files."
