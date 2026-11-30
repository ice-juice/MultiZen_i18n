; This contains an x64 application and x64 engines, NOT native ARM64 binaries.
; Windows 11 ARM64's x64 emulation is required. Windows 10 ARM is excluded.
!macro customInit
  ${IfNot} ${IsNativeARM64}
    MessageBox MB_OK|MB_ICONSTOP "This compatibility installer requires Windows 11 ARM64 and uses x64 emulation. On Intel/AMD PCs, use the Windows x64 installer." /SD IDOK
    SetErrorLevel 1633
    Quit
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "Windows 11 ARM64 (build 22000 or later) is required for x64 emulation." /SD IDOK
    SetErrorLevel 1633
    Quit
  ${EndIf}
  ReadRegStr $0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
  ${If} $0 < 22000
    MessageBox MB_OK|MB_ICONSTOP "Windows 11 ARM64 (build 22000 or later) is required. Windows 10 ARM is not supported." /SD IDOK
    SetErrorLevel 1633
    Quit
  ${EndIf}
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "MultiZen"
  StrCmp $0 '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --multizen-startup' remove_multizen_login keep_multizen_login
  remove_multizen_login:
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "MultiZen"
  keep_multizen_login:
  ${EndIf}
!macroend
