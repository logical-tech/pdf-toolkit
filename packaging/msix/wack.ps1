$ErrorActionPreference = 'Stop'
$appcert = "${env:ProgramFiles(x86)}\Windows Kits\10\App Certification Kit\appcert.exe"
if (-not (Test-Path $appcert)) { 'appcert.exe is not on this image' | Tee-Object out\evidence\wack.txt; exit 0 }
Get-Process pdf-toolkit -ErrorAction SilentlyContinue | Stop-Process -Force
Get-AppxPackage LogicalTech.PDFToolkit.Trial | Remove-AppxPackage
$report = "$PWD\out\evidence\wack.xml"
& $appcert reset | Out-Null
$p = Start-Process $appcert -ArgumentList 'test', '-appxpackagepath', "`"$PWD\out\signed\pdf-toolkit-trial.msix`"", '-reportoutputpath', "`"$report`"" -PassThru -NoNewWindow -RedirectStandardOutput out\evidence\wack-console.txt
if (-not $p.WaitForExit(20 * 60 * 1000)) { $p.Kill(); 'appcert timed out after 20 minutes' | Tee-Object out\evidence\wack.txt }
Get-Content out\evidence\wack-console.txt -Tail 40
if (Test-Path $report) {
  $x = [xml](Get-Content $report)
  $lines = @("OVERALL_RESULT=$($x.REPORT.OVERALL_RESULT) VERSION=$($x.REPORT.VERSION)")
  $lines += $x.SelectNodes('//TEST') | ForEach-Object { "$($_.RESULT.InnerText) | optional=$($_.OPTIONAL) | $($_.NAME) | $(($_.MESSAGES.MESSAGE | ForEach-Object { $_.TEXT }) -join ' ; ')" }
  $lines | Tee-Object out\evidence\wack.txt
}
