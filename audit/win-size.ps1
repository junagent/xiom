
param([int]$Cmd)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class S { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; } }
"@
$p = Get-Process -Name electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { Write-Output "NO_WINDOW"; exit 1 }
[void][S]::ShowWindow($p.MainWindowHandle, $Cmd)
Start-Sleep -Milliseconds 900
$r = New-Object S+RECT
[void][S]::GetWindowRect($p.MainWindowHandle, [ref]$r)
Write-Output ("RECT {0},{1} {2}x{3}" -f $r.Left,$r.Top,($r.Right-$r.Left),($r.Bottom-$r.Top))
