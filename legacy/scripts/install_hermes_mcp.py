"""Install Open-JCAM beside the local Hermes CLI and verify its stdio registration."""

import os
from pathlib import Path
import shutil
import subprocess
import sys


def main():
    project = Path(__file__).resolve().parents[1]
    if sys.version_info < (3, 10):
        sys.exit("Open-JCAM requires Python 3.10 or later.")
    hermes = shutil.which("hermes")
    if os.name == "nt":
        env_dir = project / ".venv"
        python = env_dir / "Scripts/python.exe"
        server = env_dir / "Scripts/open-jcam-mcp.exe"
    else:
        # WSL's non-interactive PATH can omit user-installed launchers.
        hermes_home = Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")
        for directory in [Path.home() / ".local/bin", hermes_home / "bin", hermes_home / "hermes-agent/venv/bin"]:
            if not hermes:
                hermes = shutil.which("hermes", path=str(directory))
        data_dir = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
        env_dir = data_dir.absolute() / "open-jcam/mcp-venv"
        python = env_dir / "bin/python"
        server = env_dir / "bin/open-jcam-mcp"
    if not hermes:
        sys.exit("Hermes CLI was not found in this environment. Check hermes --version. "
                 "For a different WSL installation use INSTALL_HERMES_MCP.cmd --wsl DISTRO.")

    if not python.is_file():
        print(f"Creating Open-JCAM environment in {env_dir}", flush=True)
        subprocess.run([sys.executable, "-m", "venv", env_dir], check=True)
    subprocess.run([str(python), "-m", "pip", "install", str(project)], check=True)
    if not server.is_file():
        sys.exit(f"Open-JCAM MCP launcher is missing: {server}")
    print(f"Registering stdio server {server} with Hermes. Follow its tool selection prompts.", flush=True)
    subprocess.run([hermes, "mcp", "add", "open-jcam", "--command", str(server)], check=True)
    # Some Hermes releases return zero even if the server is missing or offline.
    result = subprocess.run(
        [hermes, "mcp", "test", "open-jcam"], stdout=subprocess.PIPE,
        env={**os.environ, "PYTHONIOENCODING": "utf-8"}, encoding="utf-8", errors="replace",
    )
    print(result.stdout, end="")
    if result.returncode or str(server) not in result.stdout or "list_capabilities" not in result.stdout:
        sys.exit("Hermes 未確認這個 Open-JCAM 服務的工具清單。請檢查上方登錄與連線訊息。")
    print("Hermes 已連上 Open-JCAM。開啟新的 Hermes 對話即可使用已啟用的工具。")


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
