; Custom NSIS hooks for LocalDrop per-machine Windows installer.
; Rule names intentionally match src/main/firewall.ts so the app detects
; them immediately as allowed on Private and Public network profiles.

!macro customInstall
  DetailPrint "Adding Windows Firewall rules for localdrop (UDP 45454, TCP 45455)..."
  nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="localdrop LAN Discovery (UDP 45454)"'
  nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="localdrop LAN Discovery (UDP 45454)" dir=in action=allow protocol=UDP localport=45454 profile=private,public'
  nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="localdrop File Transfer (TCP 45455)"'
  nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="localdrop File Transfer (TCP 45455)" dir=in action=allow protocol=TCP localport=45455 profile=private,public'
!macroend

!macro customUnInstall
  DetailPrint "Removing Windows Firewall rules for localdrop (UDP 45454, TCP 45455)..."
  nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="localdrop LAN Discovery (UDP 45454)"'
  nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="localdrop File Transfer (TCP 45455)"'
!macroend
