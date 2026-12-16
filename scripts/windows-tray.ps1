param(
  [switch]$NotifyOnly,
  [string]$Url = 'http://127.0.0.1:4173',
  [int]$ParentPid = 0,
  [string]$NodeExe = 'node',
  [string]$TrayActionScript = '',
  [string]$RepoRoot = '',
  [string]$DataDir = '',
  [int]$Port = 4173,
  [string]$StopFile = '',
  [string]$NotifyTitle = 'Unified Marketplace Search',
  [string]$NotifyMessage = '',
  [string]$LogFile = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

if (-not ([System.Management.Automation.PSTypeName]'UmsNativeMethods').Type) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class UmsNativeMethods {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool DestroyIcon(IntPtr hIcon);
}
'@
}

function New-MagnifyingGlassIcon {
  try {
    $bitmap = New-Object System.Drawing.Bitmap 32, 32
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $graphics.Clear([System.Drawing.Color]::Transparent)

    $bgBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(245, 30, 41, 59))
    $graphics.FillEllipse($bgBrush, 1, 1, 30, 30)

    $font = New-Object System.Drawing.Font('Segoe UI Emoji', 15, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
    $fgBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
    $format = New-Object System.Drawing.StringFormat
    $format.Alignment = [System.Drawing.StringAlignment]::Center
    $format.LineAlignment = [System.Drawing.StringAlignment]::Center

    $glyph = [System.Char]::ConvertFromUtf32(0x1F50D)
    $rect = New-Object System.Drawing.RectangleF(0, 1, 32, 31)
    $graphics.DrawString($glyph, $font, $fgBrush, $rect, $format)

    $hIcon = $bitmap.GetHicon()
    $icon = [System.Drawing.Icon]::FromHandle($hIcon)

    $format.Dispose()
    $fgBrush.Dispose()
    $font.Dispose()
    $bgBrush.Dispose()
    $graphics.Dispose()
    $bitmap.Dispose()

    return @{
      Icon = $icon
      Handle = $hIcon
    }
  } catch {
    return @{
      Icon = [System.Drawing.SystemIcons]::Application
      Handle = [IntPtr]::Zero
    }
  }
}

function Invoke-TrayEndpoint {
  param([string]$EndpointUrl)
  try {
    $request = [System.Net.WebRequest]::Create($EndpointUrl)
    $request.Method = 'POST'
    $request.ContentLength = 0
    $request.Timeout = 2000
    $response = $request.GetResponse()
    $response.Close()
  } catch {
    # Ignore transient connection errors if server is stopping.
  }
}

function Start-DetachedTrayAction {
  param([string]$ActionName)
  if (-not $TrayActionScript) { return }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $NodeExe
  $psi.Arguments = "`"$TrayActionScript`" $ActionName --url `"$Url`" --pid $ParentPid --repo-root `"$RepoRoot`" --data-dir `"$DataDir`""
  $psi.WorkingDirectory = $RepoRoot
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
  [void][System.Diagnostics.Process]::Start($psi)
}

$iconData = New-MagnifyingGlassIcon
$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$notifyIcon.Icon = $iconData.Icon

$script:cleanedUp = $false
function Close-TrayHost {
  if ($script:cleanedUp) { return }
  $script:cleanedUp = $true
  try {
    $notifyIcon.Visible = $false
    $notifyIcon.Dispose()
  } catch {}
  if ($iconData.Handle -ne [IntPtr]::Zero) {
    try { [void][UmsNativeMethods]::DestroyIcon($iconData.Handle) } catch {}
  }
  if ($StopFile -and (Test-Path -LiteralPath $StopFile)) {
    try { Remove-Item -LiteralPath $StopFile -Force } catch {}
  }
  [System.Windows.Forms.Application]::Exit()
}

if ($NotifyOnly) {
  $notifyIcon.Text = 'Unified Marketplace Search'
  $notifyIcon.Visible = $true

  if ($LogFile -and (Test-Path -LiteralPath $LogFile)) {
    $notifyIcon.add_BalloonTipClicked({
      try { Start-Process -FilePath $LogFile } catch {}
      Close-TrayHost
    })
  }
  $notifyIcon.add_BalloonTipClosed({
    Close-TrayHost
  })

  $fallbackTimer = New-Object System.Windows.Forms.Timer
  $fallbackTimer.Interval = 7000
  $fallbackTimer.add_Tick({
    $fallbackTimer.Stop()
    Close-TrayHost
  })
  $fallbackTimer.Start()

  $notifyIcon.ShowBalloonTip(6000, $NotifyTitle, $NotifyMessage, [System.Windows.Forms.ToolTipIcon]::Error)
  [System.Windows.Forms.Application]::Run()
  exit 0
}

$tooltipText = "Unified Marketplace Search (127.0.0.1:$Port)"
if ($tooltipText.Length -gt 63) {
  $tooltipText = $tooltipText.Substring(0, 63)
}
$notifyIcon.Text = $tooltipText

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$openRefsItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Open References Folder'
$separator = New-Object System.Windows.Forms.ToolStripSeparator
$restartItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Restart'
$rebuildItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Rebuild'
$quitItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Quit'

$openRefsItem.add_Click({
  Invoke-TrayEndpoint "$Url/api/system/open-references-folder"
})

$triggerLifecycleAction = {
  param([string]$ActionName)
  $openRefsItem.Enabled = $false
  $restartItem.Enabled = $false
  $rebuildItem.Enabled = $false
  $quitItem.Enabled = $false
  Start-DetachedTrayAction $ActionName
  Close-TrayHost
}

$restartItem.add_Click({ & $triggerLifecycleAction 'restart' })
$rebuildItem.add_Click({ & $triggerLifecycleAction 'rebuild' })
$quitItem.add_Click({ & $triggerLifecycleAction 'quit' })

[void]$menu.Items.Add($openRefsItem)
[void]$menu.Items.Add($separator)
[void]$menu.Items.Add($restartItem)
[void]$menu.Items.Add($rebuildItem)
[void]$menu.Items.Add($quitItem)

$notifyIcon.ContextMenuStrip = $menu
$notifyIcon.add_MouseClick({
  param($sender, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    Invoke-TrayEndpoint "$Url/api/system/open-app"
  }
})

$watchdogTimer = New-Object System.Windows.Forms.Timer
$watchdogTimer.Interval = 250
$watchdogTimer.add_Tick({
  if ($StopFile -and (Test-Path -LiteralPath $StopFile)) {
    $watchdogTimer.Stop()
    Close-TrayHost
    return
  }
  if ($ParentPid -gt 0) {
    $parentProc = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
    if ($null -eq $parentProc) {
      $watchdogTimer.Stop()
      Close-TrayHost
    }
  }
})
$watchdogTimer.Start()

$notifyIcon.Visible = $true
[System.Windows.Forms.Application]::Run()
