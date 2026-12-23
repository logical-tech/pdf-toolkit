# Installs the MSIX, drives it, and records what happened in out/evidence. A failing check does not stop the others;
# the step fails at the end if any required check failed.
$ErrorActionPreference = 'Continue'
$name = 'LogicalTech.PDFToolkit.Trial'
$evidence = "$PWD\out\evidence"
$log = "$evidence\trial.txt"
$failed = @()
function Say($text) { ($text | Out-String).TrimEnd() | Tee-Object -Append $log }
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
function StopApp {
  # Local storage reaches the disk a few seconds after a write.
  Start-Sleep 8
  Get-Process pdf-toolkit -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }
  Start-Sleep 5
  Get-Process pdf-toolkit -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep 2
}
function DataFolders { Get-ChildItem $env:LOCALAPPDATA, "$env:LOCALAPPDATA\Packages\$name*\LocalCache\Local", "$env:APPDATA" -Directory -Filter 'it.logicaltech.pdftoolkit' -ErrorAction SilentlyContinue | ForEach-Object { $s = Get-ChildItem $_.FullName -Recurse -File -Force -ErrorAction SilentlyContinue; "$($_.FullName)  files=$($s.Count) bytes=$(($s | Measure-Object Length -Sum).Sum)" } }
function InstallMsix { Add-AppxPackage out\signed\pdf-toolkit-trial.msix -ErrorAction Stop }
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

Say '--- 1. install and identity'
Check 'package installs' { InstallMsix; [bool](Get-AppxPackage $name) }
Say (Get-AppxPackage $name | Format-List Name, Version, Architecture, PackageFullName, InstallLocation, SignatureKind, Status, Dependencies)
StartMsix
$info = Probe info
Say (Processes | Format-List)
Check 'process runs with package identity' { (Processes | Where-Object { $_.Name -eq 'pdf-toolkit.exe' }).Package -like "$name*" }
Check 'app reports it is packaged' { $info -match '"packaged":true' }
Start-Sleep 5
Screenshot 'desktop-msix.png'
$null = Probe shot "$evidence\window-msix.png"
$null = Probe text

Say '--- 2. bundled Ghostscript'
Check 'Ghostscript path is inside the package' { $info -match 'WindowsApps.*gs\.exe' }
$gs = Probe gs out\sample.pdf
Check 'PDF/A conversion runs in the package' { $gs -match 'GTS_PDFA1|"outputIntent":true' -and $gs -match '%PDF' }

Say '--- 3. MCP server'
$null = Probe mcp on
Check 'MCP answers from outside the package' {
  $h = @{ Authorization = 'Bearer trial-token-0123456789abcdef' }
  $r = Invoke-RestMethod http://127.0.0.1:47321/mcp -Method Post -Headers $h -ContentType application/json -Body '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
  Say "tools: $($r.result.tools.Count)"
  $d = Invoke-RestMethod http://127.0.0.1:47321/mcp -Method Post -Headers $h -ContentType application/json -Body '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_document","arguments":{}}}'
  Say ($d | ConvertTo-Json -Depth 8 -Compress)
  $r.result.tools.Count -gt 0
}

Say '--- 4. writes'
Say (DataFolders)
$inside = "$env:PUBLIC\inside.ps1"
@"
`$o = @()
try { Set-Content '$((Get-AppxPackage $name).InstallLocation)\write-test.txt' x -ErrorAction Stop; `$o += 'install folder: written' } catch { `$o += "install folder: `$(`$_.Exception.Message)" }
Set-Content "`$env:LOCALAPPDATA\msix-write-test.txt" x; `$o += "LocalAppData: seen by the package = `$(Test-Path `$env:LOCALAPPDATA\msix-write-test.txt)"
Set-Content "`$env:PUBLIC\msix-write-test.txt" x; `$o += 'Public: written'
New-Item HKCU:\Software\MsixWriteTest -Force | Out-Null; `$o += 'HKCU: written'
`$p = Start-Process '$((Get-AppxPackage $name).InstallLocation)\gs.exe' -PassThru -WindowStyle Hidden; Start-Sleep 3; `$o += `$p.Modules | Where-Object ModuleName -match 'vcruntime|msvcp|gsdll' | ForEach-Object { "gs module: `$(`$_.FileName)" }; Stop-Process `$p -Force
Set-Content '$env:PUBLIC\inside.txt' `$o
"@ | Set-Content $inside
Invoke-CommandInDesktopPackage -PackageFamilyName (Get-AppxPackage $name).PackageFamilyName -AppId App -Command powershell.exe -Args "-NoProfile -ExecutionPolicy Bypass -File $inside" -PreventBreakaway
Start-Sleep 15
Say (Get-Content "$env:PUBLIC\inside.txt")
Say "from outside: LocalAppData file exists = $(Test-Path $env:LOCALAPPDATA\msix-write-test.txt); redirected copy = $((Get-ChildItem "$env:LOCALAPPDATA\Packages\$name*\LocalCache\Local\msix-write-test.txt" -ErrorAction SilentlyContinue).FullName); HKCU key visible = $(Test-Path HKCU:\Software\MsixWriteTest)"
Check 'install folder is read-only for the app' { -not (Test-Path "$((Get-AppxPackage $name).InstallLocation)\write-test.txt") }
StopApp

Say '--- 5. file associations'
foreach ($ext in '.pdf', '.p7m', '.lptk') { Say "$ext -> $((Get-Item "HKCU:\Software\Classes\$ext\OpenWithProgids" -ErrorAction SilentlyContinue).Property -join ', ')" }
$progId = (Get-Item HKCU:\Software\Classes\.pdf\OpenWithProgids).Property | Where-Object { $_ -like 'AppX*' } | Select-Object -First 1
Copy-Item "$env:PUBLIC\prova-associazione.pdf" "$env:PUBLIC\prova.pdf.p7m"
Start-Process "$env:PUBLIC\prova.pdf.p7m"
Start-Sleep 12
Say (Get-CimInstance Win32_Process -Filter "Name='pdf-toolkit.exe'" | Select-Object ProcessId, CommandLine | Format-List)
Check 'double click on an associated file starts the packaged app with its path' { (Get-CimInstance Win32_Process -Filter "Name='pdf-toolkit.exe'").CommandLine -match 'prova\.pdf\.p7m' }
$null = Probe text
$null = Probe shot "$evidence\window-file-association.png"
StopApp

Say '--- 6. living next to the published EXE (v0.4.1)'
Get-AppxPackage $name | Remove-AppxPackage
Say "data left after removing the MSIX: $(DataFolders)"
Remove-Item "$env:LOCALAPPDATA\it.logicaltech.pdftoolkit" -Recurse -Force -ErrorAction SilentlyContinue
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
StartMsix; Start-Sleep 8; Start-Process $exe; Start-Sleep 12
Say 'both running:'; Say (Processes | Format-List)
Say "pdf handlers: $((Get-Item HKCU:\Software\Classes\.pdf\OpenWithProgids).Property -join ', ')"
Screenshot 'desktop-both.png'
Say (Get-StartApps | Where-Object Name -like '*PDF Toolkit*' | Format-List)
StopApp
Get-AppxPackage $name | Remove-AppxPackage
Start-Process $exe
Say 'EXE after the MSIX is removed:'; $null = Probe storage
StopApp

Get-WinEvent -LogName Microsoft-Windows-AppXDeploymentServer/Operational -MaxEvents 60 -ErrorAction SilentlyContinue | Where-Object LevelDisplayName -in 'Error', 'Warning' | Format-List TimeCreated, Id, Message | Out-File "$evidence\appx-events.txt"
Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Level = 1, 2 } -MaxEvents 30 -ErrorAction SilentlyContinue | Format-List TimeCreated, ProviderName, Message | Out-File "$evidence\application-errors.txt"
if ($failed) { Say "FAILED: $($failed -join '; ')"; exit 1 }
Say 'All required checks passed.'
