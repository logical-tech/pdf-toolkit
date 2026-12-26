# Windows App Certification Kit, the same tests that Partner Center runs on a package.
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force out\evidence | Out-Null
$appcert = "${env:ProgramFiles(x86)}\Windows Kits\10\App Certification Kit\appcert.exe"
$report = "$PWD\out\evidence\wack.xml"
& $appcert reset | Out-Null
& $appcert test -appxpackagepath "$PWD\out\signed\app.msix" -reportoutputpath $report | Select-Object -Last 5
$x = [xml](Get-Content $report)
$x.SelectNodes('//TEST') | ForEach-Object { "$($_.RESULT.InnerText) | optional=$($_.OPTIONAL) | $($_.NAME) | $(($_.MESSAGES.MESSAGE | ForEach-Object { $_.TEXT }) -join ' ; ')" } | Tee-Object out\evidence\wack.txt
"Overall: $($x.REPORT.OVERALL_RESULT)"
if ($x.REPORT.OVERALL_RESULT -ne 'PASS') { exit 1 }
