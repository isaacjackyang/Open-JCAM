@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Open-JCAM
pushd "%~dp0" || goto :folder_error

set "UI_PAGE=Open-JCAM-Workbench.html"
if not exist "%UI_PAGE%" set "UI_PAGE=dist\Open-JCAM-Setup.html"
if not exist "%UI_PAGE%" goto :missing_page

rem The native engine hosts the workbench itself: a release copy next to this file, or a local build.
if /i "%~1"=="--check-freecad" goto :python
set "ENGINE=open-jcam.exe"
if exist "%ENGINE%" goto :native
set "ENGINE=bin\open-jcam.exe"
if exist "%ENGINE%" goto :native
set "ENGINE=rust\target\release\open-jcam.exe"
if exist "%ENGINE%" goto :native

:python
rem Legacy host until the Python package is removed: the project's environment or a system Python.
set "PY_ARGS="
set "PYTHON=.venv\Scripts\python.exe"
if exist "%PYTHON%" "%PYTHON%" -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1
if exist "%PYTHON%" if not errorlevel 1 goto :server
set "PYTHON=py"
set "PY_ARGS=-3"
py -3 -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1
if not errorlevel 1 goto :server
set "PYTHON=python"
set "PY_ARGS="
python -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1
if not errorlevel 1 goto :server

if /i "%~1"=="--check-freecad" (
    echo FreeCAD check requires a Python 3.10 or later workbench interpreter.
    goto :failed
)
echo Opening the offline workbench. STEP, IGES, large STL and exact stock need the native engine:
echo   cargo build --release --features occt --manifest-path rust/Cargo.toml
start "" "%UI_PAGE%"
if errorlevel 1 goto :failed
goto :done

:native
echo Opening Open-JCAM. Keep this window open while using the local workbench.
"%ENGINE%" serve %*
if errorlevel 1 goto :failed
goto :done

:server
echo Opening Open-JCAM. Keep this window open while using the local workbench.
set "OPEN_JCAM_PYTHON_HOST=1"
"%PYTHON%" %PY_ARGS% "scripts\open_workbench.py" %*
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
