# The package next to the version downloaded from the website, installed before or after it.
param([ValidateSet('site-first', 'store-first')]$order)
. packaging\msix\common.ps1
$site = "$env:LOCALAPPDATA\PDF Toolkit"
function InstallSite {
  Invoke-WebRequest https://github.com/logical-tech/pdf-toolkit/releases/download/v1.0.0/PDF.Toolkit_1.0.0_x64-setup.exe -OutFile out\setup.exe -UseBasicParsing
  Start-Process out\setup.exe /S -Wait
  Check 'the website version installs' { Test-Path "$site\pdf-toolkit.exe" }
}
function StartSite { Start-Process "$site\pdf-toolkit.exe" }

if ($order -eq 'site-first') {
  InstallSite
  StartSite; $null = Probe set; StopApp
  InstallMsix app
  StartMsix; $seen = Probe get; StopApp
  Check 'the Store version finds the data of the website version' { $seen -match 'kept across updates' }
} else {
  InstallMsix app
  StartMsix; $null = Probe set; StopApp
  InstallSite
  StartSite; $seen = Probe get; StopApp
  Say "the website version finds the data of the Store version: $($seen -match 'kept across updates')"
}
Say 'data folders:'; Say (DataFolders)
Say 'Start menu:'; Say (Get-StartApps | Where-Object Name -like '*PDF Toolkit*' | Format-Table -AutoSize)

StartMsix; $null = Probe get; StartSite
Check 'both run at the same time' { WaitFor { @(Get-Process pdf-toolkit -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0).Count -eq 2 } }
StopApp

Start-Process "$site\uninstall.exe" /S -Wait
Check 'the website version uninstalls' { WaitFor { -not (Test-Path "$site\pdf-toolkit.exe") } }
StartMsix; $seen = Probe get; StopApp
Check 'the Store version still has its data' { $seen -match 'kept across updates' }
Check 'the Store version still opens PDFs' { [bool](Handlers '.pdf') }
Package | Remove-AppxPackage
Say 'data folders after removing both:'; Say (DataFolders)
Finish
