# The dark test window press.ps1 photographs (-Max 1: maximized); it closes
# itself after 40 seconds.
param([int]$Max = 0)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class W2 {
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
}
"@
[W2]::SetProcessDPIAware() | Out-Null
$f = New-Object Windows.Forms.Form
$f.Text = "JSOSCAP"; $f.StartPosition = 'Manual'; $f.Location = New-Object Drawing.Point 200, 160; $f.Size = New-Object Drawing.Size 320, 200; $f.BackColor = [Drawing.Color]::Black
$f.Add_HandleCreated({ $v = 1; [W2]::DwmSetWindowAttribute($f.Handle, 20, [ref]$v, 4) | Out-Null })
if ($Max) { $f.WindowState = 'Maximized' }
$t = New-Object Windows.Forms.Timer; $t.Interval = 40000; $t.Add_Tick({ $f.Close() }); $t.Start()
[Windows.Forms.Application]::Run($f)
