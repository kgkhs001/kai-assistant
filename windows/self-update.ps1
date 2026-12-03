<#
  Applies a self-repair that's already merged (the Windows counterpart of mac/self-update.sh). Runs detached, because
  installing restarts the engine that started it.
    self-update.ps1 <previous sha> <repair id> <result file> <port>
  Writes how it went to the result file, which the running engine watches for. If the new build fails or the engine
  isn't healthy within two minutes, the repo goes back to the previous commit and that gets rebuilt.
#>
param([string]$Prev, [string]$Id, [string]$Result, [string]$Port = '4141')
$ErrorActionPreference = 'Continue'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $Root
Write-Host "--- $(Get-Date) applying $Id (from $Prev)"

function Write-Result([string]$status, [string]$note) {
  $json = @{ id = $Id; status = $status; note = $note } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($Result, $json + "`n")
}

function Test-Healthy {
  for ($i = 0; $i -lt 24; $i++) {
    Start-Sleep -Seconds 5
    try {
      $s = Invoke-RestMethod -TimeoutSec 3 -Uri "http://127.0.0.1:$Port/api/status"
      if ($s.ok -eq $true) { return $true }
    } catch { }
  }
  return $false
}

$install = Join-Path $Root 'windows\install.ps1'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $install -NonInteractive
if ($LASTEXITCODE -eq 0 -and (Test-Healthy)) {
  Write-Result 'applied' 'Live.'
  if (git remote) { git push --quiet origin HEAD; if ($LASTEXITCODE -ne 0) { Write-Host 'backup push failed' } }
  Write-Host '--- applied'
  exit 0
}

Write-Host "--- unhealthy: rolling back to $Prev"
git reset --hard $Prev
Write-Result 'rolled-back' "The new build didn't come up healthy, so I went back."
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $install -NonInteractive
