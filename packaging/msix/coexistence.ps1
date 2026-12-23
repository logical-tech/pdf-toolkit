# Puts the MSIX next to the published EXE and follows a value each one stores.
$part = 'coexistence'
. packaging\msix\common.ps1

Say '--- living next to the published EXE (v0.4.1)'
Invoke-WebRequest https://github.com/logical-tech/pdf-toolkit/releases/download/v0.4.1/PDF.Toolkit_0.4.1_x64-setup.exe -OutFile out\setup.exe -UseBasicParsing
Start-Process out\setup.exe /S -Wait
$exe = "$env:LOCALAPPDATA\PDF Toolkit\pdf-toolkit.exe"
Say "EXE installed: $(Test-Path $exe)"
Start-Process $exe; $null = Probe set trial-exe 'written by the EXE'; StopApp
Say (DataFolders)
InstallMsix
StartMsix
Say 'MSIX sees:'; $seen = Probe storage
$null = Probe set trial-msix 'written by the MSIX'
Say (Processes | Format-List)
Say (DataFolders); StopApp
Start-Process $exe
Say 'EXE sees after the MSIX ran:'; $after = Probe storage
Say (Processes | Format-List)
StopApp
Say "MSIX finds the EXE data: $($seen -match 'written by the EXE'); EXE keeps its data: $($after -match 'written by the EXE'); EXE sees the MSIX data: $($after -match 'written by the MSIX')"
StartMsix; $null = Probe storage; Start-Process $exe; [void](WaitFor { @(Get-Process pdf-toolkit | Where-Object MainWindowHandle -ne 0).Count -eq 2 })
Say 'both running:'; Say (Processes | Format-List)
Say "pdf handlers: $((Get-Item HKCU:\Software\Classes\.pdf\OpenWithProgids).Property -join ', ')"
Screenshot 'desktop-both.png'
Say (Get-StartApps | Where-Object Name -like '*PDF Toolkit*' | Format-List)
StopApp
Get-AppxPackage $name | Remove-AppxPackage
Start-Process $exe
Say 'EXE after the MSIX is removed:'; $null = Probe storage
StopApp
Finish
