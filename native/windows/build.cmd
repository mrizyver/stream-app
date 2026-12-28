@echo off
setlocal
pushd "%~dp0"
if not exist "..\..\.tools" mkdir "..\..\.tools"
if "%~1"=="test-endpoint" (
  cl /nologo /std:c++20 /EHsc /O2 /W4 /MT /D_WIN32_WINNT=0x0A00 /DNTDDI_VERSION=NTDDI_WIN10_FE /DROOMTONE_TEST_ENDPOINT /Fo:..\..\.tools\test-capture.obj /Fe:..\..\.tools\test-capture.exe capture.cpp ole32.lib oleaut32.lib user32.lib mmdevapi.lib windowsapp.lib
  exit /b
)
cl /nologo /std:c++20 /EHsc /O2 /W4 /MT /D_WIN32_WINNT=0x0A00 /DNTDDI_VERSION=NTDDI_WIN10_FE /Fo:..\..\.tools\capture.obj /Fe:audio-capture.exe capture.cpp ole32.lib oleaut32.lib user32.lib mmdevapi.lib windowsapp.lib
set "result=%ERRORLEVEL%"
popd
exit /b %result%
