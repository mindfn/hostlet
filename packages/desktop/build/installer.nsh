; Hostlet's own installer steps (electron-builder includes this file into its NSIS installer).
; The first install asks for the data folder (default %USERPROFILE%\.hostlet, the one hostlet uses from a terminal) and
; records it in HKCU\Software\Hostlet\DataDir, which the app reads at start; a silent first install takes
; /DATADIR=<path>.
; Reinstalls and upgrades keep the recorded folder and do not ask: from then on it moves only through
; Settings -> Storage, which migrates the data and leaves a pointer behind.
;
; A first start records pre-existing user entries in a non-empty data folder, so a later move carries only Hostlet's
; own files. Existing Hostlet-managed top-level names are rejected to avoid mixing ownership. The folder remains apart
; from the program folder (fixed, per user) so the two stay easy to tell apart.

; Before it installs or uninstalls, electron-builder looks for processes running from the program folder, through PowerShell.
; The first start of the 32-bit PowerShell on a machine takes 6 seconds or more, and this installer is 32-bit. So a first
; install, where nothing can be running yet, does not look, and the others use the system's own PowerShell (Sysnative).
; electron-builder includes the next two only for its own version of this macro.
!include getProcessInfo.nsh
Var pid
!macro customCheckAppRunning
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${If} ${RunningX64}
      StrCpy $PowerShellPath "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    ${EndIf}
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  ${EndIf}
!macroend

; The uninstaller (which an upgrade also runs) removes only the program's own files: the list the build wrote next to
; them (resources\program-files.txt, UTF-16LE, one path per line relative to the program folder, then "dir:" lines
; deepest first), then folders left empty. Anything else in the program folder stays, so data moved there in Settings
; (the data folder, the topics folder, or any part of them) survives an upgrade or an uninstall.
!ifdef BUILD_UNINSTALLER
  !include LogicLib.nsh

  !macro customRemoveFiles
    SetOutPath $TEMP
    ${If} ${FileExists} "$INSTDIR\resources\program-files.txt"
      FileOpen $R0 "$INSTDIR\resources\program-files.txt" r
      ${Do}
        ClearErrors
        FileReadUTF16LE $R0 $R1
        ${If} ${Errors}
          ${Break}
        ${EndIf}
        ; Strip the line end.
        ${Do}
          StrCpy $R2 $R1 1 -1
          ${If} $R2 == "$\n"
          ${OrIf} $R2 == "$\r"
            StrCpy $R1 $R1 -1
          ${Else}
            ${Break}
          ${EndIf}
        ${Loop}
        ${If} $R1 == ""
          ${Continue}
        ${EndIf}
        StrCpy $R2 $R1 4
        ${If} $R2 == "dir:"
          StrCpy $R1 $R1 "" 4
          RMDir "$INSTDIR\$R1"
        ${Else}
          Delete "$INSTDIR\$R1"
        ${EndIf}
      ${Loop}
      FileClose $R0
      Delete "$INSTDIR\resources\program-files.txt"
      ; The installer's own helper, not part of the build.
      Delete "$INSTDIR\resources\elevate.exe"
      RMDir "$INSTDIR\resources"
    ${EndIf}
    Delete "$INSTDIR\Uninstall Hostlet.exe"
    RMDir "$INSTDIR"
  !macroend
!endif

; The uninstaller is built from the same scripts with BUILD_UNINSTALLER defined; none of this belongs there.
!ifndef BUILD_UNINSTALLER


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

; If $R5 is a Hostlet-managed top-level name, copy the spelling found on disk to $R9. The list mirrors
; RESERVED_HOME_ENTRIES in src/core/home.ts; the installer rejects these names so a first run cannot mix them with user files.
Function hostletReservedHomeName
  StrCpy $R9 ""
  StrCmp /I $R5 "data" hostletReservedHomeNameFound
  StrCmp /I $R5 "backups" hostletReservedHomeNameFound
  StrCmp /I $R5 "uploads" hostletReservedHomeNameFound
  StrCmp /I $R5 "cache" hostletReservedHomeNameFound
  StrCmp /I $R5 "tmp" hostletReservedHomeNameFound
  StrCmp /I $R5 "cards" hostletReservedHomeNameFound
  StrCmp /I $R5 "settings.json" hostletReservedHomeNameFound
  StrCmp /I $R5 "members.json" hostletReservedHomeNameFound
  StrCmp /I $R5 "plugins.json" hostletReservedHomeNameFound
  StrCmp /I $R5 "plugin-members.json" hostletReservedHomeNameFound
  StrCmp /I $R5 "owner-avatar.json" hostletReservedHomeNameFound
  StrCmp /I $R5 "notes.jsonl" hostletReservedHomeNameFound
  StrCmp /I $R5 "member-icons" hostletReservedHomeNameFound
  StrCmp /I $R5 "plugins" hostletReservedHomeNameFound
  StrCmp /I $R5 "prompts" hostletReservedHomeNameFound
  StrCmp /I $R5 "secrets" hostletReservedHomeNameFound
  StrCmp /I $R5 "skills" hostletReservedHomeNameFound
  StrCmp /I $R5 "logs" hostletReservedHomeNameFound
  StrCmp /I $R5 "topics" hostletReservedHomeNameFound
  StrCmp /I $R5 "hostlet.db" hostletReservedHomeNameFound
  StrCmp /I $R5 "hostlet.db-wal" hostletReservedHomeNameFound
  StrCmp /I $R5 "hostlet.db-shm" hostletReservedHomeNameFound
  StrCmp /I $R5 "data.db" hostletReservedHomeNameFound
  StrCmp /I $R5 "data.db-wal" hostletReservedHomeNameFound
  StrCmp /I $R5 "data.db-shm" hostletReservedHomeNameFound
  Return
hostletReservedHomeNameFound:
  StrCpy $R9 $R5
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
    StrCpy $hostletProblem "The data folder cannot be inside the program folder ($R7); choose a folder of its own."
    Return
  ${EndIf}
  StrCpy $R1 $R7
  StrCpy $R2 $R8
  Call hostletWithin
  ${If} $R3 == 1
    StrCpy $hostletProblem "The program folder ($R7) cannot be inside the data folder."
    Return
  ${EndIf}
  ; The default folder is Hostlet's already, with what it holds when hostlet has run from a terminal.
  ${If} $R8 == "$PROFILE\.hostlet"
    Return
  ${EndIf}
  ; User files are allowed, but a reserved top-level name would be mixed with Hostlet's own data before the first start.
  ; Keep this list in sync with RESERVED_HOME_ENTRIES in src/core/home.ts.
  StrCpy $R6 ""
  FindFirst $R4 $R5 "$R8\*"
  ${DoWhile} $R5 != ""
    ${If} $R5 != "."
    ${AndIf} $R5 != ".."
      Call hostletReservedHomeName
      ${If} $R9 != ""
        ${If} $R6 == ""
          StrCpy $R6 $R9
        ${Else}
          StrCpy $R6 "$R6, $R9"
        ${EndIf}
      ${EndIf}
    ${EndIf}
    FindNext $R4 $R5
  ${Loop}
  FindClose $R4
  ${If} $R6 != ""
    StrCpy $hostletProblem "Choose a data folder without Hostlet-managed names: $R8 contains $R6."
  ${EndIf}
FunctionEnd

; An upgrade first runs the uninstaller recorded for the current install, on the folder it was installed in, whatever
; /D says. A build from before the file list (no resources\program-files.txt next to its uninstaller; only test builds
; were made that way) deletes that folder whole, data moved there included. Such an install is not upgraded and nothing
; is changed: the user moves any data out in Settings, uninstalls it, then installs this build.
; (Inlined in customInit below: UNINSTALL_REGISTRY_KEY is defined by electron-builder's own includes, after this file.)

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
  ; The uninstaller the upgrade would run, read the way electron-builder's uninstallOldVersion reads it.
  ReadRegStr $R0 HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ${If} $R0 == ""
      ReadRegStr $R0 HKCU "${UNINSTALL_REGISTRY_KEY_2}" "UninstallString"
    ${EndIf}
  !endif
  ; Its path is the quoted start of the command (template's GetInQuotes is not defined yet when customInit expands).
  StrCpy $R1 ""
  StrCpy $R3 $R0 1
  ${If} $R3 == '"'
    StrCpy $R4 1
    ${Do}
      StrCpy $R3 $R0 1 $R4
      ${If} $R3 == ""
      ${OrIf} $R3 == '"'
        ${Break}
      ${EndIf}
      IntOp $R4 $R4 + 1
    ${Loop}
    IntOp $R4 $R4 - 1
    StrCpy $R1 $R0 $R4 1
  ${EndIf}
  ${If} $R1 != ""
    ${If} ${FileExists} $R1
      ${GetParent} $R1 $R2
      ${IfNot} ${FileExists} "$R2\resources\program-files.txt"
        StrCpy $hostletProblem "An earlier test build of Hostlet is installed in $R2, and upgrading would run its uninstaller, which deletes that folder whole. If you moved any data into it, move it out in Settings -> Storage and restart Hostlet. Then uninstall that build (your data folder is kept) and run this installer again."
        ${If} ${Silent}
          Call hostletRefuseSilently
        ${Else}
          MessageBox MB_OK|MB_ICONSTOP $hostletProblem
          Quit
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ; The program folder (/D can point it anywhere) must be empty, an earlier Hostlet program folder (with its
  ; uninstaller), or the one recorded by the last install: an uninstall removes only the program's files, so data
  ; moved there stays, and installing again in the same place has to be allowed. Any other folder with files in it is
  ; someone else's.
  ReadRegStr $R2 HKCU "Software\Hostlet" "ProgramDir"
  StrCpy $R0 $INSTDIR
  !insertmacro hostletTrim
  ${IfNot} ${FileExists} "$R0\Uninstall Hostlet.exe"
  ${AndIf} $R0 != $R2
    FindFirst $R4 $R5 "$R0\*"
    ${DoWhile} $R5 != ""
      ${If} $R5 != "."
      ${AndIf} $R5 != ".."
        StrCpy $hostletProblem "The program folder ($R0) already holds other files; choose an empty folder."
        ${Break}
      ${EndIf}
      FindNext $R4 $R5
    ${Loop}
    FindClose $R4
    ${If} $hostletProblem != ""
      ${If} ${Silent}
        Call hostletRefuseSilently
      ${Else}
        MessageBox MB_OK|MB_ICONSTOP $hostletProblem
        Quit
      ${EndIf}
    ${EndIf}
  ${EndIf}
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
    StrCpy $hostletDataDir "$PROFILE\.hostlet"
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
  !define MUI_DIRECTORYPAGE_TEXT_TOP "Hostlet keeps its data in this folder. It can grow large; choose a folder on another drive if this one is short of space. Existing user files are kept, but Hostlet-managed names cannot be mixed in. The default is the folder hostlet uses from a terminal. You can move it later in Settings -> Storage."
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
  ; Builds up to v0.1.0-alpha.9 left a copy of the installer here, for updates Hostlet does not have.
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  ${GetParent} "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}" $R0
  RMDir $R0
  WriteRegStr HKCU "Software\Hostlet" "DataDir" $hostletDataDir
  ; Kept after an uninstall, like DataDir: installing again in the same place is allowed even with data left there.
  StrCpy $R0 $INSTDIR
  !insertmacro hostletTrim
  WriteRegStr HKCU "Software\Hostlet" "ProgramDir" $R0
!macroend

!endif
