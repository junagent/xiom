
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class T { [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); }
"@
$p = Get-Process -Name XIOM -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { Write-Output "NO_WINDOW"; exit 0 }
[void][T]::ShowWindow($p.MainWindowHandle, 9)
Start-Sleep -Milliseconds 500
$sb = New-Object System.Text.StringBuilder 512
[void][T]::GetWindowTextW($p.MainWindowHandle, $sb, 512)
Write-Output ("title='" + $sb.ToString() + "'")
