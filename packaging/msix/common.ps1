# Shared by the tests. A failing check does not stop the others; Finish fails the step at the end.
$ErrorActionPreference = 'Continue'
$name = (Get-Content packaging\msix\identity.json -Raw | ConvertFrom-Json).name
$evidence = "$PWD\out\evidence"
New-Item -ItemType Directory -Force $evidence | Out-Null
$failed = @()
function Say($text) { $line = ($text | Out-String).Trim(); Write-Host $line; Add-Content "$evidence\log.txt" $line -Encoding UTF8 }
function Check($label, [scriptblock]$test) {
  try { $ok = & $test } catch { $ok = $false; Say "  error: $_" }
  if ($ok) { Say "PASS  $label" } else { Say "FAIL  $label"; $script:failed += $label }
}
function Finish { if ($failed) { Say "FAILED: $($failed -join '; ')"; exit 1 }; Say 'All checks passed.' }
function WaitFor([scriptblock]$condition, $seconds = 30) {
  for ($i = 0; $i -lt $seconds * 4; $i++) { if (& $condition) { return $true }; Start-Sleep -Milliseconds 250 }
  $false
}
# Runs a command of probe.mjs in the app's window and returns what it prints.
function Probe { $r = (& node packaging\msix\probe.mjs @args 2>&1 | Out-String).Trim(); Say "probe $($args[0]): $r"; $r }

Add-Type @'
using System; using System.ComponentModel; using System.Runtime.InteropServices;
public static class Shell {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Execute { public int size; public uint mask; public IntPtr window; public string verb, file, parameters, directory; public int show; public IntPtr instance, ids; public string type; public IntPtr key; public uint hotKey; public IntPtr icon, process; }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ShellExecuteExW(ref Execute info);
  // Opens a file with one of the programs in its "Open with" list, whatever the default is.
  public static void OpenWith(string type, string file) {
    var info = new Execute { mask = 0x501, file = file, show = 1, type = type }; // class name, no error window, wait for the launch
    info.size = Marshal.SizeOf(info);
    if (!ShellExecuteExW(ref info)) throw new Win32Exception();
  }
}
'@
function Package { Get-AppxPackage $name }
function InstallMsix($file) { Add-AppxPackage "out\signed\$file.msix" -ErrorAction Stop }
function StartMsix { Start-Process "shell:AppsFolder\$((Package).PackageFamilyName)!App" }
function StopApp {
  # A normal close lets WebView2 write its data to disk; the next start must not race its shutdown.
  Get-Process pdf-toolkit -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }
  if (-not (WaitFor { -not (Get-Process pdf-toolkit -ErrorAction SilentlyContinue) } 10)) { Say 'the app did not close by itself, stopped'; Get-Process pdf-toolkit | Stop-Process -Force }
  if (-not (WaitFor { -not (Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object CommandLine -match 'logicaltech') } 15)) { Say 'WebView2 is still running after the app closed' }
}
function DataFolders { Get-ChildItem $env:LOCALAPPDATA, "$env:LOCALAPPDATA\Packages" -Recurse -Depth 6 -Force -Directory -Filter it.logicaltech.pdftoolkit -ErrorAction SilentlyContinue | ForEach-Object FullName | Select-Object -Unique }
# The programs that Explorer lists in "Open with", by extension.
function Handlers($extension) { (Get-Item "HKCU:\Software\Classes\$extension\OpenWithProgids" -ErrorAction SilentlyContinue).Property | Where-Object { $_ -like 'AppX*' -and (Get-ItemProperty "HKCU:\Software\Classes\$_\Application" -ErrorAction SilentlyContinue).AppUserModelID -like "$name*" } }

Say (Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, OSArchitecture | Format-List)
# WebView2 reads this policy at startup: it opens the debugging port that the probe uses.
$policy = 'HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
New-Item $policy -Force | Out-Null
Set-ItemProperty $policy 'pdf-toolkit.exe' '--remote-debugging-port=9222'
