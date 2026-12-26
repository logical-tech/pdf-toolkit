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
using System; using System.Runtime.InteropServices;
public static class Shell {
  [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IActivation {
    void ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string app, [MarshalAs(UnmanagedType.LPWStr)] string args, int options, out uint pid);
    void ActivateForFile([MarshalAs(UnmanagedType.LPWStr)] string app, IntPtr items, [MarshalAs(UnmanagedType.LPWStr)] string verb, out uint pid);
  }
  [ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")] class Activation { }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)] static extern void SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IntPtr item);
  [DllImport("shell32.dll", PreserveSig = false)] static extern void SHCreateShellItemArrayFromShellItem(IntPtr item, ref Guid iid, out IntPtr items);
  // What Explorer does when the user picks the app to open a file, whatever the default app is.
  public static void OpenWith(string app, string path) {
    Guid item = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), array = new Guid("b63ea76d-1f85-456f-a19c-48159efa858b");
    IntPtr one, all; uint pid;
    SHCreateItemFromParsingName(path, IntPtr.Zero, ref item, out one);
    SHCreateShellItemArrayFromShellItem(one, ref array, out all);
    ((IActivation)new Activation()).ActivateForFile(app, all, "open", out pid);
  }
}
'@
function Package { Get-AppxPackage $name }
function InstallMsix($file) { Add-AppxPackage "out\signed\$file.msix" -ErrorAction Stop }
function AppId { "$((Package).PackageFamilyName)!App" }
function StartMsix { Start-Process "shell:AppsFolder\$(AppId)" }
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
