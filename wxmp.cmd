@echo off
rem wxmp launcher for Windows: search / track / download WeChat Official Account articles (read-only).
rem Node writes Unicode to the console directly, so the code page is left alone (and the messages below are ASCII).
rem The portable Node in runtime\node.exe (the -with-node-win-x64 release package ships one) comes first, then node on the PATH.
rem No labels or goto: cmd.exe can mishandle them in a file with LF line endings, which this repository uses.
rem %* stays on a line of its own, outside any parentheses, so ")" and "^" in arguments pass through unchanged.
setlocal
set "WXMP_NODE_EXE=%~dp0runtime\node.exe"
if not exist "%WXMP_NODE_EXE%" set "WXMP_NODE_EXE=node"
if "%WXMP_NODE_EXE%"=="node" where node >nul 2>nul || (echo wxmp needs Node.js 22.13 or newer, but node was not found. 1>&2 & echo Install it with: winget install OpenJS.NodeJS.LTS  - or download the LTS installer from https://nodejs.org - then open a new terminal. 1>&2 & echo Or use the release package with Node bundled ^(wechat-mp-v...-with-node-win-x64.zip^), which needs no install. See README.md. 1>&2 & exit /b 1)
"%WXMP_NODE_EXE%" --no-warnings "%~dp0scripts\wxmp.mjs" %*
