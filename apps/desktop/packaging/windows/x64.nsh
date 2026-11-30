; Keep platform checks in customInit: preInit also executes while generating
; the uninstaller on the build machine, including cross-target builds.
!macro customInit
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "MultiZen requires Windows 10 or Windows 11 (64-bit)." /SD IDOK
    SetErrorLevel 1633
    Quit
  ${EndIf}
  ${IfNot} ${IsNativeAMD64}
    MessageBox MB_OK|MB_ICONSTOP "This installer is for Intel/AMD x64 Windows. On Windows 11 ARM64, use the explicitly labeled x64 compatibility installer." /SD IDOK
    SetErrorLevel 1633
    Quit
  ${EndIf}
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
  ; Remove only the login command belonging to this installed executable.
  ; Never remove another checkout's or another install location's registration.
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "MultiZen"
  StrCmp $0 '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --multizen-startup' remove_multizen_login keep_multizen_login
  remove_multizen_login:
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "MultiZen"
  keep_multizen_login:
  ${EndIf}
!macroend
