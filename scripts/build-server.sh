#!/usr/bin/env bash
set -euo pipefail

# Build self-contained .NET 11 vscode-db-server into bin/v<version>/<os>-<arch>/
version="1.0.0"

if [[ -n "${DOTNET_BIN:-}" ]]; then
  dotnet_cmd="$DOTNET_BIN"
elif [[ -x "$HOME/.dotnet/dotnet" ]]; then
  dotnet_cmd="$HOME/.dotnet/dotnet"
else
  dotnet_cmd="dotnet"
fi

case "$(uname -s)" in
  Darwin) os="macos"; rid_os="osx"; ext="" ;;
  Linux) os="linux"; rid_os="linux"; ext="" ;;
  MINGW*|MSYS*|CYGWIN*) os="windows"; rid_os="win"; ext=".exe" ;;
  *) echo "Unsupported OS: $(uname -s)" >&2; exit 1 ;;
esac

case "$(uname -m)" in
  arm64|aarch64) arch="aarch64"; rid_arch="arm64" ;;
  x86_64|amd64) arch="x86_64"; rid_arch="x64" ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

rid="${1:-${rid_os}-${rid_arch}}"
case "$rid" in
  osx-arm64) out_platform="macos-aarch64"; ext="" ;;
  osx-x64) out_platform="macos-x86_64"; ext="" ;;
  linux-arm64) out_platform="linux-aarch64"; ext="" ;;
  linux-x64) out_platform="linux-x86_64"; ext="" ;;
  win-x64) out_platform="windows-x86_64"; ext=".exe" ;;
  win-arm64) out_platform="windows-aarch64"; ext=".exe" ;;
  *) echo "Unsupported RID: $rid" >&2; exit 1 ;;
esac

root_dir="$(cd "$(dirname "$0")/.." && pwd)"
proj="$root_dir/server/src/VsCodeDb.Server/VsCodeDb.Server.csproj"
out_dir="$root_dir/bin/v${version}/${out_platform}"
mkdir -p "$out_dir"

echo "Publishing vscode-db-server v${version} for ${rid} -> ${out_dir}..."
"$dotnet_cmd" publish "$proj" \
  -c Release \
  -r "$rid" \
  --self-contained true \
  -p:PublishSingleFile=true \
  -p:IncludeNativeLibrariesForSelfExtract=true \
  -p:EnableCompressionInSingleFile=true \
  -p:DebugType=none \
  -o "$out_dir"

bin_path="$out_dir/vscode-db-server${ext}"
if [[ ! -f "$bin_path" ]]; then
  echo "Expected binary not found at $bin_path" >&2
  exit 1
fi
if [[ -z "$ext" ]]; then
  chmod 755 "$bin_path"
fi

if [[ "$rid" == "${rid_os}-${rid_arch}" ]]; then
  "$bin_path" --version
fi
printf '%s\n' "$bin_path"
