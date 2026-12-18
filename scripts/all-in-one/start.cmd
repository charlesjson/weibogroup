@echo off
setlocal

cd /d "%~dp0"

where docker >nul 2>nul
if errorlevel 1 (
  echo Docker is required to run PostgreSQL and Redis.
  exit /b 1
)

set COMPOSE_PROJECT_NAME=weibogroup
docker compose -f compose.yml up -d postgres redis
if errorlevel 1 exit /b 1

set WAIT_COUNT=0
:wait_postgres
docker compose -f compose.yml exec -T postgres pg_isready -U postgres -d weibogroup >nul 2>nul
if not errorlevel 1 goto postgres_ready
set /a WAIT_COUNT+=1
if %WAIT_COUNT% GEQ 60 (
  echo PostgreSQL did not become ready.
  exit /b 1
)
timeout /t 1 /nobreak >nul
goto wait_postgres
:postgres_ready

if not exist logs mkdir logs
if not exist run mkdir run
if not exist profiles mkdir profiles
if not exist captures mkdir captures

set WEIBO_CHAT_CONFIG=%CD%\config.yaml
set AI_ANALYSIS_SOCKET=%CD%\run\analysis\service.sock
set WEIBO_PROFILES_DIR=%CD%\profiles
set WEIBO_SKIP_MIGRATIONS=1
set SERVICE_NAME=all-in-one
set LOG_DIR=%CD%\logs
set PATH=%CD%\bin;%PATH%

bin\weibogroup-migrate.exe -config config.yaml
if errorlevel 1 exit /b 1

start "" /b cmd /c "bin\weibogroup-analysis-worker.exe > logs\analysis-worker.log 2>&1"
start "" /b cmd /c "bin\weibogroup-matcher.exe > logs\matcher.log 2>&1"
start "" /b cmd /c "bin\weibogroup-telegram-worker.exe > logs\telegram-worker.log 2>&1"
start "" /b cmd /c "bin\weibogroup-collector.exe > logs\collector.log 2>&1"
start "" /b cmd /c "bin\weibogroup-viewer.exe -public public -docs assets\viewer-docs > logs\viewer.log 2>&1"
