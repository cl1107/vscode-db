#!/usr/bin/env bash
set -euo pipefail
tag=v0.1.57
case "$(uname -s)" in Darwin) os=macos;; Linux) os=linux;; *) echo 'Official OpenIDEA sidecar builds support macOS and Linux.' >&2; exit 1;; esac
case "$(uname -m)" in arm64|aarch64) arch=aarch64;; x86_64|amd64) arch=x86_64;; *) echo 'Unsupported CPU.' >&2; exit 1;; esac
asset="openidea-server-${os}-${arch}.gz"
base="https://github.com/l0ng-ai/openidea/releases/download/$tag"
dest="$HOME/.local/share/vscode-db/$tag/$os-$arch"
mkdir -p "$dest"
tmp="$(mktemp -d "$dest/.download.XXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
for file in "$asset" "$asset.sha256"; do
  curl --proto '=https' --proto-redir '=https' --fail --location --silent --show-error "$base/$file" -o "$tmp/$file"
done
expected="$(awk 'NR==1{print $1}' "$tmp/$asset.sha256")"
if command -v shasum >/dev/null 2>&1; then actual="$(shasum -a 256 "$tmp/$asset" | awk '{print $1}')"
else actual="$(sha256sum "$tmp/$asset" | awk '{print $1}')"; fi
[[ "$expected" =~ ^[[:xdigit:]]{64}$ && "$expected" == "$actual" ]] || { echo 'SHA-256 mismatch.' >&2; exit 1; }
gzip -dc "$tmp/$asset" > "$tmp/openidea-server"
chmod 755 "$tmp/openidea-server"
"$tmp/openidea-server" --version
mv -f -- "$tmp/openidea-server" "$dest/openidea-server"
printf '%s\n' "$dest/openidea-server"
