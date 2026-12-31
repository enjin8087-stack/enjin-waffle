# Nexus Flow PC Terminal Launcher (PowerShell)
Write-Host "=========================================================================" -ForegroundColor Cyan
Write-Host "              NEXUS FLOW / TERMINAL 007 - PC WORKSTATION" -ForegroundColor White
Write-Host "=========================================================================" -ForegroundColor Cyan
Write-Host "  [ANTIBAN MODE] Zero Server Load Active (0 REST Polling to Exchange)" -ForegroundColor Green
Write-Host "  [INSPECTOR]    Multi-User Reliability Vault & Telegram Cookie Bridge" -ForegroundColor Green
Write-Host "=========================================================================`n" -ForegroundColor Cyan

Write-Host "[1/2] Starting HFT Sniper Engine Daemon (IPC Port: 5174)..." -ForegroundColor Yellow
Start-Process powershell -ArgumentList "-NoExit", "-Command", "node engine/hft-sniper-engine.cjs"

Start-Sleep -Seconds 2

Write-Host "[2/2] Starting Web Terminal UI (Vite Dev Server)..." -ForegroundColor Yellow
Start-Process powershell -ArgumentList "-NoExit", "-Command", "npm run dev"

Write-Host "`n=========================================================================" -ForegroundColor Cyan
Write-Host "  Engine Daemon : http://localhost:5174" -ForegroundColor White
Write-Host "  Web Panel     : http://localhost:5173" -ForegroundColor White
Write-Host "=========================================================================`n" -ForegroundColor Cyan
Write-Host "Open http://localhost:5173 in your browser to access the Trading Terminal." -ForegroundColor Green
