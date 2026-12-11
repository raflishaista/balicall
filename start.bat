@echo off
setlocal enabledelayedexpansion

:: Ensure script runs from its own directory
cd /d "%~dp0"

set "REMOTE_WORKER_HOST=%BALICALL_WORKER_HOST%"
if "!REMOTE_WORKER_HOST!"=="" set "REMOTE_WORKER_HOST=10.0.11.59"

echo ========================================================
echo   Bali Tower Voice Call, Video ^& AI Workspace
echo ========================================================
echo.

:: 1. Run setup checks if setup.ps1 exists
if exist "scripts\setup.ps1" (
    powershell -NoProfile -ExecutionPolicy Bypass -File ".\scripts\setup.ps1"
    if errorlevel 1 (
        echo [WARNING] Setup script reported issues. Continuing with direct launch...
    )
)

:: 2. Ensure server/.env exists and model endpoints point to 10.0.11.59
if not exist "server\.env" (
    echo [*] Setting up server\.env from template...
    if exist "server\.env.example" (
        copy "server\.env.example" "server\.env" >nul
        echo [OK] Created server\.env.
    )
)
if exist "server\.env" (
    powershell -NoProfile -Command "$f='server\.env'; $h='%REMOTE_WORKER_HOST%'; $c=Get-Content -Raw -LiteralPath $f; $u=[regex]::Replace($c,'(?m)^(\s*(?:STT_BASE_URL|LIVE_STT_HEALTH_URL|QWEN_STT_BASE_URL|QWEN_LIVE_HEALTH_URL|SEA_LIVE_HEALTH_URL|SEA_LIVE_UPSTREAM_URL|QWEN_GGUF_LIVE_HEALTH_URL|MING_LIVE_HEALTH_URL|RECORDING_STT_URL|QWEN_GGUF_STT_BASE_URL|QWEN_Q8_BATCH_URL|RECORDING_PYANNOTE_URL|SEA_BATCH_STT_URL|RECORDING_TURBO_ID_URL|RECORDING_QWEN_17B_URL)\s*=\s*(?:https?|wss?)://)(?:127\.0\.0\.1|localhost)(:\d+)','$1'+$h+'$2'); if($u -ne $c){ Set-Content -LiteralPath $f -Value $u -NoNewline }"
)

:: 3. Check LiveKit SFU binary (only needed if port 7880 is not already active)
netstat -ano -p tcp | findstr ":7880 " | findstr "LISTENING" >nul
if errorlevel 1 (
    if not exist "bin\livekit-server.exe" (
        echo [*] LiveKit SFU binary not found in bin\
        echo [*] Automatically downloading LiveKit Server for Windows...
        powershell -Command "New-Item -ItemType Directory -Force -Path 'bin' | Out-Null; $zip='bin\livekit.zip'; Write-Host 'Downloading...'; Invoke-WebRequest -Uri 'https://github.com/livekit/livekit/releases/download/v1.13.7/livekit_1.13.7_windows_amd64.zip' -OutFile $zip; Write-Host 'Extracting...'; Expand-Archive -Path $zip -DestinationPath 'bin' -Force; Remove-Item $zip -Force"
        if exist "bin\livekit-server.exe" (
            echo [OK] LiveKit Server downloaded successfully.
        ) else (
            echo [WARNING] Could not auto-download LiveKit. Please check your internet connection.
        )
    )
)

:: 4. Ensure dependencies are installed
if not exist "server\node_modules" (
    echo [*] Installing backend dependencies...
    pushd "%~dp0server"
    call npm install
    popd
)

if not exist "client\node_modules" (
    echo [*] Installing client dependencies...
    pushd "%~dp0client"
    call npm install
    popd
)

if not exist "client\node_modules\ldrs" (
    echo [*] Updating client dependencies...
    pushd "%~dp0client"
    call npm install
    popd
)

echo.
echo ========================================================
echo   Launching BaliCall Services...
echo ========================================================
echo.

:: Launch 1: SFU Server (LiveKit WebRTC)
tasklist /fi "imagename eq livekit-server.exe" 2>nul | findstr /i "livekit-server.exe" >nul
if errorlevel 1 (
    netstat -ano -p tcp | findstr ":7880 " | findstr "LISTENING" >nul
    if not errorlevel 1 (
        echo [1/3] Port 7880 is already active [LiveKit SFU / Docker].
    ) else (
        echo [1/3] Starting LiveKit SFU Server on Port 7880...
        if exist "livekit.yaml" (
            start "BaliCall LiveKit SFU" /D "%~dp0" cmd /k "bin\livekit-server.exe --config livekit.yaml --dev"
        ) else (
            start "BaliCall LiveKit SFU" /D "%~dp0" cmd /k "bin\livekit-server.exe --dev"
        )
        ping -n 3 127.0.0.1 >nul
    )
) else (
    echo [1/3] Port 7880 is already active [LiveKit SFU].
)

:: Verify Remote AI Model Workers on 10.0.11.59 (local worker startup disabled)
echo [*] Checking remote AI model workers on !REMOTE_WORKER_HOST! (local worker startup disabled)...
powershell -NoProfile -Command "$envMap=@{}; if(Test-Path 'server\.env'){ Get-Content 'server\.env' | ForEach-Object { if($_ -match '^\s*([^#\s=]+)\s*=\s*(.*)$'){ $envMap[$matches[1]]=$matches[2].Trim().Trim('\"','''') } } }; $checks=@(@('Whisper STT / Batch',($envMap['STT_BASE_URL'],$envMap['RECORDING_STT_URL'] | Where-Object {$_} | Select-Object -First 1),$envMap['STT_API_KEY']),@('WhisperLiveKit',$envMap['LIVE_STT_HEALTH_URL'],''),@('Qwen 0.6B Batch',$envMap['QWEN_STT_BASE_URL'],$envMap['QWEN_STT_API_KEY']),@('Qwen 0.6B Live',$envMap['QWEN_LIVE_HEALTH_URL'],''),@('SEA Live STT',$(if($envMap['SEA_LIVE_PILOT_ENABLED'] -eq 'true'){$envMap['SEA_LIVE_HEALTH_URL']}else{''}),''),@('Qwen GGUF Q8 Live',$envMap['QWEN_GGUF_LIVE_HEALTH_URL'],''),@('Qwen GGUF Q8 STT',$envMap['QWEN_GGUF_STT_BASE_URL'],''),@('Qwen GGUF Q8 Batch',$envMap['QWEN_Q8_BATCH_URL'],$envMap['QWEN_Q8_BATCH_KEY']),@('Pyannote Diarizer',$envMap['RECORDING_PYANNOTE_URL'],$envMap['RECORDING_PYANNOTE_API_KEY']),@('SEA Batch STT',$envMap['SEA_BATCH_STT_URL'],$envMap['SEA_BATCH_API_KEY']),@('Whisper Turbo ID',$envMap['RECORDING_TURBO_ID_URL'],$envMap['RECORDING_TURBO_ID_API_KEY']),@('Qwen 1.7B Batch',$envMap['RECORDING_QWEN_17B_URL'],$envMap['RECORDING_QWEN_17B_API_KEY'])); foreach($c in $checks){ $label=$c[0]; $raw=$c[1]; $tok=$c[2]; if(-not $raw){continue}; try{ $u=[System.UriBuilder]$raw; if($u.Scheme -eq 'ws'){$u.Scheme='http'}; if($u.Scheme -eq 'wss'){$u.Scheme='https'}; $u.Path='/health'; $u.Query=''; $u.Fragment=''; $hu=$u.Uri.AbsoluteUri; $hdr=@{}; if($tok){$hdr['Authorization']='Bearer '+$tok}; Invoke-WebRequest -UseBasicParsing -Uri $hu -Headers $hdr -TimeoutSec 2 | Out-Null; Write-Host ('      [OK] '+$label+' ('+$hu+')') } catch { Write-Host ('      [!] '+$label+' unreachable ('+$hu+')') } }"

:: Launch 2: Backend Server
set NEED_BACKEND=0
netstat -ano -p tcp | findstr ":3001 " | findstr "LISTENING" >nul
if errorlevel 1 (
    set NEED_BACKEND=1
) else (
    curl --noproxy "*" -s -m 2 http://127.0.0.1:3001/api/health >nul 2>&1
    if errorlevel 1 (
        echo [2/3] Port 3001 is busy but unresponsive. Freeing port...
        for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":3001 " ^| findstr "LISTENING"') do (
            taskkill /F /PID %%a >nul 2>&1
        )
        set NEED_BACKEND=1
    ) else (
        echo [2/3] Port 3001 is already active and healthy [Backend Server].
    )
)
if "!NEED_BACKEND!"=="1" (
    echo [2/3] Starting Backend Server on Port 3001...
    start "BaliCall Backend" /D "%~dp0server" cmd /k "node index.js"
    echo [*] Waiting for Backend Server on Port 3001 to become ready...
    for /l %%i in (1,1,15) do (
        curl --noproxy "*" -s -m 1 http://127.0.0.1:3001/api/health >nul 2>&1
        if not errorlevel 1 goto :backend_ready
        ping -n 2 127.0.0.1 >nul
    )
    :backend_ready
    echo [OK] Backend Server is ready.
)

:: Launch 3: Client Workspace
netstat -ano -p tcp | findstr ":5187 " | findstr "LISTENING" >nul
if errorlevel 1 (
    echo [3/3] Starting PC Web Client on Port 5187...
    start "BaliCall Client" /D "%~dp0client" cmd /k "npm run dev"
    ping -n 3 127.0.0.1 >nul
) else (
    echo [3/3] Port 5187 is already active [Web Client].
)
echo.
echo ========================================================
echo   All BaliCall services are up and running!
echo.
echo   [1] Web Client  : http://localhost:5187 (or http://127.0.0.1:5187)
echo   [2] Backend API : http://127.0.0.1:3001
echo   [3] LiveKit SFU : ws://127.0.0.1:7880
echo   [4] AI Workers  : http://!REMOTE_WORKER_HOST! (remote)
echo ========================================================
echo.
echo [*] Opening browser at http://localhost:5187 ...
start http://localhost:5187
echo.
pause
endlocal
