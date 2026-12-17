@echo off
chcp 65001 >nul
echo ==========================================
echo   Allow LAN access to lecture-desk (8787)
echo   Run this file as Administrator
echo ==========================================
echo.
netsh advfirewall firewall delete rule name="LectureDesk 8787" >nul 2>&1
netsh advfirewall firewall add rule name="LectureDesk 8787" dir=in action=allow protocol=TCP localport=8787
echo.
if %errorlevel%==0 (
  echo [OK] Firewall rule added for TCP 8787.
) else (
  echo [FAIL] Could not add the rule. Make sure you ran this as Administrator.
)
echo.
pause
