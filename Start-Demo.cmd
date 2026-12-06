@echo off
setlocal
pushd "%~dp0"
where node.exe >nul 2>&1
if errorlevel 1 (
  echo Node.js 24 or newer is required. Install it from https://nodejs.org/
  pause
  exit /b 1
)
if not exist dist\server\server.js (
  echo The prebuilt server is missing. Unzip the full FreshLens package.
  pause
  exit /b 1
)
echo Once the server starts, open http://127.0.0.1:8787/demo
echo Press Ctrl+C to stop the server.
node dist\server\server.js
if errorlevel 1 pause
popd
