@echo off
pushd "%~dp0packages\userscript-hud"
if "%~1"=="" ( node scripts/build-userscript.mjs --bump=patch ) else ( node scripts/build-userscript.mjs --bump=%~1 )
popd

pushd "%~dp0"
git add packages/userscript-hud/package.json packages/userscript-hud/dist/gemini-bridge.user.js gemini-bridge.user.js packages/edge-worker/package.json packages/edge-worker/src/index.ts
git commit -m "chore: bump userscript" 2>nul
popd

echo Userscript bumped and staged.
pause
