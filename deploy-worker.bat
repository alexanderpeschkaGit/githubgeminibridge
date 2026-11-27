@echo off
pushd "%~dp0packages\edge-worker"
echo [1/2] Deploying Worker 1 (gemini-git-bridge)...
call npx wrangler deploy
if errorlevel 1 goto :fail
echo [2/2] Deploying Worker 2 (gemini-git-bridge-account2)...
call npx wrangler deploy --env account2
if errorlevel 1 goto :fail
popd
echo [SUCCESS] Both Cloudflare Workers deployed.
pause
exit /b 0

:fail
echo [ERROR] Cloudflare Worker deployment failed!
popd
pause
exit /b 1
