@echo off
rem Start the engine in LAN mode so phones on the same WiFi can connect.
rem Keep this window open: it prints the address and the 6-digit token.

cd /d "%~dp0"
set VSX_LAN=1

rem Try to open the firewall port. Needs admin; if it fails we just continue,
rem because on many home networks it is already allowed.
netsh advfirewall firewall add rule name="VSX 8787" dir=in action=allow protocol=TCP localport=8787 >nul 2>&1

echo.
echo   Opening the browser. Address and token are printed below.
echo.
start "" http://127.0.0.1:8787

node server.js
echo.
echo   Engine stopped. Press any key to close.
pause >nul
