
param([string]$Out = "C:\Users\16400\xiom\ui-window.png")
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
$p = Get-Process XIOM -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { Write-Output "NO_WINDOW"; exit 1 }
$h = $p.MainWindowHandle
[void][W]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 400
$r = New-Object W+RECT
[void][W]::GetWindowRect($h, [ref]$r)
$w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
Write-Output ("RECT {0},{1} {2}x{3}" -f $r.Left,$r.Top,$w,$hh)
$bmp = New-Object System.Drawing.Bitmap $w, $hh
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size $w,$hh))
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
function Px($x,$y) { $c = $bmp.GetPixel($x,$y); return ("{0},{1} = #{2:X2}{3:X2}{4:X2}" -f $x,$y,$c.R,$c.G,$c.B) }
Write-Output (Px 6 6)
Write-Output (Px ([int]($w/2)) 8)
Write-Output (Px ([int]($w/2)) 20)
Write-Output (Px ([int]($w/2)) 40)
Write-Output (Px ([int]($w/2)) 60)
Write-Output (Px ([int]($w/2)) 120)
Write-Output (Px ([int]($w/2)) ([int]($hh/2)))
$g.Dispose(); $bmp.Dispose()
