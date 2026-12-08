/*
 * The Windows viewer: the counterpart of runtime/viewer.py. A small window on the person's own screen that shows
 * the agent's background desktop (a picture file the frame loop rewrites about twice a second) with Pause, Resume
 * and Stop. It only reads files, and it runs fixed `osseo agent ...` commands.
 *
 * As on the cards and the tray, a button acts only on a real mouse press (a low-level mouse hook marks injected
 * input), so the agent cannot resume itself through the viewer. Handlers stay plain script blocks in script scope:
 * a closure made with GetNewClosure has its own script scope and would never see the hook's flags. The text has no
 * backtick and no dollar-brace.
 */

import { NATIVE_PS } from "@osseo/os-windows";

const HEAD = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
`;

const VIEWER_PS = String.raw`
$script:Home_ = $env:OSSEO_VIEWER_HOME
$script:Node = $env:OSSEO_VIEWER_NODE
$script:Entry = $env:OSSEO_VIEWER_ENTRY
$script:Frame = $env:OSSEO_VIEWER_FRAME
$script:Run = Join-Path $script:Home_ 'run'
$script:PressGuard = @{ DownReal = $false; UpReal = $false }
$script:ButtonPress = @{ Down = $false }
$script:NoticeUntil = [DateTime]::MinValue
$script:FrameTime = [DateTime]::MinValue
$script:FrameInfo = Join-Path (Split-Path -Parent $script:Frame) 'frame.json'
$script:GuideFile = Join-Path (Split-Path -Parent $script:Frame) 'guide.json'
$script:GuideTime = [DateTime]::MinValue
$script:Guide = $null
$script:Placed = $null
$script:Actions = @{ pause = 'agent pause'; resume = 'agent resume --pause'; stop = 'agent stop'; settings = 'panel' }
# With the agent's session known, Pause, Resume and Stop act on that agent only, as on Linux.
$script:AgentActions = @{ pause = 'agent pause --session '; resume = 'agent resume --session '; stop = 'agent stop --session ' }
$script:Desktop = [string]$env:OSSEO_VIEWER_DESKTOP
$script:Session = $null
# The agents window: one window for every hidden desktop. A tile per agent; clicking one shows it whole.
$script:Root = [string]$env:OSSEO_VIEWER_ROOT
$script:Tiles = @{}
$script:EmptySince = $null
$script:Alone = $false

# The session whose record (run/background-displays/<session>.json) names this viewer's hidden desktop.
function Find-ViewerSession {
  $folder = Join-Path $script:Run 'background-displays'
  if (-not (Test-Path -LiteralPath $folder)) { return $null }
  foreach ($file in Get-ChildItem -LiteralPath $folder -Filter '*.json' -File -ErrorAction SilentlyContinue) {
    try { $record = (Read-SharedText $file.FullName) | ConvertFrom-Json } catch { continue }
    $id = [string]$record.sessionId
    if ([string]$record.display -ceq $script:Desktop -and $id -match '^[A-Za-z0-9._:-]{1,120}$') { return $id }
  }
  return $null
}

# A flag set for everyone, for this agent, or for the session a lane belongs to.
function Test-ViewerFlag([string]$name) {
  if (Test-Path -LiteralPath (Join-Path $script:Run $name)) { return $true }
  if ($null -eq $script:Session) { return $false }
  $ids = @($script:Session)
  if ($script:Session -match '^(.+)\.lane[0-9]+$') { $ids += $Matches[1] }
  foreach ($id in $ids) {
    $folder = Join-Path (Join-Path $script:Run 'sessions') ($id -replace '[^A-Za-z0-9._-]', '_')
    if (Test-Path -LiteralPath (Join-Path $folder $name)) { return $true }
  }
  return $false
}

function Invoke-ViewerAction([string]$key) {
  if (-not $script:Actions.ContainsKey($key)) { return }
  $arguments = $script:Actions[$key]
  if ($null -ne $script:Session -and $script:AgentActions.ContainsKey($key)) { $arguments = $script:AgentActions[$key] + $script:Session }
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $script:Node
  $info.Arguments = '"' + $script:Entry + '" ' + $arguments
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.EnvironmentVariables['OSSEO_HOME'] = $script:Home_
  [void][System.Diagnostics.Process]::Start($info)
}

function Get-ViewerStatus {
  if ($null -eq $script:Session) { $script:Session = Find-ViewerSession }
  if (Test-ViewerFlag 'stop.requested') { return 'Stopped' }
  if (Test-ViewerFlag 'pause.requested') { return 'Paused' }
  if (-not (Test-Path -LiteralPath $script:Frame)) { return 'Waiting for the agent' }
  return 'Running'
}

# Guide marks: the server writes guide.json for a window of the hidden desktop; they are drawn when the picture
# is of that window (frame.json says which and where it is) and until they expire.
function Update-Guide {
  $time = [DateTime]::MinValue
  if (Test-Path -LiteralPath $script:GuideFile) { $time = (Get-Item -LiteralPath $script:GuideFile).LastWriteTimeUtc }
  if ($time -ne $script:GuideTime) {
    $script:GuideTime = $time
    $script:Guide = $null
    if ($time -ne [DateTime]::MinValue) { try { $script:Guide = (Read-SharedText $script:GuideFile) | ConvertFrom-Json } catch { } }
    $script:Picture.Invalidate()
  }
  if ($null -ne $script:Guide) {
    try { if ([DateTime]::Parse([string]$script:Guide.expiresAt).ToUniversalTime() -lt [DateTime]::UtcNow) { $script:Guide = $null; $script:Picture.Invalidate() } } catch { }
  }
}
# A real click on the picture while a guide is shown: tell Osseo where on the hidden desktop it landed. The server
# passes it to the app when it is inside a marked box. Injected clicks are ignored, as on the buttons.
function Send-GuideClick([int]$mouseX, [int]$mouseY) {
  if ($null -eq $script:Guide -or $null -eq $script:Placed -or $null -eq $script:Picture.Image) { return }
  if ([string]$script:Guide.hwnd -ne [string]$script:Placed.hwnd) { return }
  if (-not ($script:PressGuard.DownReal -and $script:PressGuard.UpReal)) { $script:Status.Text = 'That click came from software, so it was ignored.'; return }
  $image = $script:Picture.Image
  $box = $script:Picture.ClientSize
  $scale = [Math]::Min($box.Width / $image.Width, $box.Height / $image.Height)
  $left = ($box.Width - $image.Width * $scale) / 2
  $top = ($box.Height - $image.Height * $scale) / 2
  $x = [int][Math]::Round([double]$script:Placed.x + ($mouseX - $left) / $scale)
  $y = [int][Math]::Round([double]$script:Placed.y + ($mouseY - $top) / $scale)
  $desktop = $script:Desktop
  if ($desktop -notmatch '^osseo-bg-[0-9]{1,10}$') { return }
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $script:Node
  $info.Arguments = '"' + $script:Entry + '" viewer guide-click --desktop ' + $desktop + ' --x ' + $x + ' --y ' + $y
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.EnvironmentVariables['OSSEO_HOME'] = $script:Home_
  [void][System.Diagnostics.Process]::Start($info)
}
function Draw-Guide($graphics) {
  if ($null -eq $script:Guide -or $null -eq $script:Placed -or $null -eq $script:Picture.Image) { return }
  if ([string]$script:Guide.hwnd -ne [string]$script:Placed.hwnd) { return }
  $image = $script:Picture.Image
  $box = $script:Picture.ClientSize
  $scale = [Math]::Min($box.Width / $image.Width, $box.Height / $image.Height)
  $left = ($box.Width - $image.Width * $scale) / 2
  $top = ($box.Height - $image.Height * $scale) / 2
  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(245, 158, 11), 3)
  $font = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)
  $back = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(230, 24, 24, 27))
  $ink = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  try {
    foreach ($mark in @($script:Guide.marks)) {
      $x = $left + ([double]$mark.x - [double]$script:Placed.x) * $scale
      $y = $top + ([double]$mark.y - [double]$script:Placed.y) * $scale
      $w = [Math]::Max(4, [double]$mark.width * $scale)
      $h = [Math]::Max(4, [double]$mark.height * $scale)
      $graphics.DrawRectangle($pen, [single]$x, [single]$y, [single]$w, [single]$h)
      $text = [string]$mark.text
      $size = $graphics.MeasureString($text, $font)
      $ty = $y + $h + 4
      if ($ty + $size.Height -gt $box.Height) { $ty = $y - $size.Height - 4 }
      $graphics.FillRectangle($back, [single]$x, [single]$ty, [single]($size.Width + 8), [single]($size.Height + 4))
      $graphics.DrawString($text, $font, $ink, [single]($x + 4), [single]($ty + 2))
    }
  } finally { $pen.Dispose(); $font.Dispose(); $back.Dispose(); $ink.Dispose() }
}
# Reads a file the server or the frame loop may replace at any moment: sharing delete and write, so reading never
# makes their rename or remove fail.
function Read-SharedBytes([string]$file) {
  $stream = New-Object System.IO.FileStream($file, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]'ReadWrite, Delete')
  try {
    $memory = New-Object System.IO.MemoryStream
    $stream.CopyTo($memory)
    return ,$memory.ToArray()
  } finally { $stream.Dispose() }
}
function Read-SharedText([string]$file) { return [System.Text.Encoding]::UTF8.GetString((Read-SharedBytes $file)) }

# Every recorded hidden desktop, with the words for its tile. Only names Osseo makes are taken.
function Get-ViewerAgents {
  $folder = Join-Path $script:Run 'background-displays'
  $agents = @()
  if (-not (Test-Path -LiteralPath $folder)) { return $agents }
  foreach ($file in Get-ChildItem -LiteralPath $folder -Filter '*.json' -File -ErrorAction SilentlyContinue | Sort-Object Name) {
    try { $record = (Read-SharedText $file.FullName) | ConvertFrom-Json } catch { continue }
    $display = [string]$record.display
    if ($display -notmatch '^osseo-bg-[0-9]{1,10}$') { continue }
    $words = @([string]$record.client, [string]$record.windowTitle) | Where-Object { $_ }
    $doing = ''
    if ($null -ne $record.activity) { $doing = ([string]$record.activity.label) + ' (' + ([string]$record.activity.outcome) + ')' }
    $agents += @{ Display = $display; Title = ($words -join ' - '); Doing = $doing }
  }
  return $agents
}

# Show one desktop whole (its name), or the tiles (empty).
function Select-ViewerDesktop([string]$desktop) {
  $script:Desktop = $desktop
  $script:Session = $null
  $folder = Join-Path $script:Root $desktop
  $script:Frame = Join-Path $folder 'frame.png'
  $script:FrameInfo = Join-Path $folder 'frame.json'
  $script:GuideFile = Join-Path $folder 'guide.json'
  $script:FrameTime = [DateTime]::MinValue
  $script:GuideTime = [DateTime]::MinValue
  $script:Guide = $null
  $script:Placed = $null
  if ($null -ne $script:Picture.Image) { $old = $script:Picture.Image; $script:Picture.Image = $null; $old.Dispose() }
  $script:Picture.Visible = ($desktop -ne '')
  $script:Grid.Visible = ($desktop -eq '')
}

function Set-TilePicture($tile, [string]$file) {
  if (-not (Test-Path -LiteralPath $file)) { return }
  try {
    $time = (Get-Item -LiteralPath $file).LastWriteTimeUtc
    if ($time -eq $tile.Time) { return }
    $stream = New-Object System.IO.MemoryStream(,(Read-SharedBytes $file))
    $old = $tile.Picture.Image
    $tile.Picture.Image = [System.Drawing.Image]::FromStream($stream)
    if ($null -ne $old) { $old.Dispose() }
    $tile.Time = $time
  } catch { }
}

function Add-ViewerTile([string]$display) {
  $panel = New-Object System.Windows.Forms.Panel
  $panel.Size = New-Object System.Drawing.Size(330, 250)
  $picture = New-Object System.Windows.Forms.PictureBox
  $picture.Size = New-Object System.Drawing.Size(320, 200)
  $picture.Location = New-Object System.Drawing.Point(5, 5)
  $picture.SizeMode = 'Zoom'
  $picture.BackColor = [System.Drawing.Color]::FromArgb(24, 24, 27)
  $picture.Cursor = [System.Windows.Forms.Cursors]::Hand
  $picture.Tag = $display
  # Looking at an agent changes nothing, so any click may do it.
  $picture.Add_Click({ param($sender, $eventArgs) try { $script:Alone = $false; Select-ViewerDesktop ([string]$sender.Tag); Update-Viewer } catch { } })
  $label = New-Object System.Windows.Forms.Label
  $label.Location = New-Object System.Drawing.Point(5, 208)
  $label.Size = New-Object System.Drawing.Size(320, 36)
  [void]$panel.Controls.Add($picture)
  [void]$panel.Controls.Add($label)
  [void]$script:Grid.Controls.Add($panel)
  $script:Tiles[$display] = @{ Panel = $panel; Picture = $picture; Label = $label; Time = [DateTime]::MinValue }
}

# Keeps the tiles equal to the records. One agent is shown whole; a desktop waiting with guide marks comes forward.
function Update-ViewerAgents {
  $agents = @(Get-ViewerAgents)
  $names = @($agents | ForEach-Object { $_.Display })
  foreach ($gone in @($script:Tiles.Keys | Where-Object { $names -notcontains $_ })) {
    $script:Grid.Controls.Remove($script:Tiles[$gone].Panel)
    $script:Tiles[$gone].Panel.Dispose()
    $script:Tiles.Remove($gone)
  }
  foreach ($agent in $agents) { if (-not $script:Tiles.ContainsKey($agent.Display)) { Add-ViewerTile $agent.Display } }
  if ($script:Desktop -ne '' -and $names -notcontains $script:Desktop) { Select-ViewerDesktop '' }
  # Shown whole only because it was alone: when another agent appears, back to the tiles.
  if ($script:Alone -and $names.Count -gt 1) { $script:Alone = $false; Select-ViewerDesktop '' }
  if ($script:Desktop -eq '' -and $names.Count -eq 1) { Select-ViewerDesktop $names[0]; $script:Alone = $true }
  if ($script:Desktop -eq '') {
    foreach ($agent in $agents) {
      if (Test-Path -LiteralPath (Join-Path (Join-Path $script:Root $agent.Display) 'guide.json')) { Select-ViewerDesktop $agent.Display; break }
    }
  }
  $script:Back.Visible = ($script:Desktop -ne '' -and $names.Count -gt 1)
  if ($script:Desktop -eq '') {
    foreach ($agent in $agents) {
      $tile = $script:Tiles[$agent.Display]
      $tile.Label.Text = $agent.Title + [Environment]::NewLine + $agent.Doing
      Set-TilePicture $tile (Join-Path (Join-Path $script:Root $agent.Display) 'frame.png')
    }
  }
  # As on Linux: the window closes by itself a minute after the last agent is gone.
  if ($names.Count -gt 0) { $script:EmptySince = $null }
  elseif ($null -eq $script:EmptySince) { $script:EmptySince = [DateTime]::UtcNow }
  elseif (([DateTime]::UtcNow - $script:EmptySince).TotalSeconds -ge 60) { $form.Close() }
  return $names.Count
}

function Update-Viewer {
  if ($script:Root -ne '') {
    $count = Update-ViewerAgents
    if ($script:Desktop -eq '') {
      if (Test-Path -LiteralPath (Join-Path $script:Run 'stop.requested')) { $script:Status.Text = 'Stopped' }
      elseif (Test-Path -LiteralPath (Join-Path $script:Run 'pause.requested')) { $script:Status.Text = 'Paused' }
      else { $script:Status.Text = [string]$count + ' agents. The buttons act on all of them.' }
      return
    }
  }
  $script:Status.Text = Get-ViewerStatus
  Update-Guide
  if (-not (Test-Path -LiteralPath $script:Frame)) { return }
  try {
    $time = (Get-Item -LiteralPath $script:Frame).LastWriteTimeUtc
    if ($time -eq $script:FrameTime) { return }
    # Read the bytes first: Image.FromFile would keep the file locked while the frame loop rewrites it.
    $bytes = (Read-SharedBytes $script:Frame)
    $stream = New-Object System.IO.MemoryStream(,$bytes)
    $image = [System.Drawing.Image]::FromStream($stream)
    $old = $script:Picture.Image
    $script:Picture.Image = $image
    if ($null -ne $old) { $old.Dispose() }
    $script:Placed = $null
    try { $script:Placed = (Read-SharedText $script:FrameInfo) | ConvertFrom-Json } catch { }
    $script:FrameTime = $time
  } catch { }
}

function Add-ViewerButton($panel, [string]$label, [string]$key) {
  $button = New-Object System.Windows.Forms.Button
  $button.Text = $label
  $button.Tag = $key
  $button.Width = 90
  # Windows Forms raises Click before MouseUp, so the release is read from the hook, which has already seen it.
  # MouseUp comes last and clears the press, so a key press can never reuse an earlier real one.
  $button.Add_MouseDown({ param($sender, $eventArgs) $script:ButtonPress.Down = [bool]$script:PressGuard.DownReal })
  $button.Add_MouseUp({ param($sender, $eventArgs) $script:ButtonPress.Down = $false })
  $button.Add_Click({
    param($sender, $eventArgs)
    $real = ($eventArgs -is [System.Windows.Forms.MouseEventArgs]) -and $script:ButtonPress.Down -and $script:PressGuard.UpReal
    $script:ButtonPress.Down = $false
    if ($real) { Invoke-ViewerAction ([string]$sender.Tag) }
    else {
      # Kept for a few seconds: the half-second refresh would otherwise wipe it before anyone reads it.
      $script:NoticeUntil = [DateTime]::UtcNow.AddSeconds(5)
      $script:Status.Text = 'That click came from software, so it was ignored.'
    }
  })
  [void]$panel.Controls.Add($button)
}

$script:HookProc = [AhNative.LowLevelMouseProc]{
  param([int]$nCode, [IntPtr]$wParam, [IntPtr]$lParam)
  try {
    if ($nCode -ge 0) {
      $message = $wParam.ToInt32()
      if ($message -eq 0x0201 -or $message -eq 0x0202) {
        $flags = [System.Runtime.InteropServices.Marshal]::ReadInt32($lParam, 12)
        $real = (([uint32]$flags -band [uint32]3) -eq 0)
        if ($message -eq 0x0201) { $script:PressGuard.DownReal = $real } else { $script:PressGuard.UpReal = $real }
      }
    }
  } catch { }
  return [AhNative.Native]::CallNextHookEx($script:Hook, $nCode, $wParam, $lParam)
}
$script:Hook = [AhNative.Native]::SetWindowsHookExW(14, $script:HookProc, [AhNative.Native]::GetModuleHandleW($null), [uint32]0)
if ($script:Hook -eq [IntPtr]::Zero) { throw 'The viewer cannot tell real clicks apart, so it does not start.' }

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Osseo viewer'
if ($env:OSSEO_VIEWER_TITLE) { $form.Text = [string]$env:OSSEO_VIEWER_TITLE }
$form.Size = New-Object System.Drawing.Size(720, 520)
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(40, 40)
$script:Picture = New-Object System.Windows.Forms.PictureBox
$script:Picture.Dock = 'Fill'
$script:Picture.SizeMode = 'Zoom'
$script:Picture.BackColor = [System.Drawing.Color]::FromArgb(24, 24, 27)
$script:Picture.Add_MouseUp({ param($sender, $eventArgs) try { if ($eventArgs.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Send-GuideClick $eventArgs.X $eventArgs.Y } } catch { } })
$script:Picture.Add_Paint({ param($sender, $eventArgs) try { Draw-Guide $eventArgs.Graphics } catch { } })
$bar = New-Object System.Windows.Forms.FlowLayoutPanel
$bar.Dock = 'Bottom'
$bar.Height = 40
$bar.Padding = New-Object System.Windows.Forms.Padding(6)
$script:Back = New-Object System.Windows.Forms.Button
$script:Back.Text = 'Back'
$script:Back.Width = 70
$script:Back.Visible = $false
$script:Back.Add_Click({ try { Select-ViewerDesktop ''; Update-Viewer } catch { } })
[void]$bar.Controls.Add($script:Back)
Add-ViewerButton $bar 'Pause' 'pause'
Add-ViewerButton $bar 'Resume' 'resume'
Add-ViewerButton $bar 'Stop' 'stop'
Add-ViewerButton $bar 'Settings' 'settings'
$script:Status = New-Object System.Windows.Forms.Label
$script:Status.AutoSize = $true
$script:Status.Padding = New-Object System.Windows.Forms.Padding(10, 6, 0, 0)
[void]$bar.Controls.Add($script:Status)
$script:Grid = New-Object System.Windows.Forms.FlowLayoutPanel
$script:Grid.Dock = 'Fill'
$script:Grid.AutoScroll = $true
$script:Grid.Visible = $false
$form.Controls.Add($script:Picture)
$form.Controls.Add($script:Grid)
$form.Controls.Add($bar)
if ($script:Root -ne '') { Select-ViewerDesktop '' }

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 500
$timer.Add_Tick({
  if (Test-Path -LiteralPath (Join-Path $script:Run 'viewer.stop')) { $form.Close(); return }
  $notice = $script:Status.Text
  Update-Viewer
  if ([DateTime]::UtcNow -lt $script:NoticeUntil) { $script:Status.Text = $notice }
})
$timer.Start()
Update-Viewer
try { [System.Windows.Forms.Application]::Run($form) }
finally { [void][AhNative.Native]::UnhookWindowsHookEx($script:Hook) }
`;

const trim = (text: string): string => text.replace(/^\r?\n/, "").replace(/\r?\n$/, "");

export const WINDOWS_VIEWER_SCRIPT = [trim(HEAD), trim(NATIVE_PS), trim(VIEWER_PS)].join("\r\n").replace(/\r?\n/g, "\r\n") + "\r\n";
