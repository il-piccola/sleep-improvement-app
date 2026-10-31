$ErrorActionPreference = 'Stop'
$taskName = 'Sleep Compass Withings Sync'
Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
