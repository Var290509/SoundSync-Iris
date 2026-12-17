@echo off
setlocal
cd /d "%~dp0"
where cl.exe >nul 2>nul
if errorlevel 1 call :msvc
where cl.exe >nul 2>nul
if errorlevel 1 (
  echo Open an x64 Native Tools Command Prompt with the Desktop development with C++ workload.
  exit /b 1
)
if not exist "windows\native\build" mkdir "windows\native\build"
cl.exe /nologo /EHsc /O2 /MT /std:c++17 /utf-8 /Fo"windows\native\build\wasapi_engine.obj" /Fe"windows\native\wasapi_engine.exe" "windows\native\wasapi_engine.cpp"
if errorlevel 1 exit /b 1
node "windows\prepare-helper.cjs"
if errorlevel 1 exit /b 1
call npm.cmd --prefix windows ci --no-audit --no-fund
if errorlevel 1 exit /b 1
call npm.cmd --prefix work ci --no-audit --no-fund
if errorlevel 1 exit /b 1
node work\player.cjs
if errorlevel 1 exit /b 1
call npm.cmd --prefix windows run dist
exit /b %errorlevel%

:msvc
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" exit /b 1
set "VCINIT="
for /f "usebackq tokens=*" %%I in (`"%VSWHERE%" -all -prerelease -products * -find VC\Auxiliary\Build\vcvars64.bat`) do if not defined VCINIT set "VCINIT=%%I"
if not defined VCINIT exit /b 1
call "%VCINIT%"
exit /b %errorlevel%
