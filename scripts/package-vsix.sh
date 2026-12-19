#!/usr/bin/env bash
set -euo pipefail

# Build a clean platform-specific VSIX with the freshly built self-contained .NET 11 vscode-db-server bundled inside.
root_dir="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root_dir"

case "$(uname -s)" in
  Darwin) default_os="osx" ;;
  Linux) default_os="linux" ;;
  MINGW*|MSYS*|CYGWIN*) default_os="win" ;;
  *) echo "Unsupported OS: $(uname -s)" >&2; exit 1 ;;
esac

case "$(uname -m)" in
  arm64|aarch64) default_arch="arm64" ;;
  x86_64|amd64) default_arch="x64" ;;
  *) echo "Unsupported arch: $(uname -m)" >&2; exit 1 ;;
esac

rid="${1:-${default_os}-${default_arch}}"
case "$rid" in
  osx-arm64)   vsce_target="darwin-arm64"; bin_rel="bin/v1.0.0/macos-aarch64/vscode-db-server" ;;
  osx-x64)     vsce_target="darwin-x64";   bin_rel="bin/v1.0.0/macos-x86_64/vscode-db-server" ;;
  linux-x64)   vsce_target="linux-x64";    bin_rel="bin/v1.0.0/linux-x86_64/vscode-db-server" ;;
  linux-arm64) vsce_target="linux-arm64";  bin_rel="bin/v1.0.0/linux-aarch64/vscode-db-server" ;;
  win-x64)     vsce_target="win32-x64";    bin_rel="bin/v1.0.0/windows-x86_64/vscode-db-server.exe" ;;
  win-arm64)   vsce_target="win32-arm64";  bin_rel="bin/v1.0.0/windows-aarch64/vscode-db-server.exe" ;;
  *) echo "Unsupported RID: $rid" >&2; exit 1 ;;
esac

# Clean stale binaries so only the freshly built target server is packaged.
rm -rf "$root_dir/bin"
bash "$root_dir/scripts/build-server.sh" "$rid"

if [[ ! -f "$root_dir/$bin_rel" ]]; then
  echo "Refusing to package: freshly built server missing at $bin_rel" >&2
  exit 1
fi

npm run build

version="$(node -p "require('./package.json').version")"
out_dir="$root_dir/artifacts"
mkdir -p "$out_dir"
out_file="$out_dir/vscode-db-${version}-${vsce_target}.vsix"

npx vsce package \
  --target "$vsce_target" \
  --no-dependencies \
  --allow-missing-repository \
  --allow-missing-license \
  -o "$out_file" 2>/dev/null || \
printf 'y\n' | npx vsce package \
  --target "$vsce_target" \
  --no-dependencies \
  --allow-missing-repository \
  -o "$out_file"

echo "Packaged platform VSIX: $out_file"
