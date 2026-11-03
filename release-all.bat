@echo off
call "%~dp0release-userscript.bat" patch
call "%~dp0deploy-worker.bat"
