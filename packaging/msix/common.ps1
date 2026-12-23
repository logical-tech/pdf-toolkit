# Shared by app.ps1 and coexistence.ps1. A failing check does not stop the others; Finish fails the step at the end.
$ErrorActionPreference = 'Continue'
$name = 'LogicalTech.PDFToolkit.Trial'
$evidence = "$PWD\out\evidence"
$log = "$evidence\$part.txt"
$failed = @()
function Say($text) { $line = ($text | Out-String).TrimEnd(); Write-Host $line; Add-Content $log $line -Encoding UTF8 }
function Check($label, [scriptblock]$test) {
  try { $ok = & $test } catch { $ok = $false; Say "  error: $_" }
  if ($ok) { Say "PASS  $label" } else { Say "FAIL  $label"; $script:failed += $label }
}
function Probe { $r = & node packaging\msix\probe.mjs @args 2>&1 | Out-String; Say "probe $($args[0]): $($r.Trim())"; $r }

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class Pkg {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetPackageFullName(IntPtr h, ref uint len, StringBuilder name);
  public static string Of(IntPtr h) { uint n = 512; var s = new StringBuilder(512); int e = GetPackageFullName(h, ref n, s); return e == 0 ? s.ToString() : "none (" + e + ")"; }
}
'@
function Screenshot($file) {
  $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  try { [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size); $bmp.Save("$evidence\$file") } catch { Say "screenshot failed: $_" }
}
function Processes {
  Get-CimInstance Win32_Process -Filter "Name='pdf-toolkit.exe' or Name='msedgewebview2.exe'" | Where-Object { $_.Name -eq 'pdf-toolkit.exe' -or $_.CommandLine -match 'browser_|embedded-browser-webview=1.*pdf-toolkit' } | ForEach-Object {
    $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
    if ($p) { [pscustomobject]@{ Id = $_.ProcessId; Name = $_.Name; Package = [Pkg]::Of($p.Handle); Path = $_.ExecutablePath; UserData = [regex]::Match($_.CommandLine, '--user-data-dir="?([^"]+?)"?( --|$)').Groups[1].Value } }
  }
}
function WaitFor([scriptblock]$condition, $seconds = 30) {
  for ($i = 0; $i -lt $seconds * 4; $i++) { if (& $condition) { return $true }; Start-Sleep -Milliseconds 250 }
  $false
}
function StopApp {
  # A normal close lets WebView2 write local storage to disk; the next start must not race its shutdown.
  $apps = @(Get-Process pdf-toolkit -ErrorAction SilentlyContinue)
  $apps | ForEach-Object { [void]$_.CloseMainWindow() }
  if (-not (WaitFor { -not (Get-Process pdf-toolkit -ErrorAction SilentlyContinue) } 10)) { Say 'the app did not close by itself, killed'; Get-Process pdf-toolkit | Stop-Process -Force }
  if (-not (WaitFor { -not (Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object CommandLine -match 'logicaltech') } 10)) { Say 'WebView2 processes still alive after the app closed' }
}
function DataFolders {
  Get-ChildItem $env:LOCALAPPDATA, "$env:LOCALAPPDATA\Packages" -Recurse -Depth 6 -Force -Directory -Filter it.logicaltech.pdftoolkit -ErrorAction SilentlyContinue | ForEach-Object {
    $files = Get-ChildItem $_.FullName -Recurse -File -Force -ErrorAction SilentlyContinue
    "$($_.FullName)  files=$($files.Count) bytes=$(($files | Measure-Object Length -Sum).Sum)"
  } | Select-Object -Unique
}
function InstallMsix { Add-AppxPackage out\signed\pdf-toolkit-trial.msix -ErrorAction Stop }
function InstallExe {
  Invoke-WebRequest https://github.com/logical-tech/pdf-toolkit/releases/download/v0.4.1/PDF.Toolkit_0.4.1_x64-setup.exe -OutFile out\setup.exe -UseBasicParsing
  Start-Process out\setup.exe /S -Wait
  $script:exe = "$env:LOCALAPPDATA\PDF Toolkit\pdf-toolkit.exe"
  Say "EXE installed: $(Test-Path $exe)"
}
function StartMsix { Start-Process "shell:AppsFolder\$((Get-AppxPackage $name).PackageFamilyName)!App" }

Say (Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, OSArchitecture | Format-List)
# Policy value read by WebView2 at startup; it opens the debugging port the probe uses.
$policy = 'HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
New-Item $policy -Force | Out-Null
Set-ItemProperty $policy 'pdf-toolkit.exe' '--remote-debugging-port=9222'
Invoke-WebRequest https://aka.ms/Microsoft.VCLibs.x64.14.00.Desktop.appx -OutFile out\vclibs.appx -UseBasicParsing
Add-AppxPackage out\vclibs.appx -ErrorAction Continue
& stage\gs.exe -q -dBATCH -dNOPAUSE -sDEVICE=pdfwrite "-sOutputFile=$PWD\out\sample.pdf" -c '/Helvetica 36 selectfont 72 700 moveto (Prova MSIX) show showpage'
Copy-Item out\sample.pdf "$env:PUBLIC\prova-associazione.pdf"


function Finish {
  Get-WinEvent -LogName Microsoft-Windows-AppXDeploymentServer/Operational -MaxEvents 60 -ErrorAction SilentlyContinue | Where-Object LevelDisplayName -in 'Error', 'Warning' | Format-List TimeCreated, Id, Message | Out-File "$evidence\$part-appx-events.txt"
  Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Level = 1, 2 } -MaxEvents 30 -ErrorAction SilentlyContinue | Format-List TimeCreated, ProviderName, Message | Out-File "$evidence\$part-application-errors.txt"
  if ($failed) { Say "FAILED: $($failed -join '; ')"; exit 1 }
  Say 'All required checks passed.'
}
