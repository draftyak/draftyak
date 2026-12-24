; Installs outside the app's data folder, and stops a running DraftYak before its files are
; replaced or removed.
;
; Tauri's NSIS template includes this file above its own defines, so ${PRODUCTNAME},
; ${MAINBINARYNAME} and the registry keys may only appear inside macros. It inserts the two
; NSIS_HOOK macros right before CheckIfAppIsRunning, and that right before the first file changes.

!include LogicLib.nsh

; The app's data folder: DEFAULT_DIRECTORY in the profile code of apps/app.
!define DRAFTYAK_DATA "$LOCALAPPDATA\draftyak"
; Every hub keeps this file open while it uses that folder, wherever the hub itself is installed.
!define DRAFTYAK_HUB_LOCK "${DRAFTYAK_DATA}\run\hub.lock"

; The hub may finish its work for 10 seconds. The whole stop may take this long.
!define DRAFTYAK_STOP_LIMIT_MS 30000
; Then files may still be in use for a moment: how often to look, and the pause in between.
!define DRAFTYAK_LOOKS 20
!define DRAFTYAK_LOOK_PAUSE_MS 500

; Leaves the installed program in $R0, or "" on a first install. The registry covers an earlier
; install in another folder or with another program name: its folder stays in $R2 and its program in
; $R3, for the check for files in use. Whichever of the two is not there, this install's stands in.
!macro DRAFTYAK_FIND_INSTALLED
  ReadRegStr $R2 SHCTX "${MANUPRODUCTKEY}" ""
  ${If} $R2 == ""
    StrCpy $R2 $INSTDIR
  ${EndIf}
  ReadRegStr $R3 SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $R3 == ""
    StrCpy $R3 "${MAINBINARYNAME}.exe"
  ${EndIf}
  StrCpy $R3 "$R2\$R3"
  StrCpy $R0 "$INSTDIR\${MAINBINARYNAME}.exe"
  ${IfNot} ${FileExists} "$R0"
    StrCpy $R0 $R3
    ${IfNot} ${FileExists} "$R0"
      StrCpy $R0 ""
    ${EndIf}
  ${EndIf}
!macroend

; Runs the program in $R0 with --shutdown-hub and waits for it. One that does not start or that
; fails can still be repaired or removed: only the check for files in use, which follows, gives up.
; No program is ended from here, so that check finds one that never answers on every try, until a
; person ends it and removes its file.
!macro DRAFTYAK_STOP_HUB
  DetailPrint "Stopping ${PRODUCTNAME}"
  StrCpy $0 0
  StrCpy $R1 '"$R0" --shutdown-hub'
  ; STARTUPINFO, then PROCESS_INFORMATION
  System::Call '*(i 68, p 0, p 0, p 0, i 0, i 0, i 0, i 0, i 0, i 0, i 0, i 0, i 0, p 0, p 0, p 0, p 0) p .r1'
  System::Call '*(p 0, p 0, i 0, i 0) p .r2'
  System::Call 'kernel32::CreateProcess(t R0, t R1, p 0, p 0, i 0, i 0, p 0, p 0, p r1, p r2) i .r3'
  ${If} $3 != 0
    System::Call '*$2(p .r4, p .r5)'
    StrCpy $0 "no answer in time"
    System::Call 'kernel32::WaitForSingleObject(p r4, i ${DRAFTYAK_STOP_LIMIT_MS}) i .r3'
    ${If} $3 == 0
      System::Call 'kernel32::GetExitCodeProcess(p r4, *i .r0) i .r3'
      ${If} $3 == 0
        StrCpy $0 "no exit code"
      ${ElseIf} $0 != 0
        StrCpy $0 "exit code $0"
      ${EndIf}
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r4)'
    System::Call 'kernel32::CloseHandle(p r5)'
  ${EndIf}
  System::Free $1
  System::Free $2
  ${If} $0 != 0
    DetailPrint "${PRODUCTNAME} did not answer ($0)"
  ${EndIf}
!macroend

; Leaves 1 in $0 when the file exists and cannot be opened for writing, else 0.
!macro DRAFTYAK_IN_USE file
  StrCpy $0 0
  ${If} ${FileExists} "${file}"
    ClearErrors
    FileOpen $1 "${file}" a
    ${If} ${Errors}
      StrCpy $0 1
    ${Else}
      FileClose $1
    ${EndIf}
  ${EndIf}
!macroend

; Gives the old runtime folder another name, which fails while any program uses a file in it.
; Leaves 1 in $0 when it failed, with every file still in place, else 0.
!macro DRAFTYAK_SET_RUNTIME_ASIDE
  StrCpy $0 0
  ${If} ${FileExists} "$INSTDIR\hub-runtime\*.*"
    ; An install that was cut short leaves one.
    RMDir /r "$INSTDIR\hub-runtime.old"
    ClearErrors
    Rename "$INSTDIR\hub-runtime" "$INSTDIR\hub-runtime.old"
    ${If} ${Errors}
      StrCpy $0 1
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Someone can still pick the data folder. The template has already created it by now.
  ${If} $INSTDIR == "${DRAFTYAK_DATA}"
    SetOutPath "$TEMP"
    RMDir "$INSTDIR"
    Abort "${PRODUCTNAME} keeps its data in $INSTDIR. Install it in another folder."
  ${EndIf}
  !insertmacro DRAFTYAK_FIND_INSTALLED
  StrCpy $R4 "${DRAFTYAK_HUB_LOCK}"
  ${If} $R0 != ""
    !insertmacro DRAFTYAK_STOP_HUB
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $R0 "$INSTDIR\${MAINBINARYNAME}.exe"
  ; The data and the files in other folders stay, so nobody has to stop using them.
  StrCpy $R2 $INSTDIR
  StrCpy $R3 $R0
  StrCpy $R4 ""
  ${If} ${FileExists} "$R0"
    !insertmacro DRAFTYAK_STOP_HUB
  ${EndIf}
!macroend

; The template's default, $LOCALAPPDATA\${PRODUCTNAME}, is the data folder: Windows ignores letter
; case. Its .onInit keeps a folder that is chosen here. The first lines are all that the template's
; own macro does for a per-user x64 installer.
!ifmacrondef SetContext
  !error "Tauri's template no longer has SetContext: read where it chooses the install folder now"
!endif
!macroundef SetContext
!macro SetContext
  SetShellVarContext current
  ${If} ${RunningX64}
    SetRegView 64
  ${EndIf}
  ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
    ReadRegStr $INSTDIR SHCTX "${MANUPRODUCTKEY}" ""
    ${If} $INSTDIR == ""
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCTNAME}"
    ${EndIf}
  ${EndIf}
!macroend

; The template's own check ends a program that is still running. This one waits, then gives up
; before the first file changes, and says what is in use. It looks at the earlier install in $R2 and
; $R3 too, and at the lock in $R4 for a hub from a folder that the registry does not name: it would
; go on using the same data.
!ifmacrondef CheckIfAppIsRunning
  !error "Tauri's template no longer has CheckIfAppIsRunning: read how it treats a running app now"
!endif
!macroundef CheckIfAppIsRunning
!macro CheckIfAppIsRunning executablePath productName
  StrCpy $2 ${DRAFTYAK_LOOKS}
  ${Do}
    StrCpy $4 "${executablePath}"
    !insertmacro DRAFTYAK_IN_USE "$4"
    ${If} $0 == 0
      StrCpy $4 $R3
      !insertmacro DRAFTYAK_IN_USE "$4"
    ${EndIf}
    StrCpy $3 "${productName} is still running. Quit it or restart Windows, then try again. If that does not help, end it in Task Manager, remove $4 and try again."
    ${If} $0 == 0
      StrCpy $3 "The Node inside ${productName} is in use, for example by a draftyak command in a terminal. End that or restart Windows, then try again. ${productName} is closed now: open it again if you need it before."
      !insertmacro DRAFTYAK_IN_USE "$INSTDIR\hub-runtime\node.exe"
    ${EndIf}
    ${If} $0 == 0
      !insertmacro DRAFTYAK_IN_USE "$R2\hub-runtime\node.exe"
    ${EndIf}
    ${If} $0 == 0
      StrCpy $3 "Another copy of ${productName} is still running and uses the data in ${DRAFTYAK_DATA}. Quit it or restart Windows, then try again."
      !insertmacro DRAFTYAK_IN_USE "$R4"
    ${EndIf}
    ${If} $0 == 0
      StrCpy $3 "Another program uses $INSTDIR\hub-runtime or a file in it. End that program or restart Windows, then try again. ${productName} is closed now: open it again if you need it before."
      !insertmacro DRAFTYAK_SET_RUNTIME_ASIDE
    ${EndIf}
    ${If} $0 == 0
      ${ExitDo}
    ${EndIf}
    IntOp $2 $2 - 1
    ${If} $2 <= 0
      Abort "No file was replaced or removed. $3"
    ${EndIf}
    Sleep ${DRAFTYAK_LOOK_PAUSE_MS}
  ${Loop}
  ; The template only adds files. Beside a file that this version lacks, the CLI refuses to run and
  ; the hub installs no plugin.
  RMDir /r "$INSTDIR\hub-runtime.old"
!macroend
