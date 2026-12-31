@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Open-JCAM - Start CNC fleet monitoring
if not exist "%~dp0open-jcam.exe" goto :missing
if defined OPEN_JCAM_FLEET_CONFIG goto :run
if exist "%~dp0factory-fleet.json" goto :run
echo Copy examples\factory-fleet.json next to open-jcam.exe.
echo Edit the machine URLs using docs\factory-fleet.zh-TW.md, then run this file again.
goto :failed

:run
"%~dp0open-jcam.exe" fleet start
if errorlevel 1 goto :failed
echo Check the fleet dashboard or run open-jcam.exe fleet status.
exit /b 0

:missing
echo Extract the complete Open-JCAM package before starting the collector.
:failed
pause
exit /b 1
