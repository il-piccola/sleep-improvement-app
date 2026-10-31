param([switch]$StartNow)
$ErrorActionPreference = 'Stop'
$taskName = 'Sleep Compass Local Runtime'
$projectRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$node = (Get-Command node.exe -ErrorAction Stop).Source
$backup = Join-Path $projectRoot 'server-data\withings\local-runtime-task-before.xml'
if (!(Test-Path -LiteralPath $backup) -and (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) {
  Export-ScheduledTask -TaskName $taskName | Set-Content -LiteralPath $backup -Encoding UTF8
}
# Run the API directly so task termination owns the API process, not only an npm supervisor.
$argument = '--import tsx "' + (Join-Path $projectRoot 'server\server.ts') + '"'
$action = New-ScheduledTaskAction -Execute $node -Argument $argument -WorkingDirectory $projectRoot
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -Priority 4 -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
if ($StartNow) { Start-ScheduledTask -TaskName $taskName }
Get-ScheduledTask -TaskName $taskName | Select-Object TaskName, State
