
param([string]$Out = "C:\Users\16400\xiom\ui-window.png", [string]$Proc = "XIOM")
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
$p = Get-Process -Name $Proc -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { Write-Output "NO_WINDOW"; exit 1 }
$h = $p.MainWindowHandle
[void][W]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 500
$r = New-Object W+RECT
[void][W]::GetWindowRect($h, [ref]$r)
$w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
$bmp = New-Object System.Drawing.Bitmap $w, $hh
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size $w,$hh))
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output ("RECT {0},{1} {2}x{3}" -f $r.Left,$r.Top,$w,$hh)
for ($y = 0; $y -lt 100; $y += 4) {
  $counts = @{}
  for ($x = 0; $x -lt $w; $x += 3) {
    $c = $bmp.GetPixel($x, $y)
    $k = "#{0:X2}{1:X2}{2:X2}" -f $c.R,$c.G,$c.B
    if ($counts.ContainsKey($k)) { $counts[$k]++ } else { $counts[$k] = 1 }
  }
  $top = ($counts.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 3 | ForEach-Object { "$($_.Key)x$($_.Value)" }) -join " "
  $distinct = $counts.Count
  Write-Output ("y={0,3} distinct={1,4} {2}" -f $y, $distinct, $top)
}
$g.Dispose(); $bmp.Dispose()
