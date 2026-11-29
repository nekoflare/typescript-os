# Where Windows puts a window's icon and title: a window with a solid red
# icon, active, inactive and maximized (the numbers are in ../../src/shell/fluent.tsx).
param([string]$Out)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public struct RECT { public int L, T, R, B; }
public static class W {
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
 [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT v, int s);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
}
"@
[W]::SetProcessDPIAware() | Out-Null
function Pump($ms) { $sw = [Diagnostics.Stopwatch]::StartNew(); while ($sw.ElapsedMilliseconds -lt $ms) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 5 } }
function Grab($name, $x, $y, $w, $h) {
  $bmp = New-Object Drawing.Bitmap $w, $h
  $g = [Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($x, $y, 0, 0, (New-Object Drawing.Size $w, $h)); $g.Dispose()
  $sb = New-Object Text.StringBuilder
  [void]$sb.AppendLine("$w $h $x $y")
  for ($j = 0; $j -lt $h; $j++) { for ($i = 0; $i -lt $w; $i++) { [void]$sb.Append(($bmp.GetPixel($i, $j).ToArgb() -band 0xffffff).ToString("x6")); if ($i -lt $w - 1) { [void]$sb.Append(' ') } }; [void]$sb.AppendLine() }
  [IO.File]::WriteAllText((Join-Path $Out "$name.txt"), $sb.ToString()); $bmp.Dispose()
}
$bm = New-Object Drawing.Bitmap 16, 16
for ($j = 0; $j -lt 16; $j++) { for ($i = 0; $i -lt 16; $i++) { $bm.SetPixel($i, $j, [Drawing.Color]::FromArgb(255, 255, 0, 0)) } }
$icon = [Drawing.Icon]::FromHandle($bm.GetHicon())
$f = New-Object Windows.Forms.Form
$f.Text = "Terminal"; $f.Icon = $icon; $f.StartPosition = 'Manual'; $f.Location = New-Object Drawing.Point 200, 160; $f.Size = New-Object Drawing.Size 320, 200; $f.BackColor = [Drawing.Color]::Black
$f.Add_HandleCreated({ $v = 1; [W]::DwmSetWindowAttribute($f.Handle, 20, [ref]$v, 4) | Out-Null })
$f.Show(); $f.Activate(); [W]::SetForegroundWindow($f.Handle) | Out-Null; Pump 1500
$b = New-Object RECT; [W]::DwmGetWindowAttribute($f.Handle, 9, [ref]$b, 16) | Out-Null
Grab "icon_active" $b.L $b.T 160 32
$o = New-Object Windows.Forms.Form
$o.StartPosition = 'Manual'; $o.Location = New-Object Drawing.Point 1200, 100; $o.Size = New-Object Drawing.Size 200, 150
$o.Show(); $o.Activate(); [W]::SetForegroundWindow($o.Handle) | Out-Null; Pump 1000
Grab "icon_inactive" $b.L $b.T 160 32
$o.Close()
$f.Activate(); [W]::SetForegroundWindow($f.Handle) | Out-Null; Pump 300
$f.WindowState = 'Maximized'; Pump 1500
[W]::DwmGetWindowAttribute($f.Handle, 9, [ref]$b, 16) | Out-Null
Grab "icon_max" $b.L $b.T 160 24
$f.Close()
"done"
