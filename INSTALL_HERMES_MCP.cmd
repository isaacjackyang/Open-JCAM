@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Open-JCAM - Hermes MCP
pushd "%~dp0" || exit /b 1

if /i "%~1"=="--wsl" goto :wsl
if not "%~1"=="" goto :usage
rem Include the official native launcher on first run, before PATH is refreshed.
where hermes >nul 2>&1 && goto :native
if defined HERMES_HOME set "PATH=%HERMES_HOME%\bin;%PATH%"
set "PATH=%PATH%;%LOCALAPPDATA%\hermes\bin"
where hermes >nul 2>&1 && goto :native
echo Windows Hermes CLI not found. Checking the default WSL distribution.

:wsl
where wsl.exe >nul 2>&1 || goto :missing_hermes
wsl.exe --status >nul 2>&1 || goto :missing_hermes
if not "%~2"=="" goto :named_distro
wsl.exe --cd "%~dp0." --exec python3 scripts/install_hermes_mcp.py
goto :finish

:named_distro
wsl.exe -d "%~2" --cd "%~dp0." --exec python3 scripts/install_hermes_mcp.py
goto :finish

:native
if exist ".venv\Scripts\python.exe" goto :venv
py -3 -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1
if not errorlevel 1 goto :py_launcher
python -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1
if errorlevel 1 goto :missing_python
python scripts\install_hermes_mcp.py
goto :finish

:py_launcher
py -3 scripts\install_hermes_mcp.py
goto :finish

:venv
".venv\Scripts\python.exe" scripts\install_hermes_mcp.py
goto :finish

:missing_python
echo Install Python 3.10 or later for Windows, then run this installer again.
goto :failed

:missing_hermes
echo Install Hermes Agent for Windows and check that "hermes --version" works.
goto :failed

:usage
echo Usage: INSTALL_HERMES_MCP.cmd [--wsl [distribution]]
:failed
set "INSTALL_STATUS=1"
goto :done

:finish
set "INSTALL_STATUS=%errorlevel%"
:done
popd
pause
exit /b %INSTALL_STATUS%
