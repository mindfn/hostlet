; Hostlet's own installer steps (electron-builder includes this file into its NSIS installer).
; One page picks the data directory (default %APPDATA%\Hostlet\home, as the app uses without one). The choice goes to
; HKCU\Software\Hostlet\DataDir, which the app reads at start. A silent install takes /DATADIR=<path> or the default.
; Later moves go through Settings -> Storage, which migrates the data.

; The uninstaller is built from the same scripts with BUILD_UNINSTALLER defined; none of this belongs there.
!ifndef BUILD_UNINSTALLER

!include FileFunc.nsh

Var hostletDataDir

!macro hostletDefaultDataDir
  ; The value an earlier install chose, else the app's default.
  ReadRegStr $hostletDataDir HKCU "Software\Hostlet" "DataDir"
  ${If} $hostletDataDir == ""
    StrCpy $hostletDataDir "$APPDATA\Hostlet\home"
  ${EndIf}
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/DATADIR=" $R1
  ${IfNot} ${Errors}
    StrCpy $hostletDataDir $R1
  ${EndIf}
!macroend

!macro customInit
  !insertmacro hostletDefaultDataDir
!macroend

!macro customPageAfterChangeDir
  !define MUI_PAGE_HEADER_TEXT "Data folder"
  !define MUI_PAGE_HEADER_SUBTEXT "Where Hostlet keeps your topics, members and settings."
  !define MUI_DIRECTORYPAGE_TEXT_TOP "Hostlet keeps its data in this folder. It can grow large; choose another drive if this one is short of space. You can move it later in Settings -> Storage."
  !define MUI_DIRECTORYPAGE_TEXT_DESTINATION "Data folder"
  !define MUI_DIRECTORYPAGE_VARIABLE $hostletDataDir
  !define MUI_DIRECTORYPAGE_VERIFYONLEAVE
  !insertmacro MUI_PAGE_DIRECTORY
!macroend

!macro customInstall
  WriteRegStr HKCU "Software\Hostlet" "DataDir" $hostletDataDir
!macroend

!endif
