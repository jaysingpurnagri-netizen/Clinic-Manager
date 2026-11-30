@echo off
setlocal
cd /d "%~dp0.."
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build-win-installer.ps1"
if errorlevel 1 (
  echo.
  echo [ERROR] Windows installer build failed. Review the output above.
  if /i not "%~1"=="--no-pause" pause
  exit /b 1
)
echo.
echo [DONE] Installer ready inside dist-electron\
if /i not "%~1"=="--no-pause" pause
