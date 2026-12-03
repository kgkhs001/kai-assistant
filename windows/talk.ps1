<#
  Push-to-talk for Windows: the counterpart of the macOS voice app's Option-Space feather.

    powershell -Sta -ExecutionPolicy Bypass -File windows\talk.ps1 [-Show] [-SelfTest]

  Press Ctrl+Alt+Space anywhere. A small window drops in at the top of the screen and listens:
    hold the keys while you talk and let go to send, or tap once, talk, and it sends when you stop (tap again to send
    now). Or just type and press Enter. The answer streams into the window and is read out loud.
    Pressing the keys while it's talking cuts it off and listens again. Esc stops everything and hides the window.

  It talks to the engine exactly as the Mac app does (POST /api/chat on localhost, server-sent events back, the
  "voice" conversation), and asks out loud before anything the engine needs your yes for.

  Settings, in %USERPROFILE%\.jarvis\jarvis.env (then: kai restart):
    KAI_TALK_HOTKEY=Ctrl+Alt+Space   any of Ctrl/Alt/Shift/Win + a key (Space, K, F9...)
    KAI_TALK_STT=auto                auto | offline (the speech recognizer built into Windows) | voice-typing (Win+H) | off
    KAI_TALK_SPEAK=on                off: show the answer without reading it out
    KAI_TALK_VOICE=                  a Windows voice name ("Microsoft Zira Desktop"); empty: the system default

  Started at sign-in by the "Kai talk" scheduled task (windows\service.ps1). `kai talk` opens it by hand.
  -SelfTest checks the pieces without showing anything (used by CI); it exits 1 if one fails.
  Written for Windows PowerShell 5.1 (WPF needs -Sta, which powershell.exe uses by default).
#>
[CmdletBinding()]
param([switch]$Show, [switch]$SelfTest)
$ErrorActionPreference = 'Stop'

# WPF needs a single-threaded apartment. powershell.exe 5.1 starts in one; anything else gets a fresh powershell.exe.
if ([System.Threading.Thread]::CurrentThread.GetApartmentState() -ne [System.Threading.ApartmentState]::STA) {
  $a = @('-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
  if ($Show) { $a += '-Show' }
  if ($SelfTest) { $a += '-SelfTest' }
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $p = Start-Process -FilePath $ps -ArgumentList $a -NoNewWindow:$SelfTest -Wait:$SelfTest -PassThru
  if ($SelfTest) { exit $p.ExitCode }
  exit 0
}

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$JHome = $env:JARVIS_HOME
if (-not $JHome) { $JHome = Join-Path $env:USERPROFILE '.jarvis' }
New-Item -ItemType Directory -Force -Path (Join-Path $JHome 'logs') | Out-Null
$LogFile = Join-Path $JHome 'logs\talk.log'
function Log([string]$s) { try { Add-Content -Encoding UTF8 -LiteralPath $LogFile "$(Get-Date -Format s) $s" } catch { } }

# ---------------------------------------------------------------- settings (jarvis.env, then the environment)
$EnvFileValues = @{}
$envFile = Join-Path $JHome 'jarvis.env'
if (Test-Path -LiteralPath $envFile) {
  foreach ($line in (Get-Content -Encoding UTF8 -LiteralPath $envFile)) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$') {
      $v = $Matches[2].Trim()
      if ($v.Length -ge 2 -and (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'")))) { $v = $v.Substring(1, $v.Length - 2) }
      $EnvFileValues[$Matches[1]] = $v
    }
  }
}
function Setting([string]$key, [string]$default) {
  $v = [Environment]::GetEnvironmentVariable($key)
  if ($v) { return $v }
  if ($EnvFileValues.ContainsKey($key) -and $EnvFileValues[$key]) { return $EnvFileValues[$key] }
  return $default
}
$Port = Setting 'JARVIS_PORT' '4141'
$Base = "http://127.0.0.1:$Port"
if ($SelfTest -and $env:KAI_TALK_SELFTEST_URL) { $Base = $env:KAI_TALK_SELFTEST_URL.TrimEnd('/') }
$HotkeyText = Setting 'KAI_TALK_HOTKEY' 'Ctrl+Alt+Space'
$SttMode = (Setting 'KAI_TALK_STT' 'auto').ToLower()
$SpeakOn = (Setting 'KAI_TALK_SPEAK' 'on') -notmatch '^(off|0|false|no)$'
$VoiceName = Setting 'KAI_TALK_VOICE' ''
$Name = Setting 'JARVIS_NAME' 'Kai'

# ---------------------------------------------------------------- one copy at a time
# A second start (kai talk, a double-click) just tells the running one to show itself.
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\KaiTalk', [ref]$createdNew)
$showSignal = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'Local\KaiTalkShow')
if (-not $createdNew -and -not $SelfTest) {
  [void]$showSignal.Set()
  exit 0
}

# ---------------------------------------------------------------- WPF, speech and the native helper
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Xaml, System.Speech, System.Windows.Forms, System.Drawing
$refs = @(
  [System.Windows.Interop.HwndSource].Assembly.Location,   # PresentationCore
  [System.Windows.Threading.Dispatcher].Assembly.Location,  # WindowsBase
  [System.Xaml.XamlType].Assembly.Location,
  [System.Speech.Recognition.SpeechRecognitionEngine].Assembly.Location
)
if (-not ('KaiTalk.HotKey' -as [type])) {
  Add-Type -Path (Join-Path $PSScriptRoot 'talk.cs') -ReferencedAssemblies $refs
}

# "Ctrl+Alt+Space" -> modifier bits + virtual-key code. $null if it can't be read.
function ConvertTo-HotKey([string]$text) {
  $mods = [uint32]0
  $vk = [uint32]0
  foreach ($part in ($text -split '\+')) {
    $p = $part.Trim()
    if (-not $p) { continue }
    switch -Regex ($p) {
      '^(ctrl|control)$' { $mods = $mods -bor [KaiTalk.HotKey]::MOD_CONTROL; continue }
      '^(alt|option)$' { $mods = $mods -bor [KaiTalk.HotKey]::MOD_ALT; continue }
      '^shift$' { $mods = $mods -bor [KaiTalk.HotKey]::MOD_SHIFT; continue }
      '^(win|windows|super|meta)$' { $mods = $mods -bor [KaiTalk.HotKey]::MOD_WIN; continue }
      default {
        $k = $p
        if ($k -match '^[0-9]$') { $k = 'D' + $k }
        if ($k -match '^(esc)$') { $k = 'Escape' }
        $key = [System.Windows.Input.Key]::None
        try { $key = [System.Windows.Input.Key]([Enum]::Parse([System.Windows.Input.Key], $k, $true)) } catch { return $null }
        if ($key -eq [System.Windows.Input.Key]::None) { return $null }
        $vk = [uint32][System.Windows.Input.KeyInterop]::VirtualKeyFromKey($key)
      }
    }
  }
  if ($vk -eq 0) { return $null }
  # A bare key (no Ctrl/Alt/Win) would fire on every keystroke of normal typing.
  if (($mods -band ([KaiTalk.HotKey]::MOD_CONTROL -bor [KaiTalk.HotKey]::MOD_ALT -bor [KaiTalk.HotKey]::MOD_WIN)) -eq 0) { return $null }
  return @{ Mods = $mods; Vk = $vk; Text = $text }
}

# ---------------------------------------------------------------- the window
[xml]$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Kai" Width="580" SizeToContent="Height" WindowStyle="None" AllowsTransparency="True"
        Background="Transparent" Topmost="True" ShowInTaskbar="False" ResizeMode="NoResize"
        ShowActivated="True" WindowStartupLocation="Manual" FontFamily="Segoe UI" FontSize="14">
  <Border x:Name="Card" CornerRadius="16" Background="#F2141418" BorderBrush="#33FFFFFF" BorderThickness="1" Padding="16,12,16,12" Margin="10">
    <Border.Effect>
      <DropShadowEffect BlurRadius="18" ShadowDepth="2" Opacity="0.45" Color="Black"/>
    </Border.Effect>
    <StackPanel>
      <DockPanel LastChildFill="True">
        <Button x:Name="CloseBtn" DockPanel.Dock="Right" Content="&#x2715;" Width="24" Height="24" Padding="0" FontSize="12"
                Background="Transparent" Foreground="#99FFFFFF" BorderThickness="0" Cursor="Hand" ToolTip="Hide (Esc)"/>
        <Ellipse x:Name="Dot" Width="10" Height="10" Fill="#6E6E78" VerticalAlignment="Center" Margin="0,0,10,0"/>
        <TextBlock x:Name="Status" Foreground="#E6FFFFFF" FontWeight="SemiBold" VerticalAlignment="Center" TextTrimming="CharacterEllipsis" Text="Kai"/>
      </DockPanel>
      <TextBox x:Name="Input" Margin="0,10,0,0" Padding="8,6,8,6" MinHeight="34" MaxHeight="120" TextWrapping="Wrap"
               AcceptsReturn="False" VerticalScrollBarVisibility="Auto" Background="#26FFFFFF" Foreground="White"
               CaretBrush="White" BorderBrush="#40FFFFFF" BorderThickness="1" FontSize="15"/>
      <ScrollViewer x:Name="ReplyScroll" Margin="0,10,0,0" MaxHeight="300" VerticalScrollBarVisibility="Auto" Visibility="Collapsed">
        <TextBlock x:Name="Reply" Foreground="#F0FFFFFF" TextWrapping="Wrap" LineHeight="21"/>
      </ScrollViewer>
      <StackPanel x:Name="Approval" Orientation="Horizontal" Margin="0,10,0,0" Visibility="Collapsed">
        <Button x:Name="YesBtn" Content="Yes (Y)" Padding="14,4" Margin="0,0,8,0"/>
        <Button x:Name="NoBtn" Content="No (N)" Padding="14,4" Margin="0,0,8,0"/>
        <Button x:Name="AlwaysBtn" Content="Always (A)" Padding="14,4"/>
      </StackPanel>
      <TextBlock x:Name="Hint" Margin="0,10,0,0" Foreground="#80FFFFFF" FontSize="12" TextWrapping="Wrap"/>
    </StackPanel>
  </Border>
</Window>
'@
$window = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader $xaml))
$ui = @{}
foreach ($n in 'Card', 'CloseBtn', 'Dot', 'Status', 'Input', 'ReplyScroll', 'Reply', 'Approval', 'YesBtn', 'NoBtn', 'AlwaysBtn', 'Hint') { $ui[$n] = $window.FindName($n) }
$brush = @{
  idle = [System.Windows.Media.Brushes]::Gray
  listening = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromRgb(255, 69, 58))
  thinking = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromRgb(255, 189, 46))
  speaking = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromRgb(48, 209, 88))
  confirming = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromRgb(10, 132, 255))
  offline = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromRgb(142, 142, 147))
}

# ---------------------------------------------------------------- state
$S = @{
  State = 'idle'          # idle | listening | thinking | speaking | confirming
  Purpose = 'command'     # what the listening is for: command | confirm
  Hold = $null            # $null: not decided yet; $true: held down (send on release); $false: tapped
  PressedAt = [DateTime]::MinValue
  ListenAt = [DateTime]::MinValue
  Stopping = $false
  Stt = 'off'             # offline | voice-typing | off (what's actually in use)
  SttNote = ''
  VtSent = $false         # voice typing: Win+H sent for this turn
  VtText = ''
  VtChangedAt = [DateTime]::MinValue
  Streamed = ''
  Pending = ''
  SessionId = $null
  ApprovalId = $null
  ApprovalSummary = ''
  ChatOpen = $false
  IdleSince = [DateTime]::Now
  HotKey = $null
}
$listener = New-Object KaiTalk.Listener
$chat = New-Object KaiTalk.Chat
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
if ($SelfTest) { $synth.SetOutputToNull() } else { $synth.SetOutputToDefaultAudioDevice() }
if ($VoiceName) { try { $synth.SelectVoice($VoiceName) } catch { Log "voice '$VoiceName' not found: $($_.Exception.Message)" } }
$synth.Rate = 1

function Set-State([string]$state, [string]$status) {
  $S.State = $state
  if ($brush.ContainsKey($state)) { $ui.Dot.Fill = $brush[$state] }
  if ($null -ne $status) { $ui.Status.Text = $status }
  if ($state -eq 'idle') { $S.IdleSince = [DateTime]::Now }
}

function Set-Reply([string]$text) {
  $ui.Reply.Text = $text
  if ($text) { $ui.ReplyScroll.Visibility = 'Visible'; $ui.ReplyScroll.ScrollToEnd() } else { $ui.ReplyScroll.Visibility = 'Collapsed' }
}

function Update-Hint {
  $hk = 'the hotkey'
  if ($S.HotKey) { $hk = $S.HotKey.Text }
  $talk = switch ($S.Stt) {
    'offline' { "$hk`: hold to talk, or tap, talk, and pause" }
    'voice-typing' { "$hk`: tap and talk (Windows voice typing)" }
    default { "$hk`: open this window" }
  }
  $extra = ''
  if ($S.SttNote) { $extra = "`n" + $S.SttNote }
  $ui.Hint.Text = "$talk  ·  Enter sends  ·  Esc hides$extra"
}

function Say([string]$text) {
  if (-not $SpeakOn) { return }
  $t = [KaiTalk.Sentences]::ForSpeech($text)
  if ($t) { [void]$synth.SpeakAsync($t) }
}
function Stop-Speaking { $synth.SpeakAsyncCancelAll() }
function Is-Speaking { return $synth.State -eq [System.Speech.Synthesis.SynthesizerState]::Speaking }

function Place-Window {
  $wa = [System.Windows.SystemParameters]::WorkArea
  $window.Left = $wa.Left + ($wa.Width - $window.Width) / 2
  $window.Top = $wa.Top + 40
}

function Show-Popup {
  if ($SelfTest) { return }
  if (-not $window.IsVisible) { Place-Window; $window.Show() }
  $window.Topmost = $true
  [void]$window.Activate()
  [void]$ui.Input.Focus()
}

function Hide-Popup {
  $window.Hide()
}

# ---------------------------------------------------------------- listening
function Start-Listening([string]$purpose) {
  Stop-Speaking
  $S.Purpose = $purpose
  $S.Hold = $null
  $S.Stopping = $false
  $S.ListenAt = [DateTime]::Now
  $ui.Input.Text = ''
  if ($S.Stt -eq 'offline') {
    $why = $listener.Start()
    if ($why) {
      Log "listening failed: $why"
      Set-State 'idle' "Can't hear you: $why"
      return
    }
    Set-State 'listening' 'Listening…'
    return
  }
  if ($S.Stt -eq 'voice-typing') {
    $S.VtSent = $false
    $S.VtText = ''
    $S.VtChangedAt = [DateTime]::Now
    Set-State 'listening' 'Listening (voice typing)…'
    return
  }
  Set-State 'idle' 'Type and press Enter'
}

# Called by the timer while listening: decide hold vs tap, and when the talking is over.
function Step-Listening {
  $now = [DateTime]::Now
  $held = $false
  if ($S.HotKey) { $held = $hotkey.KeyHeld() }
  $sincePress = ($now - $S.PressedAt).TotalMilliseconds
  if ($null -eq $S.Hold -and $S.Purpose -eq 'command') {
    if (-not $held) { $S.Hold = $false } elseif ($sincePress -gt 450) { $S.Hold = $true; $ui.Status.Text = 'Listening… let go to send' }
  }
  if ($S.Purpose -ne 'command') { $S.Hold = $false }

  if ($S.Stt -eq 'voice-typing') {
    # Win+H only once our own keys are up (otherwise Windows sees Ctrl+Alt+Win+H).
    $mainKey = [uint32]0
    if ($S.HotKey) { $mainKey = [uint32]$S.HotKey.Vk }
    if (-not $S.VtSent -and [KaiTalk.Keys]::AllUp($mainKey)) {
      [void]$ui.Input.Focus()
      [KaiTalk.Keys]::VoiceTyping()
      $S.VtSent = $true
      $S.VtChangedAt = $now
    }
    $t = $ui.Input.Text
    if ($t -ne $S.VtText) { $S.VtText = $t; $S.VtChangedAt = $now }
    if ($S.VtSent -and $t.Trim() -and ($now - $S.VtChangedAt).TotalMilliseconds -gt 2200) { Finish-Listening $t }
    elseif ($S.VtSent -and -not $t.Trim() -and ($now - $S.VtChangedAt).TotalSeconds -gt 12) { Set-State 'idle' 'Type, or press Win+H to dictate' }
    return
  }

  $text = $listener.Text
  if ($text) { $ui.Input.Text = $text; $ui.Input.CaretIndex = $text.Length }
  if ($S.Stopping) {
    if ($listener.Done) { Finish-Listening $listener.Text }
    return
  }
  if ($listener.Done) {
    # The recognizer stopped by itself (the microphone went away).
    $err = $listener.Error
    if ($err) { Log "recognizer stopped: $err" }
    Finish-Listening $listener.Text
    return
  }
  $quiet = $listener.QuietMs
  $listening = ($now - $S.ListenAt).TotalMilliseconds
  if ($S.Hold -eq $true) {
    if (-not $held) { Stop-Listening }
    return
  }
  if ($S.Hold -eq $false) {
    $pause = 1400
    if ($S.Purpose -eq 'confirm') { $pause = 900 }
    if ($quiet -ge 0 -and $quiet -gt $pause -and $text.Trim()) { Stop-Listening; return }
    $giveUp = 8000
    if ($S.Purpose -eq 'confirm') { $giveUp = 7000 }
    if ($quiet -lt 0 -and $listening -gt $giveUp) {
      $listener.Cancel()
      if ($S.Purpose -eq 'confirm') { Answer-Approval 'no' 'No answer, so no.'; return }
      Set-State 'idle' "Didn't catch anything. Type, or try again"
    }
  }
}

function Stop-Listening {
  if ($S.Stt -eq 'offline') {
    $S.Stopping = $true
    $ui.Status.Text = 'Got it…'
    $listener.Stop()
  } else {
    Finish-Listening $ui.Input.Text
  }
}

function Finish-Listening([string]$text) {
  $S.Stopping = $false
  $t = ''
  if ($text) { $t = $text.Trim() }
  if ($S.Purpose -eq 'confirm') {
    if ($t -match '\b(always|every time)\b') { Answer-Approval 'always' 'Always.' }
    elseif ($t -match '\b(yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|please do|confirm|approved?)\b') { Answer-Approval 'yes' 'Okay.' }
    else { Answer-Approval 'no' 'Okay, not doing that.' }
    return
  }
  if (-not $t) { Set-State 'idle' "Didn't catch anything. Type, or try again"; return }
  Send-Prompt $t
}

# ---------------------------------------------------------------- talking to the engine (the same contract as the Mac app)
function Send-Prompt([string]$prompt) {
  $p = $prompt.Trim()
  if (-not $p) { return }
  Stop-Speaking
  if ($S.Stt -eq 'offline' -and -not $listener.Done) { $listener.Cancel() }
  $ui.Input.Text = $p
  $ui.Input.SelectAll()
  Set-Reply ''
  $ui.Approval.Visibility = 'Collapsed'
  $S.Streamed = ''
  $S.Pending = ''
  $S.ChatOpen = $true
  $body = @{ prompt = $p; channel = 'voice'; resumeChannel = $true; voice = $true }
  if ($S.SessionId) { $body.sessionId = $S.SessionId }
  Set-State 'thinking' 'On it…'
  $chat.Start("$Base/api/chat", ($body | ConvertTo-Json -Compress))
}

function Send-Approval([string]$id, [string]$answer) {
  $b = @{ id = $id; approve = ($answer -ne 'no'); always = ($answer -eq 'always') } | ConvertTo-Json -Compress
  try { Invoke-RestMethod -Method Post -Uri "$Base/api/approve" -ContentType 'application/json' -Body $b -TimeoutSec 5 | Out-Null }
  catch { Log "approve failed: $($_.Exception.Message)" }
}

function Answer-Approval([string]$answer, [string]$spoken) {
  $id = $S.ApprovalId
  $S.ApprovalId = $null
  $ui.Approval.Visibility = 'Collapsed'
  if ($S.Stt -eq 'offline' -and -not $listener.Done) { $listener.Cancel() }
  if ($id) { Send-Approval $id $answer }
  if ($spoken) { Say $spoken }
  if ($answer -eq 'no') { Set-State 'thinking' 'Not doing that…' } else { Set-State 'thinking' 'Working…' }
}

# (Not $name: PowerShell names aren't case-sensitive, and $Name is the assistant's name.)
function On-ChatEvent([string]$evName, [string]$json) {
  $o = $null
  try { $o = $json | ConvertFrom-Json } catch { return }
  switch ($evName) {
    'text' {
      $d = [string]$o.delta
      $S.Streamed += $d
      $S.Pending += $d
      Set-Reply $S.Streamed
      if ($S.State -eq 'thinking') { Set-State 'speaking' $Name }
      $pending = $S.Pending
      $sentences = [KaiTalk.Sentences]::Take([ref]$pending)
      $S.Pending = $pending
      foreach ($s in $sentences) { Say $s }
    }
    'session' { if ($o.sessionId) { $S.SessionId = [string]$o.sessionId } }
    'tool' { if ($o.summary -and $S.State -ne 'confirming') { $ui.Status.Text = [string]$o.summary } }
    'approval' {
      if ($S.Pending.Trim()) { Say $S.Pending }
      $S.Pending = ''
      $S.ApprovalId = [string]$o.id
      $S.ApprovalSummary = [string]$o.summary
      if (-not $S.ApprovalSummary) { $S.ApprovalSummary = 'go ahead' }
      Show-Popup
      $ui.Approval.Visibility = 'Visible'
      Set-State 'confirming' "Shall I $($S.ApprovalSummary)?"
      Say "Shall I $($S.ApprovalSummary)?"
      # With a microphone, the answer can be spoken once the question has been read out (Step-Confirming).
      $S.Purpose = 'confirm-pending'
    }
    'done' {
      if ($o.sessionId) { $S.SessionId = [string]$o.sessionId }
      $final = [string]$o.text
      $err = [string]$o.error
      if (-not $S.Streamed.Trim()) {
        $reply = $final
        if (-not $reply) { $reply = $err }
        if ($reply) { Set-Reply $reply; Say $reply }
      } else {
        if ($S.Pending.Trim()) { Say $S.Pending }
        if ($final) { Set-Reply $final }
      }
      $S.Pending = ''
      if ($S.State -eq 'thinking' -or $S.State -eq 'confirming') { Set-State 'speaking' $Name }
    }
    'failed' {
      $S.ChatOpen = $false
      Log "chat failed: $($o.error)"
      Set-State 'offline' "Can't reach $Name at localhost:$Port. In a terminal: kai restart"
      Say "The engine isn't answering."
    }
    'closed' { $S.ChatOpen = $false }
  }
}

function Step-Chat {
  $ev = $null
  $n = 0
  while ($n -lt 200 -and $chat.Events.TryDequeue([ref]$ev)) {
    $n++
    try { On-ChatEvent $ev[0] $ev[1] } catch { Log "event $($ev[0]) failed: $($_.Exception.Message)" }
  }
}

# ---------------------------------------------------------------- the hotkey
function On-HotKey {
  $S.PressedAt = [DateTime]::Now
  if ($S.State -eq 'listening') {
    # Tapped again while listening: send what was heard now.
    if ($S.Purpose -eq 'command') { $S.Hold = $false; Stop-Listening }
    return
  }
  Show-Popup
  if ($S.State -eq 'confirming') { return } # answer with the buttons, Y/N/A, or by voice
  if ($S.ChatOpen) { $chat.Cancel(); $S.ChatOpen = $false }
  Stop-Speaking
  $ui.Approval.Visibility = 'Collapsed'
  if ($S.Stt -eq 'off') { Set-State 'idle' 'Type and press Enter'; $ui.Input.SelectAll(); return }
  Start-Listening 'command'
}

# ---------------------------------------------------------------- tray icon
function New-TrayIcon {
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.TextRenderingHint = 'AntiAliasGridFit'
  $g.FillEllipse((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 20, 20, 24))), 1, 1, 30, 30)
  $font = New-Object System.Drawing.Font('Segoe UI', 15, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $fmt = New-Object System.Drawing.StringFormat
  $fmt.Alignment = 'Center'; $fmt.LineAlignment = 'Center'
  $letter = 'K'
  if ($Name) { $letter = $Name.Substring(0, 1).ToUpper() }
  $g.DrawString($letter, $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF(0, 1, 32, 32)), $fmt)
  $g.Dispose()
  $icon = New-Object System.Windows.Forms.NotifyIcon
  $icon.Icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
  $tip = "$Name"
  if ($S.HotKey) { $tip = "$Name ($($S.HotKey.Text) to talk)" }
  $icon.Text = $tip.Substring(0, [Math]::Min(63, $tip.Length))
  $menu = New-Object System.Windows.Forms.ContextMenuStrip
  [void]$menu.Items.Add("Talk to $Name", $null, { Show-Popup; if ($S.State -eq 'idle') { Start-Listening 'command' } })
  [void]$menu.Items.Add('Open the web chat', $null, { Start-Process "http://localhost:$Port" })
  [void]$menu.Items.Add('Quit', $null, { $window.Tag = 'quit'; $window.Close() })
  $icon.ContextMenuStrip = $menu
  $icon.add_MouseClick({ param($s, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Show-Popup } })
  $icon.Visible = $true
  return $icon
}

# ---------------------------------------------------------------- speech to text: which one
function Select-Stt {
  $S.SttNote = ''
  if ($SttMode -eq 'off') { $S.Stt = 'off'; return }
  if ($SttMode -eq 'voice-typing') { $S.Stt = 'voice-typing'; return }
  $why = $listener.Prepare()
  if (-not $why) { $S.Stt = 'offline'; return }
  Log "offline speech recognizer unavailable: $why"
  if ($SttMode -eq 'offline') { $S.Stt = 'off'; $S.SttNote = "No speech recognizer ($why). Type, or press Win+H to dictate."; return }
  # auto: Windows voice typing (Win+H) types into the box instead.
  $S.Stt = 'voice-typing'
}

# ---------------------------------------------------------------- self-test (CI): every piece, nothing shown
if ($SelfTest) {
  $failed = 0
  function Check([string]$what, [bool]$ok, [string]$detail) {
    if ($ok) { Write-Host "PASS  $what $detail" } else { Write-Host "FAIL  $what $detail"; $script:failed++ }
  }
  $hk = ConvertTo-HotKey 'Ctrl+Alt+Space'
  Check 'hotkey Ctrl+Alt+Space' ($null -ne $hk -and $hk.Vk -eq 0x20 -and $hk.Mods -eq 3) ''
  $hk2 = ConvertTo-HotKey 'Win+Shift+F9'
  Check 'hotkey Win+Shift+F9' ($null -ne $hk2 -and $hk2.Vk -eq 0x78 -and $hk2.Mods -eq 12) ''
  $hk3 = ConvertTo-HotKey 'Ctrl+Alt+K'
  Check 'hotkey Ctrl+Alt+K' ($null -ne $hk3 -and $hk3.Vk -eq 0x4B) ''
  Check 'a bare key is refused' ($null -eq (ConvertTo-HotKey 'Space')) ''
  Check 'nonsense is refused' ($null -eq (ConvertTo-HotKey 'Ctrl+Bogus')) ''
  $p = 'Hello there. This is 3.5 percent! And mor'
  $got = [KaiTalk.Sentences]::Take([ref]$p)
  Check 'sentences split' ($got.Count -eq 2 -and $got[0] -eq 'Hello there.' -and $got[1] -eq 'This is 3.5 percent!' -and $p -eq ' And mor') ($got -join ' | ')
  Check 'markdown is not read out' ([KaiTalk.Sentences]::ForSpeech('**Done.** See [the PR](https://x.y/1).') -eq 'Done. See the PR.') ''
  $helper = New-Object System.Windows.Interop.WindowInteropHelper $window
  $hwnd = $helper.EnsureHandle()
  Check 'window handle' ($hwnd -ne [IntPtr]::Zero) ''
  $hotkey = New-Object KaiTalk.HotKey
  $reg = $hotkey.Register($hwnd, $hk.Mods, $hk.Vk)
  Write-Host "INFO  hotkey registration: $reg (false only means another app holds Ctrl+Alt+Space here)"
  $hotkey.Dispose()
  Write-Host "INFO  recognizers: $([KaiTalk.Listener]::Recognizers() -join '; ')"
  Write-Host "INFO  offline listener: $(if (-not ($w = $listener.Prepare())) { 'ready' } else { $w })"
  $voices = @($synth.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name })
  Write-Host "INFO  voices: $($voices -join '; ')"
  $wav = Join-Path ([System.IO.Path]::GetTempPath()) 'kai-talk-selftest.wav'
  $s2 = New-Object System.Speech.Synthesis.SpeechSynthesizer
  try { $s2.SetOutputToWaveFile($wav); $s2.Speak('Testing the Windows voice.'); $s2.SetOutputToNull() } catch { Write-Host "INFO  speech synthesis: $($_.Exception.Message)" }
  $s2.Dispose()
  if ($voices.Count -gt 0) {
    Check 'speech synthesis' ((Test-Path $wav) -and (Get-Item $wav).Length -gt 4000) ''
    # Speech to text without a microphone: the recognizer listens to the voice we just recorded.
    Write-Host "INFO  offline recognizer on a recording: [$([KaiTalk.Listener]::RecognizeFile($wav))]"
  }
  if ($env:KAI_TALK_SELFTEST_URL) {
    $S.Stt = 'off'
    Send-Prompt 'hello'
    $deadline = [DateTime]::Now.AddSeconds(20)
    $approved = $false
    while ([DateTime]::Now -lt $deadline) {
      Step-Chat
      if ($S.ApprovalId -and -not $approved) { $approved = $true; Answer-Approval 'yes' '' }
      if (-not $S.ChatOpen -and $chat.Events.IsEmpty -and -not $chat.Running) { break }
      Start-Sleep -Milliseconds 50
    }
    Step-Chat
    Check 'chat streamed text' ($S.Streamed -match 'Hello there\.') "[$($S.Streamed)]"
    Check 'approval answered' $approved ''
    Check 'session kept' ($S.SessionId -eq 'selftest-session') "[$($S.SessionId)]"
    Check 'final reply shown' ($ui.Reply.Text -match 'All done') "[$($ui.Reply.Text)]"
    Check 'state after the turn' ($S.State -eq 'speaking') "[$($S.State)]"
    Check 'the status shows the name, not an event' ($ui.Status.Text -eq $Name) "[$($ui.Status.Text)]"
    # The engine going away is reported, not a crash.
    $Base = 'http://127.0.0.1:9'
    Send-Prompt 'anyone there?'
    $deadline = [DateTime]::Now.AddSeconds(20)
    while ([DateTime]::Now -lt $deadline -and $S.ChatOpen) { Step-Chat; Start-Sleep -Milliseconds 50 }
    Step-Chat
    Check 'engine offline is reported' ($S.State -eq 'offline') "[$($ui.Status.Text)]"
  }
  $listener.Dispose(); $synth.Dispose()
  if ($failed) { Write-Host "$failed check(s) failed"; exit 1 }
  Write-Host 'All checks passed.'
  exit 0
}

# ---------------------------------------------------------------- run
try {
  $helper = New-Object System.Windows.Interop.WindowInteropHelper $window
  $hwnd = $helper.EnsureHandle()
  $hotkey = New-Object KaiTalk.HotKey
  $hotkey.add_Pressed({ try { On-HotKey } catch { Log "hotkey: $($_.Exception.Message)" } })

  $wanted = ConvertTo-HotKey $HotkeyText
  $note = ''
  if (-not $wanted) { $note = "Couldn't read KAI_TALK_HOTKEY='$HotkeyText'. "; $wanted = ConvertTo-HotKey 'Ctrl+Alt+Space' }
  if ($hotkey.Register($hwnd, $wanted.Mods, $wanted.Vk)) { $S.HotKey = $wanted }
  else {
    $note += "$($wanted.Text) is taken by another app. "
    foreach ($alt in 'Ctrl+Alt+K', 'Ctrl+Shift+Space', 'Ctrl+Alt+J') {
      $c = ConvertTo-HotKey $alt
      if ($hotkey.Register($hwnd, $c.Mods, $c.Vk)) { $S.HotKey = $c; $note += "Using $alt instead (set KAI_TALK_HOTKEY to choose)."; break }
    }
    if (-not $S.HotKey) { $note += 'No hotkey: use the tray icon.' }
  }
  if ($note) { Log $note }

  Select-Stt
  if ($note) { $S.SttNote = ($note + ' ' + $S.SttNote).Trim() }
  Update-Hint
  Set-State 'idle' $Name
  Log "started: hotkey=$(if ($S.HotKey) { $S.HotKey.Text } else { 'none' }) stt=$($S.Stt) speak=$SpeakOn base=$Base"

  $tray = New-TrayIcon

  # ---- the window's own keys and buttons
  $ui.Input.add_PreviewKeyDown({
      param($s, $e)
      if ($e.Key -eq 'Return' -and -not ([System.Windows.Input.Keyboard]::Modifiers -band [System.Windows.Input.ModifierKeys]::Shift)) {
        $e.Handled = $true
        if ($S.State -eq 'confirming') { return }
        if ($S.State -eq 'listening') {
          if ($S.Stt -eq 'offline') { $listener.Cancel() }
          $S.Stopping = $false
        }
        Send-Prompt $ui.Input.Text
      }
    })
  $ui.Input.add_TextChanged({
      # Typing while it listens means he'd rather type: stop listening, keep what's there.
      if ($S.State -eq 'listening' -and $S.Stt -eq 'offline' -and $ui.Input.IsKeyboardFocused -and $ui.Input.Text -ne $listener.Text) {
        $listener.Cancel(); Set-State 'idle' 'Typing… Enter sends'
      }
    })
  $window.add_PreviewKeyDown({
      param($s, $e)
      if ($e.Key -eq 'Escape') {
        $e.Handled = $true
        if ($S.ApprovalId) { Answer-Approval 'no' '' }
        if ($S.ChatOpen) { $chat.Cancel(); $S.ChatOpen = $false }
        if ($S.Stt -eq 'offline') { $listener.Cancel() }
        Stop-Speaking
        Set-State 'idle' $Name
        Hide-Popup
        return
      }
      if ($S.State -eq 'confirming' -and -not $ui.Input.IsKeyboardFocused) {
        switch ($e.Key) {
          'Y' { $e.Handled = $true; Answer-Approval 'yes' 'Okay.' }
          'N' { $e.Handled = $true; Answer-Approval 'no' '' }
          'A' { $e.Handled = $true; Answer-Approval 'always' 'Always.' }
        }
      }
    })
  $ui.YesBtn.add_Click({ Answer-Approval 'yes' 'Okay.' })
  $ui.NoBtn.add_Click({ Answer-Approval 'no' '' })
  $ui.AlwaysBtn.add_Click({ Answer-Approval 'always' 'Always.' })
  $ui.CloseBtn.add_Click({ Stop-Speaking; if ($S.Stt -eq 'offline') { $listener.Cancel() }; if ($S.State -eq 'listening') { Set-State 'idle' $Name }; Hide-Popup })
  $ui.Card.add_MouseLeftButtonDown({ param($s, $e) if ($e.OriginalSource -is [System.Windows.Controls.Border]) { try { $window.DragMove() } catch { } } })
  $window.add_Closing({
      param($s, $e)
      if ($window.Tag -ne 'quit') { $e.Cancel = $true; Hide-Popup }
    })

  # ---- the heartbeat: speech, the engine's events, auto-hide
  $timer = New-Object System.Windows.Threading.DispatcherTimer
  $timer.Interval = [TimeSpan]::FromMilliseconds(60)
  $timer.add_Tick({
      try {
        if ($showSignal.WaitOne(0)) { Show-Popup }
        Step-Chat
        if ($S.State -eq 'listening') { Step-Listening }
        elseif ($S.State -eq 'confirming' -and $S.Purpose -eq 'confirm-pending' -and -not (Is-Speaking)) {
          # The question has been read out: listen for yes / no / always (with a microphone).
          if ($S.Stt -eq 'offline') { Start-Listening 'confirm'; $S.State = 'confirming'; $ui.Dot.Fill = $brush.listening; $ui.Status.Text = "Shall I $($S.ApprovalSummary)?  Say yes, no or always" }
          else { $S.Purpose = 'confirm-wait' }
        }
        elseif ($S.State -eq 'confirming' -and $S.Purpose -eq 'confirm') { Step-Listening }
        elseif ($S.State -eq 'speaking' -and -not $S.ChatOpen -and -not (Is-Speaking)) { Set-State 'idle' $Name }
        elseif ($S.State -eq 'idle' -and $window.IsVisible -and -not $window.IsMouseOver -and -not $ui.Input.IsKeyboardFocused -and ($ui.Reply.Text) -and ([DateTime]::Now - $S.IdleSince).TotalSeconds -gt 20) { Hide-Popup }
      } catch { Log "tick: $($_.Exception.Message)" }
    })
  $timer.Start()

  if ($Show) { Show-Popup }
  $app = New-Object System.Windows.Application
  $app.ShutdownMode = 'OnExplicitShutdown'
  $window.add_Closed({ $app.Shutdown() })
  [void]$app.Run()
} catch {
  Log "fatal: $($_.Exception.Message) $($_.ScriptStackTrace)"
  if (-not $SelfTest) { [void][System.Windows.MessageBox]::Show("$Name talk couldn't start: $($_.Exception.Message)`n`nLog: $LogFile", "$Name") }
  exit 1
} finally {
  if ($tray) { $tray.Visible = $false; $tray.Dispose() }
  if ($hotkey) { $hotkey.Dispose() }
  $listener.Dispose()
  $synth.Dispose()
}
