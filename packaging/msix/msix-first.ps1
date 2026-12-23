# The opposite order: the MSIX is installed first, then the published EXE, then the MSIX is removed.
$part = 'msix-first'
. packaging\msix\common.ps1

InstallMsix
StartMsix; $null = Probe set trial-msix 'written by the MSIX'; StopApp
Say 'data after the MSIX ran alone:'; Say (DataFolders)
InstallExe
Start-Process $exe
Say 'EXE sees:'; $null = Probe storage
$null = Probe set trial-exe 'written by the EXE'; StopApp
Say (DataFolders)
StartMsix
Say 'MSIX sees:'; $again = Probe storage; StopApp
Check 'the MSIX keeps its data after the EXE ran' { $again -match 'written by the MSIX' }
Get-AppxPackage $name | Remove-AppxPackage
Say 'data after removing the MSIX:'; Say (DataFolders)
Finish
