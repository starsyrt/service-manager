@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 本地服务管理器 (本机项目)
setlocal EnableDelayedExpansion

rem PATH 里的 node 可能是 nvm 切到的老版本（v14 不认识 node:http）。
rem 先试固定安装的现代 Node，再退回 PATH；只接受 18+。
set "NODE_EXE="
for %%P in ("C:\Program Files\nodejs\node.exe" "node") do (
  set "VER="
  for /f "delims=" %%V in ('"%%~P" -v 2^>nul') do set "VER=%%V"
  if defined VER (
    for /f "tokens=1 delims=v." %%M in ("!VER!") do set "MAJOR=%%M"
    if defined MAJOR if !MAJOR! GEQ 18 set "NODE_EXE=%%~P"
  )
)

if not defined NODE_EXE (
  echo.
  echo   未找到 Node.js 18+，无法启动管理器。
  echo   当前 PATH 里的 node 版本太老，不认识 node:http 写法。
  echo   解决办法：执行 nvm use 18 以上版本，或安装 Node 18+ 后重试。
  echo.
  pause
  exit /b 1
)

echo 使用 Node：!NODE_EXE!
"!NODE_EXE!" server.js

echo.
echo   管理器已退出。
pause
endlocal
