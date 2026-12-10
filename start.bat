@echo off
title Video Search Platform
cd /d "%~dp0"

echo ==================================================
echo    Video Search Platform  -  Launcher
echo    weixin:hellochen87
echo    web:pan.2li.xyz
echo    email:c@2li.xyz
echo ==================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js was not found on this computer.
    echo.
    echo Please install Node.js LTS first:
    echo   https://nodejs.org/zh-cn/download/
    echo.
    echo After installing, restart this file.
    echo.
    pause
    exit /b 1
)

echo Node.js version:
node -v
echo.
echo Starting server, please wait a few seconds...
echo The browser will open automatically.
echo.
echo --------------------------------------------------
echo   KEEP THIS WINDOW OPEN. Closing it stops the server.
echo --------------------------------------------------
echo.

node server.js

echo.
echo --------------------------------------------------
echo   Server has stopped. Press any key to exit.
echo --------------------------------------------------
pause >nul
