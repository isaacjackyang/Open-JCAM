@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Open-JCAM
pushd "%~dp0" || goto :folder_error

set "UI_PAGE=Open-JCAM-Workbench.html"
if not exist "%UI_PAGE%" set "UI_PAGE=dist\Open-JCAM-Setup.html"
if not exist "%UI_PAGE%" goto :missing_page

rem Use the native service when installed. Only the OCCT bridge needs Python.
set "JCAM_NATIVE=rust\target\release\open-jcam.exe"
if exist "open-jcam.exe" set "JCAM_NATIVE=open-jcam.exe"
if exist "%JCAM_NATIVE%" goto :native
if not exist "rust\Cargo.toml" goto :offline
where cargo >nul 2>&1
if errorlevel 1 goto :offline
echo Building the Open-JCAM Rust workbench...
cargo build --release --locked --bin open-jcam --manifest-path rust\Cargo.toml
if errorlevel 1 goto :offline
if exist "%JCAM_NATIVE%" goto :native

:offline
echo The native Rust workbench is unavailable. Install Rust or place open-jcam.exe beside START_UI.cmd.
if not "%~1"=="" goto :failed
echo Opening the offline workbench. STEP, IGES and exact stock require the native workbench and FreeCAD.
start "" "%UI_PAGE%"
if errorlevel 1 goto :failed
goto :done

:native
if not defined OPEN_JCAM_BRIDGE_PYTHON if exist ".venv\Scripts\python.exe" set "OPEN_JCAM_BRIDGE_PYTHON=%CD%\.venv\Scripts\python.exe"
echo Opening Open-JCAM (Rust). Keep this window open while using the local workbench.
"%JCAM_NATIVE%" workbench %*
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
