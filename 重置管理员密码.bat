@echo off
title Reset Admin Password
cd /d "%~dp0"

echo ==================================================
echo    Reset Admin Password  -  Tool
echo ==================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js was not found on this computer.
    echo Please install Node.js LTS first.
    echo.
    pause
    exit /b 1
)

node reset-admin.js

echo --------------------------------------------------
echo   Done. Press any key to exit.
echo --------------------------------------------------
pause >nul
