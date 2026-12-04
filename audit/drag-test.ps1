
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class M {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; } }
"@
$p = Get-Process -Name electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$h = $p.MainWindowHandle
$r = New-Object M+RECT
[void][M]::GetWindowRect($h, [ref]$r)
$before = "{0},{1}" -f $r.Left, $r.Top
$sx = $r.Left + 400; $sy = $r.Top + 16
[void][M]::SetCursorPos($sx, $sy)
Start-Sleep -Milliseconds 250
[M]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)   # LEFTDOWN
Start-Sleep -Milliseconds 150
for ($i = 1; $i -le 6; $i++) { [M]::mouse_event(0x0001, 10, 7, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 60 }
[M]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)   # LEFTUP
Start-Sleep -Milliseconds 400
$r2 = New-Object M+RECT
[void][M]::GetWindowRect($h, [ref]$r2)
$after = "{0},{1}" -f $r2.Left, $r2.Top
Write-Output ("before={0} after={1} dx={2} dy={3}" -f $before,$after,($r2.Left-$r.Left),($r2.Top-$r.Top))
# move it back
[void][M]::SetCursorPos($r2.Left + 400, $r2.Top + 16)
Start-Sleep -Milliseconds 200
[M]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 120
for ($i = 1; $i -le 6; $i++) { [M]::mouse_event(0x0001, -10, -7, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 60 }
[M]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 300
$r3 = New-Object M+RECT
[void][M]::GetWindowRect($h, [ref]$r3)
Write-Output ("restored={0},{1}" -f $r3.Left, $r3.Top)
