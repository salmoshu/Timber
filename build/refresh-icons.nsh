; A new icon gets a new Shell cache key even when an upgrade keeps shortcuts.
!include LogicLib.nsh
!include "${BUILD_RESOURCES_DIR}\.generated\app-icon.nsh"
!define TIMBER_APP_ICON "$INSTDIR\resources\icons\${TIMBER_APP_ICON_NAME}"

!ifndef BUILD_UNINSTALLER
; Preserve the shortcut's target, arguments, AppUserModelID and pin.
Function TimberRefreshShortcutIcon
  Exch $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  StrCpy $R1 0
  StrCpy $R3 0
  StrCpy $R6 -1
  StrCpy $R7 0

  System::Call 'kernel32::GetFileAttributesW(w R0) i .R2'
  ${If} $R2 == -1
    Goto timberIconDone
  ${EndIf}
  ; Skip directories and reparse points.
  IntOp $R2 $R2 & 0x410
  ${If} $R2 <> 0
    Goto timberIconDone
  ${EndIf}

  System::Call 'ole32::CoInitializeEx(p 0, i 2) i .R6'
  ; CLSID_ShellLink / IID_IShellLinkW / IID_IPersistFile
  System::Call 'ole32::CoCreateInstance(g "{00021401-0000-0000-C000-000000000046}", p 0, i 1, g "{000214F9-0000-0000-C000-000000000046}", *p .R1) i .R2'
  ${If} $R2 < 0
    Goto timberIconDone
  ${EndIf}
  System::Call '$R1->0(g "{0000010B-0000-0000-C000-000000000046}", *p .R3) i .R2'
  ${If} $R2 < 0
    Goto timberIconDone
  ${EndIf}
  ; IPersistFile::Load / IShellLinkW::GetPath (SLGP_RAWPATH).
  System::Call '$R3->5(w R0, i 2) i .R2'
  ${If} $R2 < 0
    Goto timberIconDone
  ${EndIf}
  System::Call '$R1->3(w .R4, i ${NSIS_MAX_STRLEN}, p 0, i 4) i .R2'
  ${If} $R2 <> 0
    Goto timberIconDone
  ${EndIf}
  ExpandEnvStrings $R4 "$R4"
  System::Call 'shlwapi::PathIsRelativeW(w R4) i .R2'
  ${If} $R2 <> 0
    Goto timberIconDone
  ${EndIf}
  GetFullPathName $R4 "$R4"
  ; PRODUCT_FILENAME is available when the custom include is first parsed.
  GetFullPathName $R5 "$INSTDIR\${PRODUCT_FILENAME}.exe"
  StrCmp $R4 $R5 0 timberIconDone

  ; IShellLinkW::GetIconLocation / SetIconLocation / IPersistFile::Save.
  System::Call '$R1->16(w .R4, i ${NSIS_MAX_STRLEN}, *i .R5) i .R2'
  ${If} $R2 == 0
  ${AndIf} $R4 == "${TIMBER_APP_ICON}"
  ${AndIf} $R5 == 0
    Goto timberIconDone
  ${EndIf}
  System::Call '$R1->17(w "${TIMBER_APP_ICON}", i 0) i .R2'
  ${If} $R2 < 0
    Goto timberIconDone
  ${EndIf}
  System::Call '$R3->6(w R0, i 1) i .R2'
  ${If} $R2 >= 0
    StrCpy $R7 1
  ${EndIf}

  timberIconDone:
  ${If} $R3 <> 0
    System::Call '$R3->2()'
  ${EndIf}
  ${If} $R1 <> 0
    System::Call '$R1->2()'
  ${EndIf}
  ${If} $R6 >= 0
    System::Call 'ole32::CoUninitialize()'
  ${EndIf}
  ${If} $R7 == 1
    ; SHCNE_UPDATEITEM, SHCNF_PATHW | SHCNF_FLUSHNOWAIT
    System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x2005, w R0, p 0)'
  ${EndIf}
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; Never create a shortcut the user removed or change a different application's.
!macro TimberRefreshIconDirectory DIRECTORY
  Push $0
  Push $1
  ClearErrors
  FindFirst $0 $1 "${DIRECTORY}\*.lnk"
  ${IfNot} ${Errors}
    ${Do}
      Push "${DIRECTORY}\$1"
      Call TimberRefreshShortcutIcon
      ClearErrors
      FindNext $0 $1
    ${LoopUntil} ${Errors}
    FindClose $0
  ${EndIf}
  Pop $1
  Pop $0
  ClearErrors
!macroend
!endif
