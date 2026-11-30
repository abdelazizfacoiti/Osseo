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
$script:ButtonPress = @{ Down = $false; Up = $false }
$script:FrameTime = [DateTime]::MinValue
$script:Actions = @{ pause = 'agent pause'; resume = 'agent resume --pause'; stop = 'agent stop' }

function Invoke-ViewerAction([string]$key) {
  if (-not $script:Actions.ContainsKey($key)) { return }
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $script:Node
  $info.Arguments = '"' + $script:Entry + '" ' + $script:Actions[$key]
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.EnvironmentVariables['OSSEO_HOME'] = $script:Home_
  [void][System.Diagnostics.Process]::Start($info)
}

function Get-ViewerStatus {
  if (Test-Path -LiteralPath (Join-Path $script:Run 'stop.requested')) { return 'Stopped' }
  if (Test-Path -LiteralPath (Join-Path $script:Run 'pause.requested')) { return 'Paused' }
  if (-not (Test-Path -LiteralPath $script:Frame)) { return 'Waiting for the agent' }
  return 'Running'
}

function Update-Viewer {
  $script:Status.Text = Get-ViewerStatus
  if (-not (Test-Path -LiteralPath $script:Frame)) { return }
  try {
    $time = (Get-Item -LiteralPath $script:Frame).LastWriteTimeUtc
    if ($time -eq $script:FrameTime) { return }
    # Read the bytes first: Image.FromFile would keep the file locked while the frame loop rewrites it.
    $bytes = [System.IO.File]::ReadAllBytes($script:Frame)
    $stream = New-Object System.IO.MemoryStream(,$bytes)
    $image = [System.Drawing.Image]::FromStream($stream)
    $old = $script:Picture.Image
    $script:Picture.Image = $image
    if ($null -ne $old) { $old.Dispose() }
    $script:FrameTime = $time
  } catch { }
}

function Add-ViewerButton($panel, [string]$label, [string]$key) {
  $button = New-Object System.Windows.Forms.Button
  $button.Text = $label
  $button.Tag = $key
  $button.Width = 90
  $button.Add_MouseDown({ param($sender, $eventArgs) $script:ButtonPress.Down = [bool]$script:PressGuard.DownReal })
  $button.Add_MouseUp({ param($sender, $eventArgs) $script:ButtonPress.Up = [bool]$script:PressGuard.UpReal })
  $button.Add_Click({
    param($sender, $eventArgs)
    $real = ($script:ButtonPress.Down -and $script:ButtonPress.Up)
    $script:ButtonPress.Down = $false
    $script:ButtonPress.Up = $false
    if ($real) { Invoke-ViewerAction ([string]$sender.Tag) }
    else { $script:Status.Text = 'That click came from software, so it was ignored.' }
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
$form.Size = New-Object System.Drawing.Size(720, 520)
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(40, 40)
$script:Picture = New-Object System.Windows.Forms.PictureBox
$script:Picture.Dock = 'Fill'
$script:Picture.SizeMode = 'Zoom'
$script:Picture.BackColor = [System.Drawing.Color]::FromArgb(24, 24, 27)
$bar = New-Object System.Windows.Forms.FlowLayoutPanel
$bar.Dock = 'Bottom'
$bar.Height = 40
$bar.Padding = New-Object System.Windows.Forms.Padding(6)
Add-ViewerButton $bar 'Pause' 'pause'
Add-ViewerButton $bar 'Resume' 'resume'
Add-ViewerButton $bar 'Stop' 'stop'
$script:Status = New-Object System.Windows.Forms.Label
$script:Status.AutoSize = $true
$script:Status.Padding = New-Object System.Windows.Forms.Padding(10, 6, 0, 0)
[void]$bar.Controls.Add($script:Status)
$form.Controls.Add($script:Picture)
$form.Controls.Add($bar)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 500
$timer.Add_Tick({
  if (Test-Path -LiteralPath (Join-Path $script:Run 'viewer.stop')) { $form.Close(); return }
  Update-Viewer
})
$timer.Start()
Update-Viewer
try { [System.Windows.Forms.Application]::Run($form) }
finally { [void][AhNative.Native]::UnhookWindowsHookEx($script:Hook) }
`;

const trim = (text: string): string => text.replace(/^\r?\n/, "").replace(/\r?\n$/, "");

export const WINDOWS_VIEWER_SCRIPT = [trim(HEAD), trim(NATIVE_PS), trim(VIEWER_PS)].join("\r\n").replace(/\r?\n/g, "\r\n") + "\r\n";
