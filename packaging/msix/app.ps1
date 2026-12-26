# Installs the package, opens, fills in and saves a PDF, updates the package and removes it.
. packaging\msix\common.ps1

Say '--- install'
Check 'the package installs' { InstallMsix app; [bool](Package) }
StartMsix
$info = Probe info
Check 'the app knows it is the Store version' { $info -match '"packaged":true' }
Check 'the updater is off' { $info -match '"updater":"[^"]*not found' }
Check 'Ghostscript is not installed from the app' { $info -match '"ghostscriptSource":"manual"' }
$settings = Probe settings "$evidence\settings.png"
Check 'the settings show no update controls' { $settings -match '"ghostscript":true' -and $settings -match '"updates":false' }
$null = Probe ghostscript "$evidence\ghostscript.png"
$null = Probe set
StopApp

Say '--- file associations'
foreach ($extension in '.pdf', '.p7m', '.lptk') { Check "$extension opens with the app" { [bool](Handlers $extension) } }
$pdf = "$env:PUBLIC\Documents\modulo.pdf"
Copy-Item modulo-test-campi.pdf $pdf -Force
$before = (Get-FileHash $pdf).Hash
[Shell]::OpenWith((Handlers '.pdf'), $pdf)
$form = Probe fill 'Mario Rossi'
Check 'the PDF opens with its form' { $form -match '"filled":true' }
Check 'the PDF is saved' { WaitFor { (Get-FileHash $pdf).Hash -ne $before } }
$null = Probe shot "$evidence\form.png"
StopApp
$fields = (& node packaging\msix\probe.mjs fields $pdf 2>&1 | Out-String).Trim(); Say $fields
Check 'the saved form has the values' { $fields -match 'Mario Rossi' }

Say '--- Ghostscript installed by the user'
Invoke-WebRequest https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/download/gs10081/gs10081w64.exe -OutFile out\gs.exe -UseBasicParsing
# Its setup has no silent mode: unpack it where it installs.
& 7z x -y '-oC:\Program Files\gs\gs10.08.1' out\gs.exe | Out-Null
StartMsix
$pdfa = Probe pdfa $pdf
Check 'the app finds it and writes a PDF/A' { $pdfa -match 'Program Files.*pdfaid:part' }
StopApp

Say '--- update'
Check 'the next version installs over this one' { $old = (Package).Version; InstallMsix next; Say "$old -> $((Package).Version)"; [version](Package).Version -gt [version]$old }
StartMsix
$kept = Probe get
Check 'the user data is still there' { $kept -match 'kept across updates' }
StopApp

Say '--- uninstall'
$folder = (Package).InstallLocation
Package | Remove-AppxPackage
Check 'the package is gone' { -not (Package) -and (WaitFor { -not (Test-Path "$folder\pdf-toolkit.exe") } 60) }
Check 'its data is gone' { -not (DataFolders) }
Check 'its file associations are gone' { -not (Handlers '.pdf') -and -not (Handlers '.lptk') }
Check 'the saved PDF is still there' { Test-Path $pdf }

Say '--- the same program outside the package, as on the website'
Start-Process stage\pdf-toolkit.exe
$info = Probe info
Check 'it keeps its updater and the Ghostscript install' { $info -match '"packaged":false' -and $info -notmatch '"updater":"[^"]*not found' -and $info -match '"ghostscriptSource":"artifex"' }
$settings = Probe settings "$evidence\settings-website.png"
Check 'its settings show the update controls' { $settings -match '"updates":true' }
StopApp
Finish
