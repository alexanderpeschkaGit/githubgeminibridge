@echo off
setlocal
pushd "%~dp0"
choice /m "Run full build, deploy both Workers, smoke tests, and git push"
if errorlevel 2 (
  popd
  exit /b 0
)
node scripts/deploy-all.mjs
set "EXIT_CODE=%ERRORLEVEL%"
popd
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [ERROR] Release pipeline failed ^(exit code %EXIT_CODE%^).
)
pause
exit /b %EXIT_CODE%
