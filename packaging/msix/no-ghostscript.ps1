# A package without Ghostscript: the app must work without it and pick up a copy the user installed.
$part = 'no-ghostscript'
. packaging\msix\common.ps1

InstallMsix
StartMsix
$without = Probe info
Check 'app starts without Ghostscript and says so' { $without -match '"ghostscript":null' }
StopApp
Invoke-WebRequest https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/download/gs10080/gs10080w64.exe -OutFile out\gs-setup.exe -UseBasicParsing
if ((Get-FileHash out\gs-setup.exe).Hash -ne '52a91b8bf09298788d7a57b9206127026c23eacd75405f0a131e26dc381dce50') { throw 'unexpected Ghostscript installer' }
# Its silent installer hangs on the runners, so unpack it where it would install.
& 7z x -y '-oC:\Program Files\gs\gs10.08.0' out\gs-setup.exe | Out-Null
StartMsix
$with = Probe info
Check 'app finds the installed Ghostscript' { $with -match 'Program Files.*gswin64c\.exe' -and $with -notmatch 'WindowsApps.*gswin64c' }
$gs = Probe gs out\sample.pdf
Check 'PDF/A conversion runs with the installed Ghostscript' { $gs -match 'pdfaid:part' }
StopApp
Finish
