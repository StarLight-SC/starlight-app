@echo off
setlocal
cd /d "%~dp0overlay-lab"
if not exist "vite.config.js" (
  echo No se encuentra overlay-lab\vite.config.js.
  pause
  exit /b 1
)
start "Starlight Overlay Lab - Vite" cmd /k "cd /d ""%~dp0overlay-lab"" && npx vite --config vite.config.js"
timeout /t 3 /nobreak >nul
start "" "http://127.0.0.1:5173/"
endlocal
