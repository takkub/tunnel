; Included automatically by electron-builder (buildResources/installer.nsh).
;
; The silent auto-update installer used to pop up NSIS's "verifying installer: N%"
; window (a CRC pass over the ~125 MB payload) — a window appearing out of nowhere
; during an update the user did not watch. Turning the CRC pass off removes it.
; Integrity is not lost: electron-updater verifies the downloaded installer's
; sha512 (latest.yml) before it ever runs it.
!macro customHeader
  CRCCheck off
!macroend
