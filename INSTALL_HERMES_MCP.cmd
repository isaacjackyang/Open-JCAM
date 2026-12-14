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
rem Hermes in WSL runs the Linux engine: unpack a Linux release or build open-jcam inside WSL.
where wsl.exe >nul 2>&1 || goto :missing_hermes
wsl.exe --status >nul 2>&1 || goto :missing_hermes
if not "%~2"=="" goto :named_distro
wsl.exe --cd "%~dp0." --exec sh scripts/install-hermes-mcp.sh
goto :finish

:named_distro
wsl.exe -d "%~2" --cd "%~dp0." --exec sh scripts/install-hermes-mcp.sh
goto :finish

:native
rem The native engine: a release copy next to this file, or a local build.
set "ENGINE_DIR=%~dp0"
if exist "%ENGINE_DIR%open-jcam.exe" goto :engine
set "ENGINE_DIR=%~dp0bin\"
if exist "%ENGINE_DIR%open-jcam.exe" goto :engine
set "ENGINE_DIR=%~dp0rust\target\release\"
if exist "%ENGINE_DIR%open-jcam.exe" goto :engine
echo The native engine open-jcam.exe was not found. Download a release, or build it with:
echo   cargo build --release --features occt --manifest-path rust/Cargo.toml
goto :failed

:engine
rem Called as open-jcam-mcp.exe, the engine is the MCP server; Hermes registers a command
rem without arguments. A hard link needs no extra space; a copy works on any volume.
set "SERVER=%ENGINE_DIR%open-jcam-mcp.exe"
if exist "%SERVER%" del "%SERVER%"
mklink /H "%SERVER%" "%ENGINE_DIR%open-jcam.exe" >nul 2>&1 || copy /Y "%ENGINE_DIR%open-jcam.exe" "%SERVER%" >nul
if not exist "%SERVER%" goto :failed
echo Registering stdio server %SERVER% with Hermes. Follow its tool selection prompts.
hermes mcp add open-jcam --command "%SERVER%"
if errorlevel 1 goto :failed
rem Some Hermes releases return zero even if the server is missing or offline.
set "PYTHONIOENCODING=utf-8"
set "REPORT=%TEMP%\open-jcam-hermes-%RANDOM%.txt"
hermes mcp test open-jcam > "%REPORT%" 2>&1
type "%REPORT%"
findstr /C:"list_capabilities" "%REPORT%" >nul || goto :not_confirmed
findstr /L /C:"%SERVER%" "%REPORT%" >nul || goto :not_confirmed
del "%REPORT%"
echo Hermes connected to Open-JCAM. Start a new Hermes conversation to use the enabled tools.
set "INSTALL_STATUS=0"
goto :done

:not_confirmed
del "%REPORT%"
echo Hermes did not confirm the Open-JCAM tool list. Check the registration and connection messages above.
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
