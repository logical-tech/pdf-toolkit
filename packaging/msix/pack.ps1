param([switch]$WithoutGhostscript)
# Lays out stage/ + icons + manifest and packs it. The unsigned package is what a Store submission would look like;
# a copy is signed with a certificate created here, only so this machine accepts it.
$ErrorActionPreference = 'Stop'
$kits = "${env:ProgramFiles(x86)}\Windows Kits\10\bin"
$sdk = Get-ChildItem $kits -Directory -Filter '10.*' | Where-Object { Test-Path "$($_.FullName)\x64\makeappx.exe" } | Sort-Object { [version]$_.Name } | Select-Object -Last 1
$bin = "$($sdk.FullName)\x64"
"Windows SDK: $($sdk.Name)"

New-Item -ItemType Directory -Force out\layout\icons, out\unsigned, out\signed, out\evidence | Out-Null
Copy-Item stage\* out\layout
if ($WithoutGhostscript) { Remove-Item out\layout\gs.exe, out\layout\gsdll64.dll, out\layout\GHOSTSCRIPT-COPYING.txt }
Copy-Item src-tauri\icons\StoreLogo.png, src-tauri\icons\Square150x150Logo.png, src-tauri\icons\Square44x44Logo.png out\layout\icons
Copy-Item packaging\msix\AppxManifest.xml out\layout

$msix = 'out\unsigned\pdf-toolkit-trial.msix'
& "$bin\makeappx.exe" pack /o /h SHA256 /d out\layout /p $msix
if ($LASTEXITCODE) { throw "makeappx failed: $LASTEXITCODE" }

$cert = New-SelfSignedCertificate -Type Custom -Subject 'CN=PDF Toolkit MSIX trial' -KeyUsage DigitalSignature -CertStoreLocation Cert:\CurrentUser\My -NotAfter (Get-Date).AddDays(1) -TextExtension '2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}'
$store = New-Object System.Security.Cryptography.X509Certificates.X509Store 'TrustedPeople', 'LocalMachine'
$store.Open('ReadWrite')
$store.Add((New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 (, $cert.RawData)))
$store.Close()
Copy-Item $msix out\signed
& "$bin\signtool.exe" sign /fd SHA256 /sha1 $cert.Thumbprint out\signed\pdf-toolkit-trial.msix
if ($LASTEXITCODE) { throw "signtool failed: $LASTEXITCODE" }
Get-ChildItem out\layout -Recurse -File | Select-Object Length, Name | Format-Table -AutoSize | Out-String
Get-FileHash $msix | Format-List | Out-String
