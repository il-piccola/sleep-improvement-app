$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location -LiteralPath $projectRoot
$node = (Get-Command node.exe -ErrorAction Stop).Source
# Node runs once. Task Scheduler owns the interval and prevents overlapping executions.
& $node --import tsx scripts/withings-sync.ts
exit $LASTEXITCODE
