@echo off
title Nexus Flow PC Terminal Launcher
color 0b

echo =========================================================================
echo               NEXUS FLOW / TERMINAL 007 - PC WORKSTATION
echo =========================================================================
echo   [ANTIBAN MODE] Zero Server Load Active (0 REST Polling to Exchange)
echo   [INSPECTOR]    Multi-User Reliability Vault & Telegram Cookie Bridge
echo =========================================================================
echo.

echo [1/2] Starting HFT Sniper Engine Daemon (IPC Port: 5174)...
start "Nexus Flow - HFT Sniper Engine" cmd /k "title HFT Sniper Daemon [Port 5174] && node engine/hft-sniper-engine.cjs"

timeout /t 2 /nobreak >nul

echo [2/2] Starting Web Terminal UI (Vite Dev Server)...
start "Nexus Flow - Web Terminal" cmd /k "title Web Terminal UI && npm run dev"

echo.
echo =========================================================================
echo   Engine Running at : http://localhost:5174
echo   Web Panel Running at: http://localhost:5173
echo =========================================================================
echo.
echo Open http://localhost:5173 in your browser to access the Trading Terminal.
echo.
pause
