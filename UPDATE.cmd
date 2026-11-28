@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Open-JCAM Update
pushd "%~dp0" || (echo Cannot open project folder. & pause & exit /b 1)
if not exist ".git" (
  echo Open this script in your Open-JCAM Git clone. A ZIP download has no Git history.
  goto :failed
)
set "UPDATE_GIT=git.exe"
where.exe git.exe >nul 2>&1 && goto :update
set "UPDATE_GIT=%ProgramFiles%\Git\cmd\git.exe"
if exist "%UPDATE_GIT%" goto :update
set "UPDATE_GIT=%LOCALAPPDATA%\Programs\Git\cmd\git.exe"
if exist "%UPDATE_GIT%" goto :update
for /d %%D in ("%LOCALAPPDATA%\GitHubDesktop\app-*") do if exist "%%~fD\resources\app\git\cmd\git.exe" set "UPDATE_GIT=%%~fD\resources\app\git\cmd\git.exe"
if exist "%UPDATE_GIT%" goto :update
echo Git was not found. Install Git for Windows or use GitHub Desktop.
goto :failed

:update
echo Updating the current branch from its configured upstream...
rem Parse the entire pull and exit block before Git can replace this script.
(
  "%UPDATE_GIT%" pull --ff-only --no-rebase --no-autostash
  if errorlevel 1 (
    echo Update stopped. See the Git message above.
    popd
    pause
    exit /b 1
  )
  "%UPDATE_GIT%" log -1 --oneline
  rem Build the Chinese text from Unicode so it works with any cmd.exe code page.
  powershell.exe -NoProfile -NonInteractive -Command "Write-Host ('Update complete. ' + (-join [char[]](0x66F4, 0x65B0, 0x6210, 0x529F))) -ForegroundColor Green" || echo Update complete.
  echo Restart START_UI.cmd to load the updated workbench.
  popd
  pause
  exit /b 0
)

:failed
popd
pause
exit /b 1
