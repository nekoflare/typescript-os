# Screenshots of a dark Windows 11 window's frame for gen.py: opens a test
# window over a black (then white) backdrop, with a black (then white) client
# area, active and inactive; hovers each caption button; maximizes it.
# Writes NAME.txt files (a "w h x y" line, then rows of RRGGBB) to -Out.
# It moves the mouse and shows windows for a few seconds.
param([string]$Out)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public struct RECT { public int L, T, R, B; }
public struct PT { public int X, Y; }
public static class W {
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
 [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT v, int s);
 [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
 [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref PT p);
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
 [DllImport("user32.dll")] public static extern void mouse_event(int f, int x, int y, int d, int e);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
}
"@
[W]::SetProcessDPIAware() | Out-Null
$SW = [Windows.Forms.Screen]::PrimaryScreen.Bounds.Width; $SH = [Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
function MoveTo($x, $y) { [W]::mouse_event(0x8001, [int]($x * 65535 / ($SW - 1)), [int]($y * 65535 / ($SH - 1)), 0, 0) }
function Pump($ms) { $sw = [Diagnostics.Stopwatch]::StartNew(); while ($sw.ElapsedMilliseconds -lt $ms) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 5 } }
function Dark($f) { $v = 1; [W]::DwmSetWindowAttribute($f.Handle, 20, [ref]$v, 4) | Out-Null }
function Bounds($f) { $r = New-Object RECT; [W]::DwmGetWindowAttribute($f.Handle, 9, [ref]$r, 16) | Out-Null; $r }
function Info($s) { $s | Out-File -Append -Encoding ascii (Join-Path $Out "info.txt") }
function Grab($name, $x, $y, $w, $h) {
  $bmp = New-Object Drawing.Bitmap $w, $h
  $g = [Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($x, $y, 0, 0, (New-Object Drawing.Size $w, $h)); $g.Dispose()
  $sb = New-Object Text.StringBuilder
  [void]$sb.AppendLine("$w $h $x $y")
  for ($j = 0; $j -lt $h; $j++) { for ($i = 0; $i -lt $w; $i++) { [void]$sb.Append(($bmp.GetPixel($i, $j).ToArgb() -band 0xffffff).ToString("x6")); if ($i -lt $w - 1) { [void]$sb.Append(' ') } }; [void]$sb.AppendLine() }
  [IO.File]::WriteAllText((Join-Path $Out "$name.txt"), $sb.ToString()); $bmp.Dispose()
}
$old = [Windows.Forms.Cursor]::Position
MoveTo 5 ($SH - 300); Pump 100
$bg = New-Object Windows.Forms.Form
$bg.FormBorderStyle = 'None'; $bg.StartPosition = 'Manual'; $bg.Location = New-Object Drawing.Point 60, 60; $bg.Size = New-Object Drawing.Size 640, 420; $bg.BackColor = [Drawing.Color]::Black; $bg.ShowInTaskbar = $false
$bg.Show(); Pump 300
$f = New-Object Windows.Forms.Form
$f.Text = "Terminal"; $f.StartPosition = 'Manual'; $f.Location = New-Object Drawing.Point 200, 160; $f.Size = New-Object Drawing.Size 320, 200; $f.BackColor = [Drawing.Color]::Black
$f.Show(); Dark $f; $f.Activate(); [W]::SetForegroundWindow($f.Handle) | Out-Null; Pump 1500
$b = Bounds $f
$cr = New-Object RECT; [W]::GetClientRect($f.Handle, [ref]$cr) | Out-Null
$p = New-Object PT; [W]::ClientToScreen($f.Handle, [ref]$p) | Out-Null
Info "bounds $($b.L) $($b.T) $($b.R) $($b.B)"
Info "client $($p.X) $($p.Y) $($cr.R) $($cr.B)"
$M = 48
$gx = $b.L - $M; $gy = $b.T - $M; $gw = $b.R - $b.L + 2 * $M; $gh = $b.B - $b.T + 2 * $M
MoveTo 5 ($SH - 300); Pump 500
function Four($state) {
  foreach ($d in @("Black", "White")) { foreach ($c in @("Black", "White")) {
    $bg.BackColor = [Drawing.Color]::$d; $f.BackColor = [Drawing.Color]::$c; $bg.Refresh(); $f.Refresh(); Pump 500
    Grab ("${state}_d$($d.Substring(0,1).ToLower())_c$($c.Substring(0,1).ToLower())") $gx $gy $gw $gh
  } }
  $bg.BackColor = [Drawing.Color]::Black; $f.BackColor = [Drawing.Color]::Black; $bg.Refresh(); $f.Refresh(); Pump 300
}
Four "active"
# Caption buttons hovered (pressed ones are press.ps1's: a press blocks this
# process's message loop).
$cy = $b.T + 15
$names = @("min", "max", "close")
for ($k = 0; $k -lt 3; $k++) {
  $cx = $b.R - 23 - 46 * (2 - $k)
  MoveTo ($cx) ($cy); Pump 150; MoveTo ($cx + 1) ($cy); Pump 700
  Grab ("hover_" + $names[$k]) $gx $gy $gw 100
  MoveTo 5 ($SH - 300); Pump 400
}
# inactive
$o = New-Object Windows.Forms.Form
$o.StartPosition = 'Manual'; $o.Location = New-Object Drawing.Point 1200, 100; $o.Size = New-Object Drawing.Size 200, 150
$o.Show(); $o.Activate(); [W]::SetForegroundWindow($o.Handle) | Out-Null; Pump 1000
Four "inactive"
for ($k = 0; $k -lt 3; $k++) {
  $cx = $b.R - 23 - 46 * (2 - $k)
  MoveTo ($cx) ($cy); Pump 150; MoveTo ($cx + 1) ($cy); Pump 700
  Grab ("ihover_" + $names[$k]) $gx $gy $gw 100
}
MoveTo 5 ($SH - 300); Pump 300
$o.Close()
# maximized
$f.Activate(); [W]::SetForegroundWindow($f.Handle) | Out-Null; Pump 300
$f.WindowState = 'Maximized'; Pump 1500
$mb = Bounds $f
[W]::GetClientRect($f.Handle, [ref]$cr) | Out-Null
$p = New-Object PT; [W]::ClientToScreen($f.Handle, [ref]$p) | Out-Null
Info "maxbounds $($mb.L) $($mb.T) $($mb.R) $($mb.B)"
Info "maxclient $($p.X) $($p.Y) $($cr.R) $($cr.B)"
Grab "max_active" ($mb.R - 220) $mb.T 220 50
Grab "max_left" $mb.L $mb.T 200 50
MoveTo ($mb.R - 69) ($mb.T + 10); Pump 150; MoveTo ($mb.R - 68) ($mb.T + 10); Pump 700
Grab "max_hover_restore" ($mb.R - 220) $mb.T 220 50
MoveTo ($mb.R - 23) ($mb.T + 10); Pump 150; MoveTo ($mb.R - 22) ($mb.T + 10); Pump 700
Grab "max_hover_close" ($mb.R - 220) $mb.T 220 50
MoveTo 5 ($SH - 300); Pump 300
$f.WindowState = 'Normal'; Pump 1000
$f.Activate(); [W]::SetForegroundWindow($f.Handle) | Out-Null; Pump 500

[W]::SetCursorPos($old.X, $old.Y) | Out-Null
try { $f.Close() } catch {}; $bg.Close()
"done"
