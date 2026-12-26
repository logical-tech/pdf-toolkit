; Up to 0.4.1 the package carried Ghostscript: an update must not leave its files behind.
!macro NSIS_HOOK_POSTINSTALL
  Delete "$INSTDIR\gs.exe"
  Delete "$INSTDIR\gsdll64.dll"
  Delete "$INSTDIR\msvcp140.dll"
  Delete "$INSTDIR\vcruntime140.dll"
  Delete "$INSTDIR\vcruntime140_1.dll"
!macroend
