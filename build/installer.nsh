; Uninstalling takes AnySync off the GORILLAGEAR Studio list. An update runs the old
; version's uninstaller too, and must leave it there.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    Delete "$LOCALAPPDATA\GorillaGear\Studio\apps\anysync.json"
    Delete "$LOCALAPPDATA\GorillaGear\Studio\running\anysync.json"
  ${endIf}
!macroend
