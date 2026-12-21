; Hostlet's own installer steps (electron-builder includes this file into its NSIS installer).
; The first install asks for the data folder (default %APPDATA%\Hostlet\home) and records it in
; HKCU\Software\Hostlet\DataDir, which the app reads at start; a silent first install takes /DATADIR=<path>.
; Reinstalls and upgrades keep the recorded folder and do not ask: from then on it moves only through
; Settings -> Storage, which migrates the data and leaves a pointer behind.
;
; A new data folder must be empty (or not exist yet) and stay apart from the program folder, which is fixed: the
; uninstaller deletes the whole program folder, and a later move carries along everything in the data folder.

; Shared by installer and uninstaller. The uninstaller deletes the program folder whole, and Settings can move the
; data folder anywhere, the program folder included. So nothing that deletes the program folder may run while it holds
; a library (a hostlet.db anywhere inside; a .hostlet.lock alone is what a move leaves behind) or the data folder the
; app starts from (HKCU\Software\Hostlet\DataDir, which may be just a pointer to where the library moved).
; Sets $hostletLibrary to what was found in the folder in $R0, or "".
!include LogicLib.nsh
!include FileFunc.nsh

Var hostletLibrary

!macro hostletFindLibrary UN
  Function ${UN}hostletFoundLibrary
    StrCpy $hostletLibrary $R9
    Push "StopLocate"
  FunctionEnd

  Function ${UN}hostletFindLibrary
    StrCpy $hostletLibrary ""
    ${Locate} "$R0" "/L=F /M=hostlet.db" "${UN}hostletFoundLibrary"
    ${If} $hostletLibrary == ""
      ; The recorded data folder, compared case-insensitively as a path prefix of whole names.
      ReadRegStr $R1 HKCU "Software\Hostlet" "DataDir"
      ${If} $R1 != ""
        StrCpy $R2 $R0
        StrCpy $R3 $R2 "" -1
        ${If} $R3 == "\"
          StrCpy $R2 $R2 -1
        ${EndIf}
        StrLen $R4 $R2
        StrCpy $R5 $R1 $R4
        StrCpy $R6 $R1 1 $R4
        ${If} $R5 == $R2
          ${If} $R6 == ""
          ${OrIf} $R6 == "\"
            StrCpy $hostletLibrary $R1
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
  FunctionEnd
!macroend

!ifdef BUILD_UNINSTALLER
  !insertmacro hostletFindLibrary "un."

  !macro customUnInstall
    StrCpy $R0 $INSTDIR
    Call un.hostletFindLibrary
    ${If} $hostletLibrary != ""
      ${IfNot} ${Silent}
        MessageBox MB_OK|MB_ICONSTOP "Hostlet's data is inside the program folder ($hostletLibrary). Move it out in Settings -> Storage first; nothing was removed."
      ${EndIf}
      SetErrorLevel 2
      Quit
    ${EndIf}
  !macroend
!endif

; The uninstaller is built from the same scripts with BUILD_UNINSTALLER defined; none of this belongs there.
!ifndef BUILD_UNINSTALLER

!insertmacro hostletFindLibrary ""

; This file comes before electron-builder's own includes, so it brings what it uses (both are include-guarded).
!include LogicLib.nsh
!include FileFunc.nsh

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

; The program folder: /D can still point it anywhere, and the uninstaller deletes it whole. It must be empty (or not
; there yet) or an earlier Hostlet program folder, and neither it nor any folder above it may hold a library
; (hostlet.db or .hostlet.lock), wherever Settings has moved the data to. No .env is read: its value is UTF-8 and
; escaped, which NSIS cannot read reliably.
Function hostletCheckProgramFolder
  StrCpy $hostletProblem ""
  StrCpy $R0 $INSTDIR
  !insertmacro hostletTrim
  StrCpy $R8 $R0
  ; Empty, or the program folder of an earlier install.
  ${IfNot} ${FileExists} "$R8\Uninstall Hostlet.exe"
    FindFirst $R4 $R5 "$R8\*"
    ${DoWhile} $R5 != ""
      ${If} $R5 != "."
      ${AndIf} $R5 != ".."
        StrCpy $hostletProblem "The program folder ($R8) already holds other files; uninstalling would remove them."
        ${Break}
      ${EndIf}
      FindNext $R4 $R5
    ${Loop}
    FindClose $R4
  ${EndIf}
  ; No library inside it (an upgrade runs the old uninstaller, which deletes the folder whole).
  ${If} ${FileExists} "$R8\*"
    StrCpy $R0 $R8
    Call hostletFindLibrary
    ${If} $hostletLibrary != ""
      StrCpy $hostletProblem "Hostlet's data is inside the program folder ($hostletLibrary). Move it out in Settings -> Storage first."
    ${EndIf}
  ${EndIf}
  ; No library in it or above it.
  StrCpy $R9 $R8
  ${DoWhile} $R9 != ""
    ${If} ${FileExists} "$R9\hostlet.db"
    ${OrIf} ${FileExists} "$R9\.hostlet.lock"
      StrCpy $hostletProblem "The program folder ($R8) cannot be in Hostlet's data ($R9): uninstalling removes the program folder."
      ${Break}
    ${EndIf}
    ${GetParent} $R9 $R6
    ${If} $R6 == $R9
      ${Break}
    ${EndIf}
    StrCpy $R9 $R6
  ${Loop}
  ${If} $hostletProblem != ""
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
  ; The program folder first (/D can point it anywhere): the uninstaller deletes it whole.
  Call hostletCheckProgramFolder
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
