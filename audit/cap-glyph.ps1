param([string]$Proc = "XIOM", [string]$Out = "C:\Users\16400\xiom\audit\caption-glyph.png", [int]$Band = 32, [int]$Wide = 152)
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WG {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
$p = Get-Process -Name $Proc -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { Write-Output "NO_WINDOW"; exit 1 }
$h = $p.MainWindowHandle
[void][WG]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 600
$r = New-Object WG+RECT
[void][WG]::GetWindowRect($h, [ref]$r)
$w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
$bmp = New-Object System.Drawing.Bitmap $w, $hh
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size $w,$hh))
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output ("RECT {0},{1} {2}x{3}" -f $r.Left,$r.Top,$w,$hh)
$off = 8
$x0 = $w - $off - $Wide
$y0 = $off
$counts = @{}
for ($y = $y0; $y -lt ($y0 + $Band); $y++) {
  for ($x = $x0; $x -lt ($w - $off); $x++) {
    $c = $bmp.GetPixel($x, $y)
    $k = "#{0:X2}{1:X2}{2:X2}" -f $c.R,$c.G,$c.B
    if ($counts.ContainsKey($k)) { $counts[$k]++ } else { $counts[$k] = 1 }
  }
}
$sorted = $counts.GetEnumerator() | Sort-Object Value -Descending
Write-Output ("REGION x{0}..{1} y{2}..{3} distinct={4}" -f $x0, ($w-$off), $y0, ($y0+$Band-1), $counts.Count)
$i = 0
foreach ($e in $sorted) {
  if ($i -ge 6) { break }
  $hex = $e.Key
  $rr = [Convert]::ToInt32($hex.Substring(1,2),16); $gg = [Convert]::ToInt32($hex.Substring(3,2),16); $bb = [Convert]::ToInt32($hex.Substring(5,2),16)
  $luma = [math]::Round(0.2126*$rr + 0.7152*$gg + 0.0722*$bb, 1)
  Write-Output ("  {0} x{1} luma={2}" -f $hex, $e.Value, $luma)
  $i++
}
$g.Dispose(); $bmp.Dispose()