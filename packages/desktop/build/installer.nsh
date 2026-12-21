; Hostlet's own installer steps (electron-builder includes this file into its NSIS installer).
; The first install asks for the data folder (default %APPDATA%\Hostlet\home) and records it in
; HKCU\Software\Hostlet\DataDir, which the app reads at start; a silent first install takes /DATADIR=<path>.
; Reinstalls and upgrades keep the recorded folder and do not ask: from then on it moves only through
; Settings -> Storage, which migrates the data and leaves a pointer behind.
;
; A new data folder must be empty (or not exist yet) and stay apart from the program folder, which is fixed: the
; uninstaller deletes the whole program folder, and a later move carries along everything in the data folder.

; The uninstaller is built from the same scripts with BUILD_UNINSTALLER defined; none of this belongs there.
!ifndef BUILD_UNINSTALLER

; This file comes before electron-builder's own includes, so it brings what it uses (both are include-guarded).
!include LogicLib.nsh
!include FileFunc.nsh
!include TextFunc.nsh
!include WordFunc.nsh

Var hostletDataDir
Var hostletProblem
Var hostletRecorded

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
  ; The app's own default folder is Hostlet's already (earlier builds used it without recording it).
  ${If} $R8 == "$APPDATA\Hostlet\home"
    Return
  ${EndIf}
  ; Empty, or not there yet. An existing library is kept by a reinstall (the recorded folder) or moved in Settings;
  ; a folder with anything in it is someone's files, which a later move would carry away.
  FindFirst $R4 $R5 "$R8\*"
  ${DoWhile} $R5 != ""
    ${If} $R5 != "."
    ${AndIf} $R5 != ".."
      StrCpy $hostletProblem "Choose an empty folder for Hostlet's data: $R8 already holds files."
      ${Break}
    ${EndIf}
    FindNext $R4 $R5
  ${Loop}
  FindClose $R4
FunctionEnd

; On a reinstall: $INSTDIR may not overlap the recorded folder, nor the folder its .env points at after a move.
Function hostletCheckProgramFolder
  StrCpy $R0 $hostletDataDir
  Call hostletOverlapsProgram
  ${ConfigRead} "$hostletDataDir\.env" "HOSTLET_HOME=" $R0
  ${IfNot} ${Errors}
  ${AndIf} $R0 != ""
    ; The host writes the value quoted and escaped when it has backslashes (HOSTLET_HOME="C:\\Data\\B"):
    ; take off the quotes and undo the doubled backslashes before comparing.
    StrCpy $R1 $R0 1
    StrCpy $R2 $R0 "" -1
    ${If} $R1 == $R2
      ${If} $R1 == '"'
      ${OrIf} $R1 == "'"
        StrCpy $R0 $R0 -1 1
      ${EndIf}
    ${EndIf}
    ${WordReplace} $R0 "\\" "\" "+" $R0
    Call hostletOverlapsProgram
  ${EndIf}
FunctionEnd

; Refuses when the folder in $R0 and $INSTDIR are the same or one holds the other.
Function hostletOverlapsProgram
  !insertmacro hostletTrim
  StrCpy $R8 $R0
  StrCpy $R0 $INSTDIR
  !insertmacro hostletTrim
  StrCpy $R1 $R8
  StrCpy $R2 $R0
  Call hostletWithin
  StrCpy $R7 $R3
  StrCpy $R1 $R0
  StrCpy $R2 $R8
  Call hostletWithin
  ${If} $R3 == 1
  ${OrIf} $R7 == 1
    StrCpy $hostletProblem "The program folder ($INSTDIR) cannot overlap Hostlet's data ($R8): uninstalling removes the program folder."
    ${If} ${Silent}
      Call hostletRefuseSilently
    ${Else}
      MessageBox MB_OK|MB_ICONSTOP $hostletProblem
      Quit
    ${EndIf}
  ${EndIf}
FunctionEnd

; Stop a silent install, leaving the reason where a script can read it (there is no page to show it on).
Function hostletRefuseSilently
  ${If} ${Silent}
    FileOpen $R0 "$TEMP\Hostlet-install-error.txt" w
    FileWrite $R0 "$hostletProblem$\r$\n(data folder: $hostletDataDir, program folder: $INSTDIR)$\r$\n"
    FileClose $R0
    SetErrorLevel 2
    Quit
  ${EndIf}
FunctionEnd

!macro customInit
  ; A folder recorded by an earlier install stays: no page, no check, no change.
  ReadRegStr $hostletDataDir HKCU "Software\Hostlet" "DataDir"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/DATADIR=" $R1
  ${If} $hostletDataDir != ""
    StrCpy $hostletRecorded 1
    ${IfNot} ${Errors}
    ${AndIf} $R1 != $hostletDataDir
      StrCpy $hostletProblem "Hostlet already keeps its data in $hostletDataDir; move it in Settings -> Storage instead of /DATADIR."
      Call hostletRefuseSilently
    ${EndIf}
    ; The program folder (/D can still change it) may not land on the library, wherever Settings moved it to.
    Call hostletCheckProgramFolder
  ${Else}
    StrCpy $hostletRecorded 0
    StrCpy $hostletDataDir "$APPDATA\Hostlet\home"
    ${IfNot} ${Errors}
      StrCpy $hostletDataDir $R1
    ${EndIf}
    ; A silent install shows no page: check here, against the program folder it will use, and stop on a bad choice.
    ${If} ${Silent}
      StrCpy $R7 $INSTDIR
      Call hostletCheckDataDir
      ${If} $hostletProblem != ""
        Call hostletRefuseSilently
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

Function hostletDataDirPre
  ; Reinstalls and upgrades keep the recorded folder.
  ${If} $hostletRecorded == 1
    Abort
  ${EndIf}
FunctionEnd

Function hostletDataDirLeave
  StrCpy $R7 $INSTDIR
  Call hostletCheckDataDir
  ${If} $hostletProblem != ""
    MessageBox MB_OK|MB_ICONEXCLAMATION $hostletProblem
    Abort
  ${EndIf}
FunctionEnd

!macro customPageAfterChangeDir
  !define MUI_PAGE_HEADER_TEXT "Data folder"
  !define MUI_PAGE_HEADER_SUBTEXT "Where Hostlet keeps your topics, members and settings."
  !define MUI_DIRECTORYPAGE_TEXT_TOP "Hostlet keeps its data in this folder. It can grow large; choose another drive if this one is short of space. Use an empty folder. You can move it later in Settings -> Storage."
  !define MUI_DIRECTORYPAGE_TEXT_DESTINATION "Data folder"
  !define MUI_DIRECTORYPAGE_VARIABLE $hostletDataDir
  !define MUI_DIRECTORYPAGE_VERIFYONLEAVE
  !define MUI_PAGE_CUSTOMFUNCTION_PRE hostletDataDirPre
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
