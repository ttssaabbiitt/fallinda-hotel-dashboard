@echo off
title Fallinda Hotel Dashboard Server
echo =======================================================
echo    FALLINDA HOTEL - INHOUSE REPORT & DASHBOARD
echo =======================================================
echo Menjalankan backend server di http://localhost:3000 ...
timeout /t 2 /nobreak >nul
start http://localhost:3000
node server.js
pause

