# Packs stage\ (see store.yml) for the Microsoft Store.
#   out\store   the package to upload to Partner Center. Unsigned: the Store signs it.
#   out\signed  the same package and a later version of it, signed with a certificate made here so that this machine accepts them.
$ErrorActionPreference = 'Stop'
$here = 'packaging\msix'
$sdk = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin" -Directory -Filter '10.*' | Where-Object { Test-Path "$($_.FullName)\x64\makepri.exe" } | Sort-Object { [version]$_.Name } | Select-Object -Last 1
$bin = "$($sdk.FullName)\x64"
function Run($tool) { & "$bin\$tool.exe" @args | Out-Host; if ($LASTEXITCODE) { throw "$tool failed: $LASTEXITCODE" } }

$identity = Get-Content "$here\identity.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$version = [version](Get-Content src-tauri\tauri.conf.json -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($version.Major -lt 1) { throw 'The Store wants a first version number above 0' }
if ($identity.publisher -match '^CN=[0-]+$') { '::warning::identity.json still has a placeholder publisher: the Store will refuse this package' }

# Nothing outside the package may be needed, and Ghostscript must not be in it.
$exe = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes("$PWD\stage\pdf-toolkit.exe"))
if ($exe -match '(VCRUNTIME140(_1)?|MSVCP140)\.dll\0') { throw 'pdf-toolkit.exe needs the Visual C++ runtime' }
if (Get-ChildItem stage -Recurse -Include 'gs*.exe', 'gsdll*') { throw 'Ghostscript is in the package' }

New-Item -ItemType Directory -Force out\resources\icons, out\layout, out\store, out\signed | Out-Null
Copy-Item stage\* out\layout -Recurse -Force
Copy-Item "$here\strings" out\resources -Recurse -Force

Add-Type -AssemblyName System.Drawing
$source = [Drawing.Image]::FromFile("$PWD\assets\icon.png")
$art = New-Object Drawing.Rectangle 100, 100, 824, 824 # without the margin that macOS icons have
function Icon($file, $width, $height, $size) {
  $bitmap = New-Object Drawing.Bitmap $width, $height
  $g = [Drawing.Graphics]::FromImage($bitmap)
  $g.InterpolationMode = 'HighQualityBicubic'; $g.PixelOffsetMode = 'HighQuality'
  $g.DrawImage($source, (New-Object Drawing.Rectangle ([int](($width - $size) / 2)), ([int](($height - $size) / 2)), $size, $size), $art, 'Pixel')
  $bitmap.Save("$PWD\out\resources\icons\$file.png"); $g.Dispose(); $bitmap.Dispose()
}
function Up($n) { [int][Math]::Floor($n + 0.5) }
foreach ($scale in 100, 125, 150, 200, 400) {
  $f = $scale / 100
  Icon "StoreLogo.scale-$scale" (Up (50 * $f)) (Up (50 * $f)) (Up (50 * $f))
  Icon "Square44x44Logo.scale-$scale" (Up (44 * $f)) (Up (44 * $f)) (Up (44 * $f))
  # Tiles leave room around the picture for the name.
  Icon "Square71x71Logo.scale-$scale" (Up (71 * $f)) (Up (71 * $f)) (Up (47 * $f))
  Icon "Square150x150Logo.scale-$scale" (Up (150 * $f)) (Up (150 * $f)) (Up (75 * $f))
  Icon "Wide310x150Logo.scale-$scale" (Up (310 * $f)) (Up (150 * $f)) (Up (75 * $f))
  Icon "Square310x310Logo.scale-$scale" (Up (310 * $f)) (Up (310 * $f)) (Up (155 * $f))
}
foreach ($size in 16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256) {
  foreach ($form in '', '_altform-unplated', '_altform-lightunplated') { Icon "Square44x44Logo.targetsize-$size$form" $size $size $size }
}
Copy-Item out\resources\icons out\layout -Recurse -Force

# By default makepri puts each language and scale in a file of its own, for packages split by resource.
Run makepri createconfig /cf out\priconfig.xml /dq en-US /pv 10.0.0 /o
$config = [xml](Get-Content out\priconfig.xml)
$packaging = $config.SelectSingleNode('//packaging')
if ($packaging) { [void]$packaging.ParentNode.RemoveChild($packaging) }
$config.Save("$PWD\out\priconfig.xml")

$cert = New-SelfSignedCertificate -Type Custom -Subject $identity.publisher -FriendlyName 'PDF Toolkit MSIX test' -KeyUsage DigitalSignature -CertStoreLocation Cert:\CurrentUser\My -NotAfter (Get-Date).AddDays(1) -TextExtension '2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}'
$trusted = New-Object Security.Cryptography.X509Certificates.X509Store 'TrustedPeople', 'LocalMachine'
$trusted.Open('ReadWrite'); $trusted.Add($cert); $trusted.Close()

function Pack($version, $msix) {
  $manifest = Get-Content "$here\AppxManifest.xml" -Raw -Encoding UTF8
  foreach ($p in $identity.PSObject.Properties) { $manifest = $manifest.Replace("{$($p.Name)}", [Security.SecurityElement]::Escape($p.Value)) }
  [IO.File]::WriteAllText("$PWD\out\layout\AppxManifest.xml", $manifest.Replace('{version}', $version))
  Run makepri new /pr out\resources /cf out\priconfig.xml /mn out\layout\AppxManifest.xml /of out\layout\resources.pri /o
  Run makeappx pack /o /h SHA256 /d out\layout /p $msix
}
$store = "out\store\PDF-Toolkit_${version}_x64.msix"
Pack "$version.0" $store
Copy-Item $store out\signed\app.msix
Pack "$($version.Major).$($version.Minor).$($version.Build + 1).0" out\signed\next.msix
Run signtool sign /fd SHA256 /sha1 $cert.Thumbprint out\signed\app.msix out\signed\next.msix
Get-FileHash $store | Format-List | Out-Host
