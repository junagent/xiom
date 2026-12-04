
param([string]$Proc = "XIOM")
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class C { [DllImport("user32.dll")] public static extern IntPtr PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); }
"@
$p = Get-Process -Name $Proc -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { Write-Output "NO_WINDOW"; exit 1 }
[void][C]::PostMessage($p.MainWindowHandle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
Start-Sleep -Milliseconds 1200
$q = Get-Process -Name $Proc -ErrorAction SilentlyContinue
$visible = ($q | Where-Object { $_.MainWindowHandle -ne 0 } | Measure-Object).Count
Write-Output ("procs={0} visibleWindows={1}" -f ($q | Measure-Object).Count, $visible)
