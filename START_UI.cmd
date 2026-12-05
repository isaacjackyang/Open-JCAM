@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Open-JCAM
pushd "%~dp0" || goto :folder_error

set "UI_PAGE=Open-JCAM-Workbench.html"
if not exist "%UI_PAGE%" set "UI_PAGE=dist\Open-JCAM-Setup.html"
if not exist "%UI_PAGE%" goto :missing_page

rem The native engine hosts the workbench: a release copy next to this file, or a local build.
set "ENGINE=open-jcam.exe"
if exist "%ENGINE%" goto :native
set "ENGINE=bin\open-jcam.exe"
if exist "%ENGINE%" goto :native
set "ENGINE=rust\target\release\open-jcam.exe"
if exist "%ENGINE%" goto :native

echo The native engine open-jcam.exe was not found. Opening the offline workbench page;
echo STEP, IGES, large STL and exact stock need the engine. Download a release, or build it with:
echo   cargo build --release --features occt --manifest-path rust/Cargo.toml
start "" "%UI_PAGE%"
if errorlevel 1 goto :failed
goto :done

:native
echo Opening Open-JCAM. Keep this window open while using the local workbench.
"%ENGINE%" serve %*
if errorlevel 1 goto :failed
:done
popd
exit /b 0

:missing_page
echo The workbench HTML is missing. Restore the project files or rebuild the UI.
:failed
popd
pause
exit /b 1

:folder_error
echo Cannot open the Open-JCAM project folder.
pause
exit /b 1
