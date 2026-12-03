<#
  What the scheduled task runs (windows\service.ps1): the engine, with its output in %USERPROFILE%\.jarvis\logs\serve.log.
  cmd.exe does the redirection so the log stays plain UTF-8 (PowerShell 5.1's own redirection writes UTF-16).
#>
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$JHome = $env:JARVIS_HOME
if (-not $JHome) { $JHome = Join-Path $env:USERPROFILE '.jarvis' }
$env:JARVIS_HOME = $JHome
New-Item -ItemType Directory -Force -Path (Join-Path $JHome 'logs') | Out-Null
$node = (Get-Command node.exe -ErrorAction Stop).Source
$script = Join-Path $Root 'dist\index.js'
$log = Join-Path $JHome 'logs\serve.log'
# /s: cmd strips exactly the outer pair of quotes, so every path inside can be quoted.
$line = '/d /s /c ""' + $node + '" "' + $script + '" serve >> "' + $log + '" 2>&1"'
# Keep it running: Task Scheduler's restart-on-failure only covers a task that fails to start, not an engine that
# exits later. Stopping the task (service.ps1 stop/restart) ends this loop along with it.
while ($true) {
  $p = Start-Process -FilePath $env:ComSpec -ArgumentList $line -WorkingDirectory $Root -WindowStyle Hidden -Wait -PassThru
  Add-Content -Encoding UTF8 -LiteralPath $log "--- engine exited ($($p.ExitCode)) at $(Get-Date -Format s); starting again in 5 s"
  Start-Sleep -Seconds 5
}
