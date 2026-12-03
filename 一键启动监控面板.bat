@echo off
setlocal
chcp 65001 >nul
title Slurm Server Monitor
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start_monitor.ps1" -Background -OpenBrowser %*
set "status=%errorlevel%"
if not "%status%"=="0" pause
exit /b %status%
