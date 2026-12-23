# CI only, on a disposable runner: hides the system's Visual C++ runtime, then runs Ghostscript from the installed EXE
# and from the unpacked MSI and prints where each DLL was loaded from.
param([Parameter(Mandatory)][string]$Bundle)
$ErrorActionPreference = 'Stop'
$runtime = 'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'
$work = Join-Path $env:RUNNER_TEMP 'gs-test'
New-Item -ItemType Directory -Force $work | Out-Null

function Invoke-Limited([string]$File, [string]$Arguments, [int]$Seconds) {
  $p = Start-Process $File $Arguments -PassThru
  if (-not $p.WaitForExit($Seconds * 1000)) { $p.Kill(); throw "$File did not finish in $Seconds seconds" }
  if ($p.ExitCode -ne 0) { throw "$File exited with $($p.ExitCode)" }
}

function Start-Ghostscript([string]$Exe, [string]$Arguments) {
  $info = [Diagnostics.ProcessStartInfo]::new($Exe, $Arguments)
  $info.UseShellExecute = $false
  $info.RedirectStandardInput = $true
  $info.WorkingDirectory = $work
  $info.Environment['PATH'] = "$env:SystemRoot\System32;$env:SystemRoot"
  [Diagnostics.Process]::Start($info)
}

$setup = (Get-ChildItem "$Bundle/nsis/*.exe").FullName
$msi = (Get-ChildItem "$Bundle/msi/*.msi").FullName
Invoke-Limited $setup "/S /D=$work\exe" 180
Invoke-Limited 'msiexec.exe' "/a `"$msi`" /qn TARGETDIR=`"$work\msi`"" 180

$official = (Get-FileHash src-tauri/binaries/gs-x86_64-pc-windows-msvc.exe).Hash
$hidden = @()
try {
  foreach ($dll in $runtime) {
    $path = "$env:SystemRoot\System32\$dll"
    if (Test-Path $path) {
      takeown /f $path /a | Out-Null
      icacls $path /grant '*S-1-5-32-544:F' | Out-Null
      Rename-Item $path "$dll.hidden"
      $hidden += $path
    }
  }
  Write-Host "Hidden from System32: $($hidden.Count) of $($runtime.Count)"

  # Control: without the package's DLLs Ghostscript must not start, or the test below would prove nothing.
  $bare = New-Item -ItemType Directory -Force "$work\bare"
  Copy-Item "$work\exe\gs.exe", "$work\exe\gsdll64.dll" $bare
  $p = Start-Ghostscript "$bare\gs.exe" '--version'
  if (-not $p.WaitForExit(15000)) { $p.Kill(); Write-Host 'Control: blocked at start without the runtime' }
  elseif ($p.ExitCode -eq 0) { throw 'Control failed: Ghostscript starts without the DLLs of the package' }
  else { Write-Host ('Control: exit code 0x{0:X8} without the runtime' -f $p.ExitCode) }

  foreach ($folder in "$work\exe", "$work\msi") {
    $gs = (Get-ChildItem $folder -Recurse -Filter gs.exe).FullName
    $home_ = Split-Path $gs
    Write-Host "== $gs"
    if ((Get-FileHash $gs).Hash -ne $official) { throw 'gs.exe differs from the official Artifex file' }
    $pdf = Join-Path $work "$(Split-Path $folder -Leaf).pdf"
    # Commands go through stdin, so the process stays alive while its modules are listed.
    $p = Start-Ghostscript $gs "-q -dNOPAUSE -sDEVICE=pdfwrite -sOutputFile=`"$pdf`""
    $p.StandardInput.WriteLine('/Helvetica findfont 24 scalefont setfont 72 720 moveto (PDF Toolkit) show showpage')
    $p.StandardInput.Flush()
    Start-Sleep 5
    $modules = (Get-Process -Id $p.Id).Modules | Where-Object ModuleName -In ($runtime + 'gsdll64.dll')
    $modules | ForEach-Object { Write-Host "  $($_.FileName) $($_.FileVersionInfo.FileVersion)" }
    $p.StandardInput.WriteLine('quit')
    if (-not $p.WaitForExit(60000)) { $p.Kill(); throw 'Ghostscript did not quit' }
    if ($p.ExitCode -ne 0) { throw "Ghostscript exited with $($p.ExitCode)" }
    $outside = $modules | Where-Object { (Split-Path $_.FileName) -ne $home_ }
    if ($modules.Count -ne 4 -or $outside) { throw 'Some DLLs were not loaded from the package' }
    foreach ($dll in $runtime) {
      $signature = Get-AuthenticodeSignature "$home_\$dll"
      if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { throw "$dll is not signed by Microsoft" }
    }

    $small = "$pdf.ebook.pdf"
    $p = Start-Ghostscript $gs "-q -dBATCH -dNOPAUSE -dSAFER -sDEVICE=pdfwrite -dPDFSETTINGS=/ebook -sOutputFile=`"$small`" `"$pdf`""
    if (-not $p.WaitForExit(60000)) { $p.Kill(); throw 'Compression did not finish' }
    foreach ($file in $pdf, $small) {
      if ((Get-Content $file -TotalCount 1) -notmatch '^%PDF-') { throw "$file is not a PDF" }
      Write-Host "  $(Split-Path $file -Leaf): $((Get-Item $file).Length) bytes, PDF"
    }
  }
}
finally {
  foreach ($path in $hidden) { Rename-Item "$path.hidden" (Split-Path $path -Leaf) }
}
