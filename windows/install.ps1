<#
  Installs the assistant on Windows 10/11. Safe to re-run; it never deletes your data in %USERPROFILE%\.jarvis.

    powershell -ExecutionPolicy Bypass -File windows\install.ps1

  What it does: checks Node.js, installs dependencies and builds, creates %USERPROFILE%\.jarvis with template files,
  signs you in to Claude (subscription or API key), installs the `jarvis` / `kai` command, and registers a scheduled
  task that starts the engine at sign-in and keeps it running, plus the Ctrl+Alt+Space push-to-talk popup
  (windows\talk.ps1). Then open http://localhost:4141 or press Ctrl+Alt+Space.

  -NonInteractive  skip every question (used by self-update and CI)
  -NoService       don't register the scheduled task (run it yourself with: kai serve)
  Written for Windows PowerShell 5.1, which every Windows 10 and 11 has; PowerShell 7 works too.
#>
[CmdletBinding()]
param(
  [switch]$NonInteractive,
  [switch]$NoService
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $Root
$JHome = $env:JARVIS_HOME
if (-not $JHome) { $JHome = Join-Path $env:USERPROFILE '.jarvis' }
$Port = $env:JARVIS_PORT
if (-not $Port) { $Port = '4141' }
$TaskName = 'Kai engine'

New-Item -ItemType Directory -Force -Path (Join-Path $JHome 'logs') | Out-Null
$InstallLog = Join-Path $JHome 'logs\install.log'
"install started $(Get-Date) ($Root)" | Set-Content -Encoding UTF8 -LiteralPath $InstallLog

function Bold([string]$s) { Write-Host ''; Write-Host $s -ForegroundColor White; Add-Content -Encoding UTF8 -LiteralPath $InstallLog "== $s" }
function Note([string]$s) { Write-Host "  $s"; Add-Content -Encoding UTF8 -LiteralPath $InstallLog "   $s" }
function Fail([string]$s) { Write-Host $s -ForegroundColor Red; Add-Content -Encoding UTF8 -LiteralPath $InstallLog "FAILED: $s"; exit 1 }

# Run a native program; stop if it fails. (PowerShell 5.1 doesn't stop on a non-zero exit code by itself.)
function Invoke-Native([string]$exe, [string[]]$arguments) {
  & $exe @arguments
  if ($LASTEXITCODE -ne 0) { Fail "$exe $($arguments -join ' ') failed (exit $LASTEXITCODE). See $InstallLog" }
}

# KEY=value in jarvis.env: replace the line, or add it.
function Set-EnvLine([string]$text, [string]$key, [string]$value) {
  $re = '(?m)^' + [regex]::Escape($key) + '=.*$'
  if ($text -match $re) { return [regex]::Replace($text, $re, { param($m) "$key=$value" }) }
  return $text.TrimEnd() + "`n$key=$value`n"
}

# ---------- 1. Node ----------
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) { Fail 'Node.js 22 or later is required. Install it with: winget install OpenJS.NodeJS.LTS  (then open a new PowerShell window)' }
$Node = $nodeCmd.Source
$major = [int](& $Node -p 'parseInt(process.versions.node)')
if ($major -lt 22) { Fail "Node $(& $Node -v) is too old (need 22+). Update with: winget upgrade OpenJS.NodeJS.LTS" }
$NodeDir = Split-Path $Node
$Npm = Join-Path $NodeDir 'npm.cmd'
if (-not (Test-Path $Npm)) { $Npm = (Get-Command npm.cmd -ErrorAction Stop).Source }
Note "Using Node $(& $Node -v) at $Node"

# ---------- 2. Build ----------
# Dependencies are reinstalled only when package.json / package-lock.json (or Node) change.
$sha = [System.Security.Cryptography.SHA256]::Create()
$bytes = [byte[]]([System.IO.File]::ReadAllBytes((Join-Path $Root 'package.json')) + [System.IO.File]::ReadAllBytes((Join-Path $Root 'package-lock.json')))
$depsHash = ([BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '').Substring(0, 16) + '-' + (& $Node -v)
$marker = Join-Path $Root 'node_modules\.kairo-deps'
if ((Test-Path $marker) -and ((Get-Content -Raw -LiteralPath $marker).Trim() -eq $depsHash)) {
  Note 'Dependencies are up to date.'
} else {
  Bold 'Installing dependencies (includes the Claude engine, ~230 MB)...'
  Invoke-Native $Npm @('install', '--no-fund', '--no-audit')
  Set-Content -Encoding ASCII -LiteralPath $marker -Value $depsHash
}
Bold 'Building the engine'
Invoke-Native $Npm @('run', 'build', '--silent')

# ---------- 3. Home folder + templates ----------
Bold "Setting up $JHome"
$env:JARVIS_HOME = $JHome
Invoke-Native $Node @((Join-Path $Root 'dist\index.js'), 'setup')
# (Windows PowerShell turns a native program's stderr into a terminating error under 'Stop' when it's redirected.)
$ErrorActionPreference = 'Continue'
$Name = (& $Node (Join-Path $Root 'dist\index.js') name 2>$null | Select-Object -Last 1)
$ErrorActionPreference = 'Stop'
if (-not $Name -or $Name -notmatch '^[A-Za-z]+$') { $Name = 'Kai' }
$Lower = $Name.ToLower()
Note "Assistant name: $Name"

# ---------- 4. Signing in to Claude: your subscription, or an API key (typed by you, hidden) ----------
$envFile = Join-Path $JHome 'jarvis.env'
$envText = ''
if (Test-Path $envFile) { $envText = Get-Content -Raw -LiteralPath $envFile }
if (-not $NonInteractive -and $envText -notmatch '(?m)^(ANTHROPIC_API_KEY|JARVIS_AUTH)=.+') {
  Write-Host ''
  Write-Host "$Name thinks with Claude. It can run on your Claude subscription (Pro/Max: no API key, it counts toward"
  Write-Host "your plan's usage limits) or on an API key (billed per use)."
  $ans = Read-Host 'Use your Claude subscription? [Y]es / [k]ey instead / [l]ater'
  if ($ans -match '^[kK]') {
    $secure = Read-Host 'Paste the API key now (input is hidden), or press Enter to skip' -AsSecureString
    $key = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    if ($key) {
      $text = Set-EnvLine (Set-EnvLine $envText 'ANTHROPIC_API_KEY' $key) 'JARVIS_AUTH' 'api-key'
      [System.IO.File]::WriteAllText($envFile, $text) # UTF-8, no byte-order mark
      Note "Saved to $envFile"
    } else { Note "Later: $Lower login (subscription) or $Lower login key" }
  } elseif ($ans -match '^[lLnN]') {
    Note "Later: $Lower login (subscription) or $Lower login key"
  } else {
    & $Node (Join-Path $Root 'dist\index.js') login
    if ($LASTEXITCODE -ne 0) { Note "Sign in later with: $Lower login" }
  }
}
# jarvis.env holds keys: only this user may read it.
if (Test-Path $envFile) { & icacls.exe $envFile /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null }

# ---------- 5. The `jarvis` command ----------
Bold "Installing the $Lower command"
$bin = Join-Path $JHome 'bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$launcher = @"
@echo off
rem Assistant launcher (generated by windows\install.ps1). Also reachable as: $Lower
setlocal
set "JARVIS_HOME=$JHome"
if /i "%~1"=="restart" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Root\windows\service.ps1" restart
  exit /b %errorlevel%
)
if /i "%~1"=="logs" (
  powershell.exe -NoProfile -Command "Get-Content -Tail 60 -Wait -LiteralPath '$JHome\logs\jarvis.log'"
  exit /b %errorlevel%
)
if /i "%~1"=="talk" (
  start "" powershell.exe -NoProfile -Sta -WindowStyle Hidden -ExecutionPolicy Bypass -File "$Root\windows\talk.ps1" -Show
  exit /b 0
)
if /i "%~1"=="update" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Root\windows\install.ps1" %2 %3
  exit /b %errorlevel%
)
"$Node" "$Root\dist\index.js" %*
"@
Set-Content -Encoding ASCII -LiteralPath (Join-Path $bin 'jarvis.cmd') -Value $launcher
if ($Lower -ne 'jarvis') { Set-Content -Encoding ASCII -LiteralPath (Join-Path $bin "$Lower.cmd") -Value $launcher }
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not $userPath) { $userPath = '' }
if (($userPath -split ';') -notcontains $bin) {
  [Environment]::SetEnvironmentVariable('Path', ($userPath.TrimEnd(';') + ';' + $bin).TrimStart(';'), 'User')
  Note "Added $bin to your PATH (open a new terminal to use '$Lower')"
}

# ---------- 6. The engine: a scheduled task that starts it at sign-in and restarts it if it stops ----------
if (-not $NoService) {
  Bold 'Starting the engine at sign-in'
  & (Join-Path $Root 'windows\service.ps1') install
  & (Join-Path $Root 'windows\service.ps1') restart
  $up = $false
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Seconds 1
    try { Invoke-RestMethod -TimeoutSec 2 -Uri "http://127.0.0.1:$Port/api/status" | Out-Null; $up = $true; break } catch { }
  }
  if ($up) { Note "The engine is running: http://localhost:$Port" } else { Note "The engine didn't answer yet. Check: $Lower logs   (or $JHome\logs\serve.log)" }
  Note "Push-to-talk: press Ctrl+Alt+Space anywhere (the '$Name' icon in the tray). Log: $JHome\logs\talk.log"
}

Bold 'Done.'
@"
  Talk to it:     Ctrl+Alt+Space anywhere: hold and talk, or tap, talk and pause; it answers out loud ($Lower talk opens it)
                  http://localhost:$Port (chat) and http://localhost:$Port/board (where everything stands)
                  Terminal: $Lower "what's due this week"   ·   phone: $Lower phone <telegram bot token>
  Settings:       $JHome\jarvis.env   then: $Lower restart
  Persona:        $JHome\JARVIS.md · who you are: $JHome\ME.md · open work: $JHome\WORK.md
  Sign-in:        $Lower login (your Claude subscription) · $Lower login key (API key)
  Update:         $Lower update (after pulling new code)
  On Windows:     no wake word, AppleScript, screen control, Calendar/Reminders/Notes or iMessage (those are macOS-only).
                  Everything else (push-to-talk, chat, the board, background tasks, memory, browsers, Telegram, mail,
                  checks) works. Hotkey and voice settings: KAI_TALK_* in jarvis.env, then $Lower restart.
"@ | Write-Host
