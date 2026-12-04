@echo off
rem ---------------------------------------------------------------
rem  Zhu-Juan exam simulator - double-click launcher
rem  NOTE: keep this file ASCII-only. cmd.exe parses .bat/.cmd using
rem  the system code page (936 on Chinese Windows), so UTF-8 Chinese
rem  here would break the commands. All Chinese messages are printed
rem  by scripts\launch.js (Node outputs UTF-8 correctly).
rem ---------------------------------------------------------------
chcp 65001 >nul
title Zhu-Juan - exam simulator
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [x] Node.js not found.
  echo       This tool needs Node.js 18+ : https://nodejs.org/
  echo       Install it, then double-click this file again.
  echo.
  pause
  exit /b 1
)

node "%~dp0scripts\launch.js"
set EXITCODE=%errorlevel%

if not "%EXITCODE%"=="0" (
  echo.
  echo   Startup failed, exit code %EXITCODE%. See the message above.
  pause
)
exit /b %EXITCODE%
