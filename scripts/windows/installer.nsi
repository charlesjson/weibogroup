Unicode true
!include "MUI2.nsh"
!include "version.nsh"
Name "WeiboGroup"
OutFile "${OUTPUT}"
RequestExecutionLevel admin
SetCompressor zlib
ShowInstDetails nevershow
!define REGKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\WeiboGroup"
!define PS "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
!define MUI_WELCOMEPAGE_TEXT "将在本机安装 WeiboGroup 和 PostgreSQL。Windows 将在每次开机时自动启动服务。$\r$\n$\r$\n安装后，打开桌面上的 WeiboGroup，在浏览器中创建管理员账号并添加微博账号。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TEXT "服务已启动。双击桌面上的 WeiboGroup 即可打开网页。首次注册的用户将成为管理员。"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Section
  SetShellVarContext all
  SetRegView 64
  StrCpy $INSTDIR "$PROGRAMFILES64\WeiboGroup"
  IfFileExists "$INSTDIR.install" busy
  SetOutPath "$INSTDIR.install"
  File /r "${PAYLOAD}\*.*"
  SetOutPath "$PROGRAMFILES64"
  DetailPrint "正在安装 Windows 服务并初始化数据库…"
  nsExec::ExecToStack '"${PS}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR.install\service.ps1" Install'
  Pop $0
  Pop $1
  StrCmp $0 0 success
  DetailPrint "$1"
  RMDir /r "$INSTDIR.install"
  MessageBox MB_ICONSTOP "安装失败，请查看详细信息和 ProgramData\WeiboGroup\logs 下的日志。$\r$\n$1" /SD IDOK
  SetErrorLevel 1
  Abort
  busy:
  MessageBox MB_ICONSTOP "临时安装目录已存在，请确认是否有其他安装程序正在运行。" /SD IDOK
  SetErrorLevel 1
  Abort
  success:
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "${REGKEY}" "DisplayName" "WeiboGroup"
  WriteRegStr HKLM "${REGKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${REGKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd

Section "Uninstall"
  SetShellVarContext all
  SetRegView 64
  StrCpy $INSTDIR "$PROGRAMFILES64\WeiboGroup"
  nsExec::ExecToLog '"${PS}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\service.ps1" Uninstall'
  Pop $0
  StrCmp $0 0 +3
  SetErrorLevel 1
  Abort
  Delete "$DESKTOP\WeiboGroup.url"
  Delete "$SMPROGRAMS\WeiboGroup.url"
  DeleteRegKey HKLM "${REGKEY}"
  RMDir /r "$INSTDIR"
SectionEnd
