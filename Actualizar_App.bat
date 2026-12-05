@echo off
title Actualizador - Maps Scraper ^& WhatsApp Outreach
color 0B

cd /d "%~dp0"
set "PATH=%PATH%;C:\Program Files\nodejs;C:\Program Files (x86)\nodejs;%APPDATA%\npm"
set "AUTO_MODE=0"
if /i "%~1"=="--auto" set "AUTO_MODE=1"

echo ======================================================================
echo    ACTUALIZANDO MAPS SCRAPER ^& WHATSAPP OUTREACH DESDE GITHUB
echo    (Tus secciones, contactos, sesiones WhatsApp y Excels se conservan)
echo ======================================================================
echo.

echo [1/5] Cerrando instancia abierta si existe...
taskkill /F /IM MapsScraperOutreach.exe >nul 2>nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-NetTCPConnection -LocalPort 3005 -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }" >nul 2>nul
timeout /t 1 /nobreak >nul

echo [2/5] Respaldando datos locales y descargando ultima version desde GitHub...
if exist "data\database.json" (
    copy /Y "data\database.json" "data\database.backup.json" >nul 2>nul
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference = 'SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri 'https://github.com/burde23/maps-scraper-outreach/archive/refs/heads/main.zip' -OutFile '_update.zip'; if (Test-Path '_update_tmp') { Remove-Item '_update_tmp' -Recurse -Force }; Expand-Archive -Path '_update.zip' -DestinationPath '_update_tmp' -Force; Get-ChildItem -Path '_update_tmp\maps-scraper-outreach-main' | Where-Object { $_.Name -notin @('data','excels','node_modules') } | Copy-Item -Destination '.' -Recurse -Force; Remove-Item '_update.zip' -Force -ErrorAction SilentlyContinue; Remove-Item '_update_tmp' -Recurse -Force -ErrorAction SilentlyContinue"

echo [3/5] Registrando version instalada (commit de GitHub)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; try { $r = Invoke-RestMethod -Uri 'https://api.github.com/repos/burde23/maps-scraper-outreach/commits/main' -Headers @{ 'User-Agent' = 'MapsScraperUpdater' }; if ($r.sha) { if (-not (Test-Path 'data')) { New-Item -ItemType Directory -Path 'data' | Out-Null }; Set-Content -Path 'data\version.txt' -Value $r.sha.Trim() -NoNewline } } catch {}"

echo [4/5] Verificando dependencias y actualizando icono del Escritorio...
if not exist "node_modules" (
    call npm.cmd install
)
if not exist "frontend\dist\index.html" (
    call npm.cmd install --prefix frontend
    call npm.cmd run build --prefix frontend
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $desktop = [Environment]::GetFolderPath('Desktop'); $s = $ws.CreateShortcut((Join-Path $desktop 'Maps Scraper & WhatsApp.lnk')); $s.TargetPath = (Join-Path '%~dp0' 'MapsScraperOutreach.exe'); $s.WorkingDirectory = '%~dp0'; $s.IconLocation = (Join-Path '%~dp0' 'maps-scraper.ico'); $s.Description = 'Buscador de Google Maps y WhatsApp Outreach Local'; $s.Save(); ie4uinit.exe -show" >nul 2>nul

echo [5/5] Abriendo aplicacion actualizada...
start "" "MapsScraperOutreach.exe"
echo.
echo ======================================================================
echo   ACTUALIZACION COMPLETADA CON EXITO!
echo ======================================================================
if "%AUTO_MODE%"=="0" pause
