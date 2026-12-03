@echo off
pushd "%~dp0packages\edge-worker"
echo Deploying Cloudflare Edge Worker (gemini-git-bridge)...
call npx wrangler deploy
if errorlevel 1 goto :fail
popd
echo [SUCCESS] Cloudflare Edge Worker deployed.
pause
exit /b 0

:fail
echo [ERROR] Cloudflare Worker deployment failed!
popd
pause
exit /b 1
