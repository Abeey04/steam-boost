; Steam Boost's additions to electron-builder's NSIS installer (electron-builder.yml, nsis.include).

; Uninstalling takes Steam Boost's line out of the hosts file, as Undo setup does in the app, so
; Steam isn't left looking for a cache that's gone. The app does it itself (src/main/index.ts,
; --remove-hosts-line): it asks for administrator rights only if the line is there, and never
; fails the uninstall. Not when an update runs the old version's uninstaller: the line stays for
; the new version.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --remove-hosts-line'
    ; What the person's own profile keeps, and nothing else removes: the updater's cache, where the
    ; installer leaves a copy of itself (about 115 MB, for updates that download only what
    ; changed), and, when the app is installed for everyone, a Start menu shortcut Electron adds to
    ; the profile for its notifications. Everyone's folders are the ones in use then.
    ${if} $installMode == "all"
      SetShellVarContext current
      RMDir /r "$LOCALAPPDATA\steam-boost-updater"
      Delete "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
      SetShellVarContext all
    ${else}
      RMDir /r "$LOCALAPPDATA\steam-boost-updater"
    ${endif}
  ${endIf}
!macroend
