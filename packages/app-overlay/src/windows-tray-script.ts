/*
 * The Windows tray icon: the counterpart of runtime/tray.py. It shows the agent's state (running, paused, stopped,
 * waiting for approval) from the run-state files and offers Stop, Pause and Resume. It writes only run/tray.state
 * (what it is showing) and removes run/tray.pid when the person quits it.
 *
 * As on the cards, Stop, Pause and Resume act only on a real mouse press: a low-level mouse hook marks injected
 * input, so the agent cannot resume itself through the menu. Keyboard and UI Automation activation are ignored.
 *
 * The handlers are plain script blocks in script scope on purpose: a closure made with GetNewClosure has its own
 * script scope and would never see the hook's flags. The text has no backtick and no dollar-brace.
 */

import { NATIVE_PS } from "@osseo/os-windows";

const HEAD = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
`;

const TRAY_PS = String.raw`
$script:Home_ = $env:OSSEO_TRAY_HOME
$script:Node = $env:OSSEO_TRAY_NODE
$script:Entry = $env:OSSEO_TRAY_ENTRY
$script:Run = Join-Path $script:Home_ 'run'
$script:Utf8 = New-Object System.Text.UTF8Encoding($false)
$script:PressGuard = @{ DownReal = $false; UpReal = $false }
$script:ItemPress = @{ Down = $false }
$script:State = ''

# Menu key to the fixed CLI arguments. Nothing here comes from input.
$script:Actions = @{ stop = 'agent stop'; pause = 'agent pause'; resume = 'agent resume --pause'; viewer = 'viewer start'; panel = 'panel' }

function Get-TrayState {
  if (Test-Path -LiteralPath (Join-Path $script:Run 'stop.requested')) { return 'stopped' }
  if (Test-Path -LiteralPath (Join-Path $script:Run 'pause.requested')) { return 'paused' }
  try {
    $record = Get-Content -Raw -LiteralPath (Join-Path $script:Run 'activity.json') | ConvertFrom-Json
    if ($record.phase -eq 'finished' -and $record.outcome -eq 'approval_required') { return 'approval' }
  } catch { }
  return 'running'
}

function Update-TrayState {
  $state = Get-TrayState
  if ($state -ceq $script:State) { return }
  $script:State = $state
  if ($state -ceq 'stopped') { $script:Icon.Icon = [System.Drawing.SystemIcons]::Error; $script:Icon.Text = 'Osseo: stopped' }
  elseif ($state -ceq 'paused') { $script:Icon.Icon = [System.Drawing.SystemIcons]::Shield; $script:Icon.Text = 'Osseo: paused' }
  elseif ($state -ceq 'approval') { $script:Icon.Icon = [System.Drawing.SystemIcons]::Warning; $script:Icon.Text = 'Osseo: waiting for approval' }
  else { $script:Icon.Icon = [System.Drawing.SystemIcons]::Information; $script:Icon.Text = 'Osseo: running' }
  try { [System.IO.File]::WriteAllText((Join-Path $script:Run 'tray.state'), $state, $script:Utf8) } catch { }
}

function Invoke-TrayAction([string]$key) {
  if (-not $script:Actions.ContainsKey($key)) { return }
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $script:Node
  $info.Arguments = '"' + $script:Entry + '" ' + $script:Actions[$key]
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.EnvironmentVariables['OSSEO_HOME'] = $script:Home_
  [void][System.Diagnostics.Process]::Start($info)
}

function Add-TrayItem($menu, [string]$label, [string]$key) {
  $item = New-Object System.Windows.Forms.ToolStripMenuItem($label)
  $item.Tag = $key
  $item.Add_MouseDown({ param($sender, $eventArgs) $script:ItemPress.Down = [bool]$script:PressGuard.DownReal })
  # Windows Forms raises Click before MouseUp, so the release is read from the hook, which has already seen it.
  # MouseUp comes last and clears the press; opening the menu clears it too, so a key press cannot reuse one.
  $item.Add_MouseUp({ param($sender, $eventArgs) $script:ItemPress.Down = $false })
  $item.Add_Click({
    param($sender, $eventArgs)
    $real = ($script:ItemPress.Down -and $script:PressGuard.UpReal)
    $script:ItemPress.Down = $false
    if ($real) { Invoke-TrayAction ([string]$sender.Tag) }
    else { $script:Icon.ShowBalloonTip(6000, 'Osseo', 'That click came from software, so it was ignored. In a terminal: osseo agent stop or osseo agent resume --pause.', [System.Windows.Forms.ToolTipIcon]::Warning) }
  })
  [void]$menu.Items.Add($item)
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
if ($script:Hook -eq [IntPtr]::Zero) { throw 'The tray cannot tell real clicks apart, so it does not start.' }

$script:Icon = New-Object System.Windows.Forms.NotifyIcon
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$menu.Add_Opening({ $script:ItemPress.Down = $false })
Add-TrayItem $menu 'Stop' 'stop'
Add-TrayItem $menu 'Pause' 'pause'
Add-TrayItem $menu 'Resume' 'resume'
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
Add-TrayItem $menu 'Open viewer' 'viewer'
Add-TrayItem $menu 'Open control panel' 'panel'
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$quit = New-Object System.Windows.Forms.ToolStripMenuItem('Quit tray')
$quit.Add_Click({
  Remove-Item -LiteralPath (Join-Path $script:Run 'tray.pid') -Force -ErrorAction SilentlyContinue
  $script:Icon.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})
[void]$menu.Items.Add($quit)
$script:Icon.ContextMenuStrip = $menu
Update-TrayState
$script:Icon.Visible = $true

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 2000
$timer.Add_Tick({ Update-TrayState })
$timer.Start()
try { [System.Windows.Forms.Application]::Run() }
finally {
  $script:Icon.Visible = $false
  $script:Icon.Dispose()
  [void][AhNative.Native]::UnhookWindowsHookEx($script:Hook)
}
`;

const trim = (text: string): string => text.replace(/^\r?\n/, "").replace(/\r?\n$/, "");

export const WINDOWS_TRAY_SCRIPT = [trim(HEAD), trim(NATIVE_PS), trim(TRAY_PS)].join("\r\n").replace(/\r?\n/g, "\r\n") + "\r\n";
