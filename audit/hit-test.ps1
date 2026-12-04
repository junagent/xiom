
param([string]$Proc = "electron")
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class N {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; } }
"@
$p = Get-Process -Name $Proc -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$h = $p.MainWindowHandle
[void][N]::ShowWindow($h, 9)   # SW_RESTORE
Start-Sleep -Milliseconds 900
$r = New-Object N+RECT
[void][N]::GetWindowRect($h, [ref]$r)
Write-Output ("RECT {0},{1} {2}x{3}" -f $r.Left,$r.Top,($r.Right-$r.Left),($r.Bottom-$r.Top))
function Hit($sx,$sy) {
  $lp = [IntPtr](($sy -shl 16) -bor ($sx -band 0xFFFF))
  $v = [N]::SendMessage($h, 0x0084, [IntPtr]::Zero, $lp).ToInt64()
  return $v
}
$mid = $r.Left + [int](($r.Right-$r.Left)/2)
Write-Output ("strip-mid   = {0}" -f (Hit $mid ($r.Top+16)))
Write-Output ("strip-left  = {0}" -f (Hit ($r.Left+300) ($r.Top+16)))
Write-Output ("content-200 = {0}" -f (Hit $mid ($r.Top+200)))
Write-Output ("btn-close   = {0}" -f (Hit ($r.Right-22) ($r.Top+16)))
Write-Output ("btn-max     = {0}" -f (Hit ($r.Right-70) ($r.Top+16)))
Write-Output ("btn-min     = {0}" -f (Hit ($r.Right-118) ($r.Top+16)))
