@echo off
REM Starts the CMC-ONCO Tracker server and opens it in the default browser.
setlocal
if not defined PORT set "PORT=8010"

cd /d "%~dp0backend"

if not exist ".venv" (
    echo Creating virtual environment...
    python -m venv .venv
)

call .venv\Scripts\activate.bat

echo Installing/checking dependencies...
pip install -q -r requirements.txt

echo Starting server...
start "CMC-ONCO Tracker Server" /min cmd /c "uvicorn backend:app --host 127.0.0.1 --port %PORT%"

echo Waiting for server to start...
set /a TRIES=0
:wait_for_server
curl -s -o nul --max-time 2 http://127.0.0.1:%PORT%/ && goto server_ready
set /a TRIES+=1
if %TRIES% geq 60 goto server_failed
REM Pause for about a second between checks.
ping -n 2 127.0.0.1 >nul
goto wait_for_server

:server_failed
echo.
echo The server has not responded, so the browser was not opened.
echo If the "CMC-ONCO Tracker Server" window is open, check it for errors.
echo If it has closed, the server crashed. To see the error, run these commands:
echo     cd /d "%CD%"
echo     .venv\Scripts\activate
echo     uvicorn backend:app --host 127.0.0.1 --port %PORT%
pause
exit /b 1

:server_ready
start "" http://127.0.0.1:%PORT%/

echo Tracker is running. Close the "CMC-ONCO Tracker Server" window to stop it.
pause

endlocal
