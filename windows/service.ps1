<#
  The engine as a Windows scheduled task (the counterpart of mac/com.krishna.jarvis.plist).

    powershell -ExecutionPolicy Bypass -File windows\service.ps1 install | uninstall | start | stop | restart | status | talk

  The task runs at sign-in, as you (so notifications, the clipboard and your browser profile work), restarts the engine
  if it stops, and has no time limit. No administrator rights needed.
  A second task, "Kai talk", starts the push-to-talk popup (windows\talk.ps1, Ctrl+Alt+Space) at sign-in.
  `restart` restarts both, so a changed KAI_TALK_* setting in jarvis.env takes effect too.
#>
param([Parameter(Position = 0)][ValidateSet('install', 'uninstall', 'start', 'stop', 'restart', 'status', 'talk')][string]$Action = 'status')
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$TaskName = 'Kai engine'
$TalkTask = 'Kai talk'
$JHome = $env:JARVIS_HOME
if (-not $JHome) { $JHome = Join-Path $env:USERPROFILE '.jarvis' }

function Stop-Engine {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($t) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
  # Stopping the task ends its PowerShell host; the node process it started may outlive it, so end that too.
  $script = (Join-Path $Root 'dist\index.js')
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($script) -and $_.CommandLine -match '\sserve(\s|$)' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Stop-Talk {
  $t = Get-ScheduledTask -TaskName $TalkTask -ErrorAction SilentlyContinue
  if ($t) { Stop-ScheduledTask -TaskName $TalkTask -ErrorAction SilentlyContinue }
  $script = (Join-Path $Root 'windows\talk.ps1')
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($script) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Start-Talk {
  if (Get-ScheduledTask -TaskName $TalkTask -ErrorAction SilentlyContinue) { Start-ScheduledTask -TaskName $TalkTask }
}

switch ($Action) {
  'install' {
    $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arg = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Root\windows\run-engine.ps1`""
    $taskAction = New-ScheduledTaskAction -Execute $ps -Argument $arg -WorkingDirectory $Root
    $me = "$env:USERDOMAIN\$env:USERNAME"
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $me
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
      -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    $principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $TaskName -Action $taskAction -Trigger $trigger -Settings $settings -Principal $principal `
      -Description 'Runs the Kai assistant engine (http://localhost:4141).' -Force | Out-Null
    Write-Host "  Registered the '$TaskName' scheduled task (starts at sign-in)."
    # The push-to-talk popup: a window of its own, so it runs in the signed-in session and needs no restart loop.
    $talkArg = "-NoProfile -Sta -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Root\windows\talk.ps1`""
    $talkAction = New-ScheduledTaskAction -Execute $ps -Argument $talkArg -WorkingDirectory $Root
    $talkSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
      -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $TalkTask -Action $talkAction -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $me) `
      -Settings $talkSettings -Principal $principal -Description 'Kai push-to-talk popup (Ctrl+Alt+Space).' -Force | Out-Null
    Write-Host "  Registered the '$TalkTask' scheduled task (the Ctrl+Alt+Space popup, starts at sign-in)."
    # Routines (mac/com.krishna.jarvis-brief/-evening/-weekly.plist): morning brief 7:00, wrap-up 21:30, weekly review
    # Sunday 18:00. JARVIS_ROUTINES in jarvis.env still decides whether each one does anything.
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $routines = @(
      @{ Name = 'Kai morning brief'; Args = 'brief'; Trigger = (New-ScheduledTaskTrigger -Daily -At '07:00') },
      @{ Name = 'Kai evening wrap-up'; Args = 'routine evening'; Trigger = (New-ScheduledTaskTrigger -Daily -At '21:30') },
      @{ Name = 'Kai weekly review'; Args = 'routine weekly'; Trigger = (New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At '18:00') }
    )
    foreach ($r in $routines) {
      $qn = $node.Replace("'", "''"); $qs = (Join-Path $Root 'dist\index.js').Replace("'", "''")
      $cmd = "-NoProfile -NonInteractive -WindowStyle Hidden -Command `"& '$qn' '$qs' $($r.Args)`""
      $ra = New-ScheduledTaskAction -Execute $ps -Argument $cmd -WorkingDirectory $Root
      $rs = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 1)
      Register-ScheduledTask -TaskName $r.Name -Action $ra -Trigger $r.Trigger -Settings $rs -Principal $principal -Force | Out-Null
    }
    Write-Host '  Registered the routines: morning brief 7:00, wrap-up 21:30, weekly review Sunday 18:00.'
  }
  'uninstall' {
    Stop-Engine
    Stop-Talk
    foreach ($n in @($TaskName, $TalkTask, 'Kai morning brief', 'Kai evening wrap-up', 'Kai weekly review')) {
      Unregister-ScheduledTask -TaskName $n -Confirm:$false -ErrorAction SilentlyContinue
    }
    Write-Host '  Removed the scheduled tasks.'
  }
  'start' { Start-ScheduledTask -TaskName $TaskName; Start-Talk }
  'stop' { Stop-Engine; Stop-Talk; Write-Host 'Stopped.' }
  'restart' {
    Stop-Engine
    Stop-Talk
    Start-Sleep -Milliseconds 500
    Start-ScheduledTask -TaskName $TaskName
    Start-Talk
    Write-Host 'Restarted.'
  }
  'talk' { Stop-Talk; Start-Sleep -Milliseconds 300; Start-Talk }
  'status' {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $t) { Write-Host 'Not installed. Run: windows\install.ps1'; exit 1 }
    Write-Host "Task: $($t.State)"
    $tt = Get-ScheduledTask -TaskName $TalkTask -ErrorAction SilentlyContinue
    if ($tt) { Write-Host "Talk popup: $($tt.State)" } else { Write-Host 'Talk popup: not installed (run windows\install.ps1 again)' }
  }
}
