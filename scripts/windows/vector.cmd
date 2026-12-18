@echo off
setlocal
cd /d "%~dp0"
set "PGROOT=%CD%\pgsql"
for /f "delims=" %%i in ('"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath') do set "VSROOT=%%i"
if not defined VSROOT exit /b 1
call "%VSROOT%\VC\Auxiliary\Build\vcvars64.bat" || exit /b 1
cd pgvector-0.8.7
nmake /nologo /s /f Makefile.win || exit /b 1
copy /y vector.dll ..\app\pgsql\lib\ || exit /b 1
copy /y vector.control ..\app\pgsql\share\extension\ || exit /b 1
copy /y sql\vector--*.sql ..\app\pgsql\share\extension\ || exit /b 1
copy /y LICENSE ..\app\pgsql\pgvector-LICENSE || exit /b 1
cd ..
nsis-3.11\makensis.exe /V3 /INPUTCHARSET UTF8 /DOUTPUT=WeiboGroup.exe /DPAYLOAD=app installer.nsi
exit /b %errorlevel%
