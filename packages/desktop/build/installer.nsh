; Hostlet's own installer steps (electron-builder includes this file into its NSIS installer).
; One page picks the data folder (default %APPDATA%\Hostlet\home, as the app uses without one). The choice goes to
; HKCU\Software\Hostlet\DataDir, which the app reads at start. A silent install takes /DATADIR=<path> or the default.
; Later moves go through Settings -> Storage, which migrates the data.
;
; The data folder must stay apart from the program: the uninstaller deletes the whole install folder, and a later move
; carries along everything in the data folder. So it may not be, contain or sit inside the install folder, and it has
; to be empty or already a Hostlet data folder (so that a reinstall keeps using the old one).

; The uninstaller is built from the same scripts with BUILD_UNINSTALLER defined; none of this belongs there.
!ifndef BUILD_UNINSTALLER

; This file comes before electron-builder's own includes, so it brings what it uses (both are include-guarded).
!include LogicLib.nsh
!include FileFunc.nsh

Var hostletDataDir
Var hostletProblem

; $R0 without a trailing backslash.
!macro hostletTrim
  StrCpy $R9 $R0 "" -1
  ${If} $R9 == "\"
    StrCpy $R0 $R0 -1
  ${EndIf}
!macroend

; Is $R1 the same as or inside $R2 (both trimmed)? StrCmp ignores case, as Windows paths do. Sets $R3 to 1 or 0.
Function hostletWithin
  StrCpy $R3 0
  StrLen $R4 $R2
  StrCpy $R5 $R1 $R4
  ${If} $R5 == $R2
    StrCpy $R6 $R1 1 $R4
    ${If} $R6 == ""
    ${OrIf} $R6 == "\"
      StrCpy $R3 1
    ${EndIf}
  ${EndIf}
FunctionEnd

; Does $R1 contain $R2 anywhere? Sets $R3 to 1 or 0. (electron-builder's StrContains is defined after this file.)
Function hostletContains
  StrCpy $R3 0
  StrLen $R4 $R2
  StrLen $R6 $R1
  StrCpy $R5 0
  ${DoWhile} $R5 <= $R6
    StrCpy $R9 $R1 $R4 $R5
    ${If} $R9 == $R2
      StrCpy $R3 1
      ${Break}
    ${EndIf}
    IntOp $R5 $R5 + 1
  ${Loop}
FunctionEnd

; Checks $hostletDataDir against the install folder in $R7; sets $hostletProblem to a message, or "" when it is fine.
Function hostletCheckDataDir
  StrCpy $hostletProblem ""
  StrCpy $R0 $hostletDataDir
  !insertmacro hostletTrim
  StrCpy $R8 $R0
  StrCpy $R0 $R7
  !insertmacro hostletTrim
  StrCpy $R7 $R0
  ${If} $R8 == ""
    StrCpy $hostletProblem "Choose a data folder."
    Return
  ${EndIf}
  StrCpy $R1 $R8
  StrCpy $R2 $R7
  Call hostletWithin
  ${If} $R3 == 1
    StrCpy $hostletProblem "The data folder cannot be inside the program folder ($R7): uninstalling removes that folder."
    Return
  ${EndIf}
  StrCpy $R1 $R7
  StrCpy $R2 $R8
  Call hostletWithin
  ${If} $R3 == 1
    StrCpy $hostletProblem "The program folder ($R7) cannot be inside the data folder."
    Return
  ${EndIf}
  ; Empty (or not there yet), or a Hostlet data folder already.
  ${If} ${FileExists} "$R8\hostlet.db"
  ${OrIf} ${FileExists} "$R8\.hostlet.lock"
  ${OrIf} ${FileExists} "$R8\.env"
    Return
  ${EndIf}
  FindFirst $R4 $R5 "$R8\*"
  ${DoWhile} $R5 != ""
    ${If} $R5 != "."
    ${AndIf} $R5 != ".."
      StrCpy $hostletProblem "Choose an empty folder or an existing Hostlet data folder: $R8 already holds other files."
      ${Break}
    ${EndIf}
    FindNext $R4 $R5
  ${Loop}
  FindClose $R4
FunctionEnd

!macro customInit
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
  ; A silent install shows no page: check here, against the install folder it will use, and stop on a bad choice.
  ${If} ${Silent}
    StrCpy $R7 $INSTDIR
    Call hostletCheckDataDir
    ${If} $hostletProblem != ""
      ; No page to say why: leave the reason where a script can read it.
      FileOpen $R0 "$TEMP\Hostlet-install-error.txt" w
      FileWrite $R0 "$hostletProblem$\r$\n(data folder: $hostletDataDir, program folder: $INSTDIR)$\r$\n"
      FileClose $R0
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
!macroend

; The install folder the files will go to: electron-builder adds the app's folder name when the chosen one lacks it.
Function hostletDataDirLeave
  StrCpy $R1 $INSTDIR
  StrCpy $R2 "${APP_FILENAME}"
  Call hostletContains
  ${If} $R3 == 0
    StrCpy $R7 "$INSTDIR\${APP_FILENAME}"
  ${Else}
    StrCpy $R7 $INSTDIR
  ${EndIf}
  Call hostletCheckDataDir
  ${If} $hostletProblem != ""
    MessageBox MB_OK|MB_ICONEXCLAMATION $hostletProblem
    Abort
  ${EndIf}
FunctionEnd

!macro customPageAfterChangeDir
  !define MUI_PAGE_HEADER_TEXT "Data folder"
  !define MUI_PAGE_HEADER_SUBTEXT "Where Hostlet keeps your topics, members and settings."
  !define MUI_DIRECTORYPAGE_TEXT_TOP "Hostlet keeps its data in this folder. It can grow large; choose another drive if this one is short of space. Use an empty folder (or the one an earlier install used), outside the program folder. You can move it later in Settings -> Storage."
  !define MUI_DIRECTORYPAGE_TEXT_DESTINATION "Data folder"
  !define MUI_DIRECTORYPAGE_VARIABLE $hostletDataDir
  !define MUI_DIRECTORYPAGE_VERIFYONLEAVE
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE hostletDataDirLeave
  !insertmacro MUI_PAGE_DIRECTORY
!macroend

; Always per user: the data folder is recorded under HKCU and the app runs as that user. Without this the assisted
; installer offers an "all users" page even with perMachine: false.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customInstall
  WriteRegStr HKCU "Software\Hostlet" "DataDir" $hostletDataDir
!macroend

!endif
