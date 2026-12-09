; Register Open With entries without changing the user's default Markdown application.
!include "${BUILD_RESOURCES_DIR}\refresh-icons.nsh"

!macro TimberMarkdownExtension EXT
  WriteRegStr SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "Timber.Markdown" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" ".${EXT}" ""
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "Software\Classes\Timber.Markdown" "" "Markdown document"
  ${If} ${FileExists} "${TIMBER_APP_ICON}"
    WriteRegStr SHELL_CONTEXT "Software\Classes\Timber.Markdown\DefaultIcon" "" '"${TIMBER_APP_ICON}",0'
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayIcon" '"${TIMBER_APP_ICON}",0'
  ${Else}
    WriteRegStr SHELL_CONTEXT "Software\Classes\Timber.Markdown\DefaultIcon" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  ${EndIf}
  WriteRegStr SHELL_CONTEXT "Software\Classes\Timber.Markdown\shell\open" "" "Open with Timber"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Timber.Markdown\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}" "FriendlyAppName" "Timber"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  !insertmacro TimberMarkdownExtension "md"
  !insertmacro TimberMarkdownExtension "markdown"
  !insertmacro TimberMarkdownExtension "mdown"
  !insertmacro TimberMarkdownExtension "mkd"

  ${If} ${FileExists} "${TIMBER_APP_ICON}"
    Push "$newStartMenuLink"
    Call TimberRefreshShortcutIcon
    !insertmacro TimberRefreshIconDirectory "$DESKTOP"
    ${If} $installMode == "all"
      SetShellVarContext current
      !insertmacro TimberRefreshIconDirectory "$DESKTOP"
    ${EndIf}
    !insertmacro TimberRefreshIconDirectory "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
    System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x2005, w "${TIMBER_APP_ICON}", p 0)'
  ${EndIf}
  System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x2005, w "$INSTDIR\${APP_EXECUTABLE_FILENAME}", p 0)'
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro TimberRemoveMarkdownExtension EXT
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "Timber.Markdown"
  DeleteRegKey /ifempty SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids"
!macroend

!macro customUnInstall
  !insertmacro TimberRemoveMarkdownExtension "md"
  !insertmacro TimberRemoveMarkdownExtension "markdown"
  !insertmacro TimberRemoveMarkdownExtension "mdown"
  !insertmacro TimberRemoveMarkdownExtension "mkd"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Timber.Markdown"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
