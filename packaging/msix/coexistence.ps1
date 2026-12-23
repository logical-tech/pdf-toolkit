# Puts the MSIX next to the published EXE and follows a value each one stores.
$part = 'coexistence'
. packaging\msix\common.ps1

Say '--- living next to the published EXE (v0.4.1)'
InstallExe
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
Check 'the MSIX finds the data of the EXE' { $seen -match 'written by the EXE' }
Check 'the EXE keeps its data after the MSIX ran' { $after -match 'written by the EXE' }
Say "the EXE also sees what the MSIX wrote: $($after -match 'written by the MSIX')"
StartMsix; $null = Probe storage; Start-Process $exe; [void](WaitFor { @(Get-Process pdf-toolkit | Where-Object MainWindowHandle -ne 0).Count -eq 2 })
$pages = { @((Invoke-RestMethod http://127.0.0.1:9222/json) | ForEach-Object { $_ } | Where-Object { $_.type -eq 'page' -and $_.url -like 'http://tauri.localhost*' }).Count }
Check 'both windows load their page at the same time' { WaitFor { (& $pages) -eq 2 } }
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
