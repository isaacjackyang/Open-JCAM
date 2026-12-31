@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Open-JCAM - Stop CNC fleet monitoring
if not exist "%~dp0open-jcam.exe" goto :missing
"%~dp0open-jcam.exe" fleet stop
if errorlevel 1 goto :failed
exit /b 0

:missing
echo Extract the complete Open-JCAM package before stopping the collector.
:failed
pause
exit /b 1
