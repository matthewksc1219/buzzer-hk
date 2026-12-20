@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 未安裝 Node.js，請先去 https://nodejs.org 安裝 LTS 版，再雙擊呢個檔案。
  pause
  exit /b 1
)
node local\server.mjs
pause
