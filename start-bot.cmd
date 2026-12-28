@echo off
REM Runs the Discord bot. Keep this window open while it should be online.
REM Settings: discord\config.json (copy discord\config.example.json first).
cd /d "%~dp0"
if not exist discord\config.json (
  echo.
  echo   discord\config.json is missing.
  echo   Copy discord\config.example.json to discord\config.json and fill it in.
  echo.
  pause
  exit /b 1
)
node discord\bot.js %*
pause
