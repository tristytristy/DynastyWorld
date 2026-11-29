@echo off
REM ============================================================
REM  Isolated playtest instance of CFB 27 Dynasty Hub.
REM  Runs the CURRENT dev build (all coach-journey changes) with
REM  a SEPARATE app-data folder, so nothing here touches your
REM  real archive. Delete the data folder any time to reset.
REM
REM  Your GAME saves are never modified (the app only reads them).
REM ============================================================
setlocal
set "CFB_USER_DATA_DIR=%USERPROFILE%\CFB-Playtest-Data"
set "ELECTRON_RUN_AS_NODE="
cd /d "%~dp0"

echo(
echo  Isolated playtest data folder:
echo    %CFB_USER_DATA_DIR%
echo(

REM A fresh clone has no node_modules, and `npm run build` can't find
REM webpack without it — install once here so the playtest works on a
REM brand-new machine the same as Launch DynastyOS.bat does.
REM Also reinstall whenever package-lock.json changed since the last install
REM (a pulled update that added a package) - an existing node_modules alone
REM would skip it and the build would fail on the missing package.
set "NEED_INSTALL="
if not exist "node_modules" set "NEED_INSTALL=1"
if not defined NEED_INSTALL (
  fc /b "package-lock.json" "node_modules\.dynastyos-installed-lock" >nul 2>&1 || set "NEED_INSTALL=1"
)
if defined NEED_INSTALL (
  echo  Installing packages - new or updated since the last launch, takes a minute...
  call npm install || goto :error
  copy /y "package-lock.json" "node_modules\.dynastyos-installed-lock" >nul
)

echo  Building the current code (fast after the first run)...
call npm run build || goto :error

echo  Launching isolated Dynasty Hub...
".\node_modules\electron\dist\electron.exe" .
goto :eof

:error
echo(
echo  Build failed - fix the error above and try again.
pause
