# Screenshots of win.ps1's window with each caption button held down (the
# press is released away from the button, which cancels it), then inactive,
# for gen.py: -Tag n for a normal window, m for a maximized one. A press
# blocks the pressed window's thread, so the window runs in another process.
param([string]$Out, [string]$Tag)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public struct RECT { public int L, T, R, B; }
public static class W {
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 [DllImport("user32.dll")] public static extern IntPtr FindWindow(string c, string n);
 [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT v, int s);
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
 [DllImport("user32.dll")] public static extern void mouse_event(int f, int x, int y, int d, int e);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
}
"@
[W]::SetProcessDPIAware() | Out-Null
$SW = [Windows.Forms.Screen]::PrimaryScreen.Bounds.Width; $SH = [Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
function MoveTo($x, $y) { [W]::mouse_event(0x8001, [int]($x * 65535 / ($SW - 1)), [int]($y * 65535 / ($SH - 1)), 0, 0) }
function Grab($name, $x, $y, $w, $h) {
  $bmp = New-Object Drawing.Bitmap $w, $h
  $g = [Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($x, $y, 0, 0, (New-Object Drawing.Size $w, $h)); $g.Dispose()
  $sb = New-Object Text.StringBuilder
  [void]$sb.AppendLine("$w $h $x $y")
  for ($j = 0; $j -lt $h; $j++) { for ($i = 0; $i -lt $w; $i++) { [void]$sb.Append(($bmp.GetPixel($i, $j).ToArgb() -band 0xffffff).ToString("x6")); if ($i -lt $w - 1) { [void]$sb.Append(' ') } }; [void]$sb.AppendLine() }
  [IO.File]::WriteAllText((Join-Path $Out "$name.txt"), $sb.ToString()); $bmp.Dispose()
}
$old = [Windows.Forms.Cursor]::Position
$h = [IntPtr]::Zero
for ($i = 0; $i -lt 100 -and $h -eq [IntPtr]::Zero; $i++) { Start-Sleep -Milliseconds 100; $h = [W]::FindWindow([NullString]::Value, "JSOSCAP") }
Start-Sleep -Milliseconds 1500
[W]::SetForegroundWindow($h) | Out-Null; Start-Sleep -Milliseconds 300
$b = New-Object RECT; [W]::DwmGetWindowAttribute($h, 9, [ref]$b, 16) | Out-Null
"$Tag bounds $($b.L) $($b.T) $($b.R) $($b.B)"
$cy = $b.T + 10
$names = @("min", "max", "close")
for ($k = 0; $k -lt 3; $k++) {
  $cx = $b.R - 23 - 46 * (2 - $k)
  MoveTo $cx $cy; Start-Sleep -Milliseconds 150; MoveTo ($cx + 1) $cy; Start-Sleep -Milliseconds 600
  [W]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 500
  Grab ("${Tag}press_" + $names[$k]) ($b.R - 220) $b.T 220 40
  MoveTo ($b.L + 40) ($b.B + 60); Start-Sleep -Milliseconds 400
  Grab ("${Tag}pressout_" + $names[$k]) ($b.R - 220) $b.T 220 40
  [W]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Milliseconds 400
}
$o = New-Object Windows.Forms.Form
$o.StartPosition = 'Manual'; $o.Location = New-Object Drawing.Point 1300, 600; $o.Size = New-Object Drawing.Size 200, 150; $o.TopMost = $true
$o.Show(); $o.Activate(); [W]::SetForegroundWindow($o.Handle) | Out-Null
for ($i = 0; $i -lt 100; $i++) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 10 }
Grab ("${Tag}inactive") ($b.R - 220) $b.T 220 40
$o.Close()
[W]::SetCursorPos($old.X, $old.Y) | Out-Null
"done"
