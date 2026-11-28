@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Open-JCAM
pushd "%~dp0" || goto :folder_error

set "UI_PAGE=Open-JCAM-Workbench.html"
if not exist "%UI_PAGE%" set "UI_PAGE=dist\Open-JCAM-Setup.html"
if not exist "%UI_PAGE%" goto :missing_page

rem Prefer the project's environment when it contains a compatible Python.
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
echo Opening the offline workbench. Native CAD features require Python and FreeCAD.
start "" "%UI_PAGE%"
if errorlevel 1 goto :failed
goto :done

:server
echo Opening Open-JCAM. Keep this window open while using the local workbench.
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
