# Installs the MSIX and checks identity, Ghostscript, MCP, writes and file associations.
$part = 'app'
. packaging\msix\common.ps1

Say '--- 1. install and identity'
Check 'package installs' { InstallMsix; [bool](Get-AppxPackage $name) }
Say (Get-AppxPackage $name | Format-List Name, Version, Architecture, PackageFullName, InstallLocation, SignatureKind, Status, Dependencies)
StartMsix
$info = Probe info
Say (Processes | Format-List)
Check 'process runs with package identity' { (Processes | Where-Object { $_.Name -eq 'pdf-toolkit.exe' }).Package -like "$name*" }
Check 'app reports it is packaged' { $info -match '"packaged":true' }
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
[void](WaitFor { Test-Path "$env:PUBLIC\inside.txt" })
Say (Get-Content "$env:PUBLIC\inside.txt")
Say "from outside: LocalAppData file exists = $(Test-Path $env:LOCALAPPDATA\msix-write-test.txt); redirected copy = $((Get-ChildItem "$env:LOCALAPPDATA\Packages\$name*\LocalCache\Local\msix-write-test.txt" -ErrorAction SilentlyContinue).FullName); HKCU key visible = $(Test-Path HKCU:\Software\MsixWriteTest)"
Check 'install folder is read-only for the app' { -not (Test-Path "$((Get-AppxPackage $name).InstallLocation)\write-test.txt") }
StopApp

Say '--- 5. file associations'
foreach ($ext in '.pdf', '.p7m', '.lptk') { Say "$ext -> $((Get-Item "HKCU:\Software\Classes\$ext\OpenWithProgids" -ErrorAction SilentlyContinue).Property -join ', ')" }
Copy-Item "$env:PUBLIC\prova-associazione.pdf" "$env:PUBLIC\prova.pdf.p7m"
Start-Process "$env:PUBLIC\prova.pdf.p7m"
$null = Probe text
Say (Get-CimInstance Win32_Process -Filter "Name='pdf-toolkit.exe'" | Select-Object ProcessId, CommandLine | Format-List)
Check 'double click on an associated file starts the packaged app with its path' { (Get-CimInstance Win32_Process -Filter "Name='pdf-toolkit.exe'").CommandLine -match 'prova\.pdf\.p7m' }
$null = Probe shot "$evidence\window-file-association.png"
StopApp

Get-AppxPackage $name | Remove-AppxPackage
Say "data left after removing the MSIX: $(DataFolders)"
Finish
