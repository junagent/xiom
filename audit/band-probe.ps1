
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public class W { [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
 [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; } }
"@
$p = Get-Process -Name XIOM -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$r = New-Object W+RECT; [void][W]::GetWindowRect($p.MainWindowHandle, [ref]$r)
$bmp = New-Object System.Drawing.Bitmap 400, 120
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left + 10, $r.Top + 8, 0, 0, (New-Object System.Drawing.Size 400,120))
foreach ($y in 0,10,20,26,30,34,42,60) { $c = $bmp.GetPixel(100,$y); Write-Output ("row+{0} = #{1:X2}{2:X2}{3:X2}" -f (8+$y), $c.R,$c.G,$c.B) }
$g.Dispose(); $bmp.Dispose()
