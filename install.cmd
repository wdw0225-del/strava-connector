@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   没有找到 Node.js。
  echo.
  echo   这个连接器需要 Node.js 18 或更高版本（免费）：
  echo     1. 打开 https://nodejs.org/zh-cn
  echo     2. 下载「LTS」版本，一路下一步安装
  echo     3. 装完把这个窗口关掉，重新双击 安装.cmd
  echo.
  pause
  exit /b 1
)

node "%~dp0bin\strava-mcp.js" %*
set RC=%ERRORLEVEL%

echo.
if not "%RC%"=="0" (
  echo   上面出现了错误。截图发给分享给你的人，或者再跑一次。
) else (
  echo   完成。可以关闭这个窗口了。
)
pause
exit /b %RC%
