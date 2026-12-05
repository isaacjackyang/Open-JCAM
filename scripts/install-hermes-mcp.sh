#!/bin/sh
# Registers the native Open-JCAM MCP server with the Hermes CLI on Linux, macOS or WSL.
# Usage: scripts/install-hermes-mcp.sh [path/to/open-jcam]
set -eu
cd "$(dirname "$0")/.."
engine="${1:-}"
if [ -z "$engine" ]; then
  for candidate in ./open-jcam ./bin/open-jcam ./rust/target/release/open-jcam; do
    if [ -x "$candidate" ]; then engine="$candidate"; break; fi
  done
fi
if [ -z "$engine" ] || [ ! -x "$engine" ]; then
  echo "The native engine open-jcam was not found. Unpack a Linux or macOS release here, or build it:" >&2
  echo "  cargo build --release --features occt --manifest-path rust/Cargo.toml" >&2
  exit 1
fi
engine="$(cd "$(dirname "$engine")" && pwd)/$(basename "$engine")"
# WSL's non-interactive PATH can omit user-installed launchers.
hermes="$(command -v hermes || true)"
hermes_home="${HERMES_HOME:-$HOME/.hermes}"
for dir in "$HOME/.local/bin" "$hermes_home/bin" "$hermes_home/hermes-agent/venv/bin"; do
  if [ -z "$hermes" ] && [ -x "$dir/hermes" ]; then hermes="$dir/hermes"; fi
done
if [ -z "$hermes" ]; then
  echo "Hermes CLI was not found in this environment. Check hermes --version." >&2
  exit 1
fi
# Called as open-jcam-mcp, the engine is the MCP server; Hermes registers a command without arguments.
server="$(dirname "$engine")/open-jcam-mcp"
ln -sf "$(basename "$engine")" "$server"
echo "Registering stdio server $server with Hermes. Follow its tool selection prompts."
"$hermes" mcp add open-jcam --command "$server"
# Some Hermes releases return zero even if the server is missing or offline.
result="$(PYTHONIOENCODING=utf-8 "$hermes" mcp test open-jcam 2>&1 || true)"
printf '%s\n' "$result"
case "$result" in
  *"$server"*list_capabilities*|*list_capabilities*"$server"*) ;;
  *) echo "Hermes 未確認這個 Open-JCAM 服務的工具清單。請檢查上方登錄與連線訊息。" >&2; exit 1 ;;
esac
echo "Hermes 已連上 Open-JCAM。開啟新的 Hermes 對話即可使用已啟用的工具。"
