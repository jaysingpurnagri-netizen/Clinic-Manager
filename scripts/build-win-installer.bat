@echo off
setlocal
cd /d "%~dp0.."
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build-win-installer.ps1"
if errorlevel 1 (
  echo.
  echo [ERROR] Windows installer build failed. Review the output above.
  exit /b 1
)
echo.
echo [DONE] Installer ready inside dist-electron\
pause
