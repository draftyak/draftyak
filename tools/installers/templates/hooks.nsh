; Installs outside the app's data folder, and stops a running DraftYak before its files are
; replaced or removed.
;
; Tauri's NSIS template includes this file above its own defines, so ${PRODUCTNAME},
; ${MAINBINARYNAME} and the registry keys may only appear inside macros. It inserts the two
; NSIS_HOOK macros right before CheckIfAppIsRunning, and that right before the first file changes.

!include LogicLib.nsh

; The app's data folder: DEFAULT_DIRECTORY in the profile code of apps/app.
!define DRAFTYAK_DATA "$LOCALAPPDATA\draftyak"

; The hub may finish its work for 10 seconds. The whole stop may take this long.
!define DRAFTYAK_STOP_LIMIT_MS 30000
; Then files may still be in use for a moment: how often to look, and the pause in between.
!define DRAFTYAK_LOOKS 20
!define DRAFTYAK_LOOK_PAUSE_MS 500

; Leaves the installed program in $R0, or "" on a first install. The registry covers an earlier
; install in another folder or with another program name.
!macro DRAFTYAK_FIND_INSTALLED
  StrCpy $R0 "$INSTDIR\${MAINBINARYNAME}.exe"
  ${IfNot} ${FileExists} "$R0"
    ReadRegStr $1 SHCTX "${MANUPRODUCTKEY}" ""
    ReadRegStr $2 SHCTX "${UNINSTKEY}" "MainBinaryName"
    StrCpy $R0 "$1\$2"
    ${If} $1 == ""
    ${OrIf} $2 == ""
    ${OrIfNot} ${FileExists} "$R0"
      StrCpy $R0 ""
    ${EndIf}
  ${EndIf}
!macroend

; Runs the program in $R0 with --shutdown-hub and waits for it. Leaves 0 in $0 when it exited with
; 0, else the reason. A damaged program that Windows cannot start leaves 0 too, so that it can be
; repaired; the check for files in use still follows. The program is never ended from here.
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

!macro NSIS_HOOK_PREINSTALL
  ; Someone can still pick the data folder. The template has already created it by now.
  ${If} $INSTDIR == "${DRAFTYAK_DATA}"
    SetOutPath "$TEMP"
    RMDir "$INSTDIR"
    Abort "${PRODUCTNAME} keeps its data in $INSTDIR. Install it in another folder."
  ${EndIf}
  !insertmacro DRAFTYAK_FIND_INSTALLED
  ${If} $R0 != ""
    !insertmacro DRAFTYAK_STOP_HUB
    ${If} $0 != 0
      Abort "${PRODUCTNAME} did not stop ($0), so nothing was changed. Quit it or restart Windows, then run this installer again."
    ${EndIf}
  ${EndIf}
!macroend

; An install that cannot answer can still be removed: the check that follows gives up only when
; its files are in use.
!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $R0 "$INSTDIR\${MAINBINARYNAME}.exe"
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

; The template's own check ends a program that is still running. This one waits, then gives up.
!ifmacrondef CheckIfAppIsRunning
  !error "Tauri's template no longer has CheckIfAppIsRunning: read how it treats a running app now"
!endif
!macroundef CheckIfAppIsRunning
!macro CheckIfAppIsRunning executablePath productName
  StrCpy $2 ${DRAFTYAK_LOOKS}
  ${Do}
    !insertmacro DRAFTYAK_IN_USE "${executablePath}"
    ${If} $0 == 0
      !insertmacro DRAFTYAK_IN_USE "$INSTDIR\hub-runtime\node.exe"
    ${EndIf}
    ${If} $0 == 0
      ${ExitDo}
    ${EndIf}
    IntOp $2 $2 - 1
    ${If} $2 <= 0
      Abort "${productName} is still running, so nothing was changed. Quit it or restart Windows, then try again."
    ${EndIf}
    Sleep ${DRAFTYAK_LOOK_PAUSE_MS}
  ${Loop}
  ; The template only adds files, and the CLI refuses to run beside one that its version lacks.
  RMDir /r "$INSTDIR\hub-runtime"
!macroend
